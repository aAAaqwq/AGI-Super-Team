import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import type { Conductor, SubmitHandle } from '@ast/conductor'
import type { ApprovalPromptResult, ApprovalPromptView } from '@ast/conductor/approval'
import type { Receipt, RuntimeManifest } from '@ast/contracts'
import type { ChatRunRecord, ChatRunStatus, ChatSession, ChatSessionEvent, SessionStore } from '../sessions/store.js'
import type { ApprovalBroker } from '../approval/bridge.js'
import { errorInfo } from '../errors.js'
import {
  applyConductorEvent,
  chatItemsFromSession,
  chatPlanTasksFromPlan,
  formatApprovalRecordLine,
  type ChatItem,
  type ChatTone,
} from '../render/chat.js'
import { executeSlashCommand } from '../commands/chat-commands.js'
import { ApprovalPrompt } from './ApprovalPrompt.js'
import { EventList } from './EventList.js'

export interface ChatAppProps {
  readonly session: ChatSession
  readonly resumed: boolean
  readonly mode: 'mock' | 'live'
  readonly workspace: string
  readonly kitId?: string
  readonly timeoutMs?: number
  readonly conductor: Conductor
  readonly broker: ApprovalBroker
  readonly sessionStore: SessionStore
  readonly manifest: RuntimeManifest
  readonly shutdownSignal?: AbortSignal
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

function Spinner({ label }: { readonly label: string }): ReactElement {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setFrame((value) => (value + 1) % SPINNER_FRAMES.length), 80)
    return () => clearInterval(timer)
  }, [])
  return <Text color="cyan">{`${SPINNER_FRAMES[frame] ?? '⠋'} ${label}`}</Text>
}

function nextSeq(session: ChatSession): number {
  const last = session.events[session.events.length - 1]
  return last === undefined ? 1 : last.seq + 1
}

function withEvent(session: ChatSession, event: Omit<ChatSessionEvent, 'seq' | 'at'>, at: string): ChatSession {
  return { ...session, events: [...session.events, { ...event, seq: nextSeq(session), at }] }
}

function withRunPatch(session: ChatSession, runId: string, patch: Partial<ChatRunRecord>): ChatSession {
  return {
    ...session,
    runs: session.runs.map((run) => (run.runId === runId ? { ...run, ...patch } : run)),
  }
}

interface PendingApprovalState {
  readonly view: ApprovalPromptView
  readonly settle: (result: ApprovalPromptResult) => void
}

interface ActiveRun {
  readonly runId: string
  readonly handle: SubmitHandle
}

export function App(props: ChatAppProps): ReactElement {
  const { conductor, broker, sessionStore, manifest, workspace, mode, session: initialSession } = props
  const { exit } = useApp()
  const shutdownSignal = props.shutdownSignal

  const sessionRef = useRef<ChatSession>(initialSession)
  const [items, setItems] = useState<ChatItem[]>(() => {
    const restored = chatItemsFromSession(initialSession, { resumed: props.resumed })
    if (props.resumed) return restored
    return [
      {
        kind: 'system',
        id: 'welcome',
        text: `会话 ${initialSession.id} · 模式 ${mode} · /help 查看命令 · --resume ${initialSession.id} 可恢复`,
        at: initialSession.createdAt,
        tone: 'info' as const,
      },
      ...restored,
    ]
  })
  const itemsRef = useRef<ChatItem[]>(items)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [activity, setActivity] = useState<string | undefined>(undefined)
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | undefined>(undefined)

  const pendingRef = useRef<PendingApprovalState | undefined>(undefined)
  const activeRef = useRef<ActiveRun | undefined>(undefined)
  const runPromiseRef = useRef<Promise<void> | undefined>(undefined)
  const shutdownRef = useRef(false)
  const mountedRef = useRef(true)

  const setItemsSafe = useCallback((next: ChatItem[]) => {
    itemsRef.current = next
    if (mountedRef.current) setItems(next)
  }, [])

  const appendItem = useCallback(
    (item: ChatItem) => {
      setItemsSafe([...itemsRef.current, item])
    },
    [setItemsSafe],
  )

  const appendSystem = useCallback(
    (text: string, tone: ChatTone = 'info') => {
      appendItem({
        kind: 'system',
        id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text,
        at: new Date().toISOString(),
        tone,
      })
    },
    [appendItem],
  )

  const persist = useCallback(
    (next: ChatSession) => {
      const stamped: ChatSession = { ...next, updatedAt: new Date().toISOString() }
      sessionRef.current = stamped
      try {
        sessionStore.save(stamped)
      } catch (error) {
        const info = errorInfo(error)
        appendSystem(`会话保存失败：${info.message} [${info.code}]`, 'error')
      }
    },
    [appendSystem, sessionStore],
  )

  const mutateSession = useCallback(
    (updater: (current: ChatSession) => ChatSession, persistNow = true) => {
      const next = updater(sessionRef.current)
      if (persistNow) persist(next)
      else sessionRef.current = next
      return next
    },
    [persist],
  )

  // Approval prompt bridge: ApprovalGate awaits this handler; timeout/cancel
  // aborts the signal and clears the prompt (fail-closed outcome from the gate).
  useEffect(() => {
    broker.setPromptHandler((view, context) => {
      return new Promise<ApprovalPromptResult>((resolve) => {
        const at = new Date().toISOString()
        mutateSession(
          (session) =>
            withEvent(
              session,
              {
                type: 'approval.requested',
                approvalId: view.id,
                action: view.action,
                ...(view.runId !== undefined ? { runId: view.runId } : {}),
                message: view.reason,
              },
              at,
            ),
          false,
        )
        let settled = false
        const signal = context.signal
        const settle = (result: ApprovalPromptResult): void => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          if (pendingRef.current?.view.id === view.id) {
            pendingRef.current = undefined
            if (mountedRef.current) setPendingApproval(undefined)
          }
          resolve(result)
        }
        const onAbort = (): void => {
          settle({ granted: false, note: '审批超时或取消（fail-closed）' })
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        const state: PendingApprovalState = { view, settle }
        pendingRef.current = state
        if (mountedRef.current) setPendingApproval(state)
      })
    })
    broker.setDecisionListener((record) => {
      appendItem({ kind: 'approval', id: `approval:${record.id}`, record, at: record.at })
      mutateSession((session) => {
        const updated = withEvent(
          session,
          {
            type: 'approval.decided',
            approvalId: record.id,
            action: record.action,
            outcome: record.outcome,
            ...(record.runId !== undefined ? { runId: record.runId } : {}),
            message: formatApprovalRecordLine(record),
          },
          record.at,
        )
        return { ...updated, approvals: [...updated.approvals, record] }
      })
    })
    return () => {
      broker.setPromptHandler(undefined)
      broker.setDecisionListener(undefined)
    }
  }, [appendItem, broker, mutateSession])

  const gracefulShutdown = useCallback(async () => {
    if (shutdownRef.current) return
    shutdownRef.current = true
    broker.cancelPending()
    pendingRef.current?.settle({ granted: false, note: '用户中断（Ctrl-C）' })
    const active = activeRef.current
    if (active !== undefined) {
      active.handle.cancel('用户中断（Ctrl-C）')
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 2000))
      await Promise.race([
        Promise.resolve(active.handle.result)
          .catch(() => undefined)
          .then(() => undefined),
        timeout,
      ])
    }
    const pending = runPromiseRef.current
    if (pending !== undefined) {
      await Promise.race([
        pending.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ])
    }
    if (mountedRef.current) exit()
  }, [broker, exit])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      activeRef.current?.handle.cancel('界面关闭')
      broker.cancelPending()
      pendingRef.current?.settle({ granted: false, note: '界面关闭（fail-closed）' })
    }
  }, [broker])

  useEffect(() => {
    if (shutdownSignal === undefined) return
    const onAbort = (): void => {
      void gracefulShutdown()
    }
    if (shutdownSignal.aborted) {
      onAbort()
      return
    }
    shutdownSignal.addEventListener('abort', onAbort, { once: true })
    return () => shutdownSignal.removeEventListener('abort', onAbort)
  }, [gracefulShutdown, shutdownSignal])

  const startRun = useCallback(
    async (message: string) => {
      const userAt = new Date().toISOString()
      appendItem({
        kind: 'user',
        id: `user-${Date.now()}`,
        text: message,
        at: userAt,
      })

      let handle: SubmitHandle
      try {
        handle = conductor.startChat({
          message,
          workspace,
          ...(props.kitId !== undefined ? { kitId: props.kitId } : {}),
          ...(props.timeoutMs !== undefined ? { timeoutMs: props.timeoutMs } : {}),
        })
      } catch (error) {
        const info = errorInfo(error)
        appendItem({
          kind: 'error',
          id: `error-${Date.now()}`,
          code: info.code,
          message: info.message,
          at: new Date().toISOString(),
        })
        return
      }

      const runId = handle.runId
      activeRef.current = { runId, handle }
      broker.beginRun(runId)
      setBusy(true)
      setActivity('路由中')

      mutateSession((session) => {
        const startedAt = new Date().toISOString()
        const withUser: ChatSession = {
          ...session,
          messages: [
            ...session.messages,
            { id: `msg-user-${Date.now()}`, role: 'user', text: message, at: userAt },
          ],
          runs: [
            ...session.runs,
            { runId, goal: message, mode, startedAt, status: 'running' },
          ],
        }
        return withEvent(withUser, { type: 'run.started', runId, message: `mode=${mode}` }, startedAt)
      })

      let latestReceipt: Receipt | null = null
      let assistantText = ''
      let lastTextRole: string | undefined
      let failure: { readonly code: string; readonly message: string } | undefined
      let runStatus: ChatRunStatus = 'running'

      try {
        for await (const event of handle.events) {
          setItemsSafe(applyConductorEvent(itemsRef.current, event))
          switch (event.type) {
            case 'routing':
              mutateSession((session) => withRunPatch(session, runId, { routing: event.decision }))
              setActivity('规划团队')
              break
            case 'plan': {
              const snapshot = chatPlanTasksFromPlan(event.plan)
              mutateSession((session) => withRunPatch(session, runId, snapshot))
              setActivity('执行中')
              break
            }
            case 'text':
              if (assistantText.length > 0 && lastTextRole !== undefined && lastTextRole !== event.role) {
                assistantText += '\n'
              }
              assistantText += event.text
              lastTextRole = event.role
              setActivity(`流式输出 · ${event.role}`)
              break
            case 'task.status':
              setActivity(event.status === 'running' ? `执行中 · ${event.role}` : '收尾')
              break
            case 'tool':
              setActivity(`工具 · ${event.role} ${event.name}`)
              break
            case 'delegation':
              setActivity(`委派 · ${event.role} → ${event.toRole}`)
              break
            case 'receipt':
              latestReceipt = event.receipt
              setActivity('收尾')
              break
            case 'error':
              setActivity('处理错误')
              break
            case 'artifact':
              break
          }
        }
        const result = await handle.result
        latestReceipt = result.receipt
        runStatus = 'succeeded'
        if (assistantText.length === 0) {
          const summaryText = result.summary.tasks
            .map((task) => task.text.trim())
            .filter((text) => text.length > 0)
            .join('\n')
          if (summaryText.length > 0) {
            assistantText = summaryText
            appendItem({
              kind: 'assistant',
              id: `${runId}:summary`,
              runId,
              taskId: runId,
              role: 'summary',
              text: summaryText,
              at: new Date().toISOString(),
              streaming: false,
            })
          }
        }
      } catch (error) {
        const info = errorInfo(error)
        failure = { code: info.code, message: info.message }
        runStatus = info.code.includes('CANCELLED') ? 'cancelled' : 'failed'
        if (latestReceipt === null && info.receipt !== undefined && info.receipt !== null) {
          latestReceipt = info.receipt
        }
        const lastItem = itemsRef.current[itemsRef.current.length - 1]
        const alreadyShown =
          lastItem !== undefined &&
          lastItem.kind === 'error' &&
          lastItem.code === info.code &&
          lastItem.message === info.message
        if (!alreadyShown) {
          appendItem({
            kind: 'error',
            id: `error-${runId}`,
            runId,
            code: info.code,
            message: info.message,
            at: new Date().toISOString(),
          })
        }
      } finally {
        try {
          if (latestReceipt === null) {
            try {
              latestReceipt = await conductor.getReceipt(runId)
            } catch {
              latestReceipt = null
            }
          }
          if (latestReceipt !== null) {
            latestReceipt = await broker.finalizeReceipt(runId, latestReceipt)
            const finalizedReceipt = latestReceipt
            const hasReceiptItem = itemsRef.current.some(
              (item) => item.kind === 'receipt' && item.runId === runId,
            )
            if (hasReceiptItem) {
              setItemsSafe(
                itemsRef.current.map((item) =>
                  item.kind === 'receipt' && item.runId === runId
                    ? { ...item, receipt: finalizedReceipt }
                    : item,
                ),
              )
            } else {
              appendItem({
                kind: 'receipt',
                id: `receipt-${runId}`,
                runId,
                receipt: finalizedReceipt,
                at: finalizedReceipt.completed_at ?? new Date().toISOString(),
              })
            }
          }
        } catch (error) {
          const info = errorInfo(error)
          appendSystem(`回执写入失败：${info.message} [${info.code}]`, 'error')
        }

        const finishedAt = new Date().toISOString()
        activeRef.current = undefined
        broker.endRun(runId)
        mutateSession((session) => {
          let next = withRunPatch(session, runId, {
            status: runStatus,
            finishedAt,
            ...(latestReceipt !== null ? { receiptId: latestReceipt.receipt_id, receiptStatus: latestReceipt.status } : {}),
            ...(assistantText.length > 0 ? { assistantText } : {}),
            ...(failure !== undefined ? { error: failure } : {}),
          })
          if (assistantText.length > 0) {
            next = {
              ...next,
              messages: [
                ...next.messages,
                {
                  id: `msg-assistant-${Date.now()}`,
                  role: 'assistant',
                  text: assistantText,
                  at: finishedAt,
                  runId,
                },
              ],
            }
          }
          const statusText = failure !== undefined ? `${runStatus} · ${failure.message} [${failure.code}]` : runStatus
          return withEvent(next, { type: 'run.finished', runId, message: statusText }, finishedAt)
        })
        if (mountedRef.current) {
          setBusy(false)
          setActivity(undefined)
        }
      }
    },
    [appendItem, appendSystem, broker, conductor, mode, mutateSession, props.kitId, props.timeoutMs, setItemsSafe, workspace],
  )

  const handleSubmit = useCallback(
    async (raw: string) => {
      const line = raw.trim()
      if (line.length === 0) return
      if (line.startsWith('/')) {
        const result = await executeSlashCommand(line, {
          session: sessionRef.current,
          conductor,
          manifest,
        })
        if (result === null) return
        appendSystem(result.text, result.kind === 'error' ? 'error' : 'info')
        if (result.quit === true) {
          await gracefulShutdown()
          return
        }
        mutateSession(
          (session) =>
            withEvent(
              session,
              { type: 'command', message: `${result.command}${result.kind === 'error' ? ' (error)' : ''}` },
              new Date().toISOString(),
            ),
          false,
        )
        return
      }
      if (activeRef.current !== undefined) {
        appendSystem('当前任务仍在执行；完成后或按 Ctrl-C 取消。')
        return
      }
      const promise = startRun(line)
      runPromiseRef.current = promise
      try {
        await promise
      } finally {
        runPromiseRef.current = undefined
      }
    },
    [appendSystem, conductor, gracefulShutdown, manifest, mutateSession, startRun],
  )

  useInput((inputChar, key) => {
    if (key.ctrl && inputChar === 'c') {
      void gracefulShutdown()
      return
    }
    if (pendingApproval !== undefined) return
    if (key.return) {
      const line = input
      setInput('')
      void handleSubmit(line)
      return
    }
    if (key.backspace || key.delete) {
      setInput((previous) => previous.slice(0, -1))
      return
    }
    if (key.ctrl && inputChar === 'u') {
      setInput('')
      return
    }
    if (!key.ctrl && !key.meta && inputChar.length > 0) {
      setInput((previous) => previous + inputChar)
    }
  })

  return (
    <Box flexDirection="column">
      <EventList items={items} />
      {busy ? (
        <Box marginTop={1}>
          <Spinner label={activity ?? '处理中'} />
        </Box>
      ) : null}
      {pendingApproval !== undefined ? (
        <ApprovalPrompt view={pendingApproval.view} onDecision={pendingApproval.settle} />
      ) : (
        <Box flexDirection="column" marginTop={1}>
          <Text color="cyan">{`› ${input}▌`}</Text>
          {input.length === 0 && !busy ? (
            <Text color="gray">{`输入任务开始（${mode}），/help 查看命令 · Ctrl-C 退出`}</Text>
          ) : null}
        </Box>
      )}
    </Box>
  )
}
