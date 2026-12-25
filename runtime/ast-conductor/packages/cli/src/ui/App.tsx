import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { Box, Text, useApp, useInput, useStdout, useWindowSize } from 'ink'
import type { ChatTurnDelegation, ChatTurnEvent, ChatTurnHandle, ChatTurnResult, Conductor } from '@ast/conductor'
import type { ApprovalPromptResult, ApprovalPromptView } from '@ast/conductor/approval'
import type { Receipt, RuntimeManifest } from '@ast/contracts'
import type { ChatRunRecord, ChatRunStatus, ChatSession, ChatSessionEvent, SessionStore } from '../sessions/store.js'
import type { ApprovalBroker } from '../approval/bridge.js'
import { errorInfo } from '../errors.js'
import {
  applyConductorEvent,
  chatErrorText,
  chatItemsFromSession,
  chatPlanTasksFromPlan,
  formatApprovalRecordLine,
  type ChatItem,
  type ChatTone,
} from '../render/chat.js'
import {
  SLASH_COMMANDS,
  executeSlashCommand,
  parseSlashCommand,
} from '../commands/chat-commands.js'
import { buildRoleIndex } from '../commands/agent-index.js'
import { buildHandoverBlock, countVisibleMessages } from '../sessions/handover.js'
import { displayWidth } from '../render/width.js'
import { ApprovalPrompt } from './ApprovalPrompt.js'
import { EventList, settleUnfinishedItems } from './EventList.js'
import {
  clearTerminalScreen,
  closeChatSafe,
  currentAgentSessions,
  formatStartupBanner,
  normalizeSession,
  resolveSessionAgent,
  shortSessionId,
  shutdownConductorSafe,
  type TerminalClearStream,
} from './chat-session.js'
import { Mascot, shouldShowMascot, type MascotState } from './Mascot.js'
import { PromptInput } from './PromptInput.js'
import { layoutInput } from './input-layout.js'
import { UI_COLORS } from './theme.js'
import {
  createInputState,
  reduceInput,
  type CompletionConfig,
  type InputAction,
  type InputState,
} from './input-model.js'

export interface ChatAppProps {
  readonly session: ChatSession
  readonly resumed: boolean
  readonly mode: 'mock' | 'live'
  readonly workspace: string
  readonly configWorkspace?: string
  readonly kitId?: string
  readonly timeoutMs?: number
  readonly conductor: Conductor
  readonly broker: ApprovalBroker
  readonly sessionStore: SessionStore
  readonly manifest: RuntimeManifest
  readonly shutdownSignal?: AbortSignal
  readonly model?: string
  readonly version?: string
  readonly home?: string
  readonly activeAgent?: string
  /** Test hook: override the ANSI clear (default writes only on a TTY). */
  readonly onClearScreen?: () => void
  /** Test hook: observe <EventList> renders (Static once, remounts after resize/clear). */
  readonly onRenderItem?: (item: ChatItem) => void
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/** Leaves spare rows so Ink never thinks the active frame overflows the viewport. */
export const TERMINAL_SAFETY_ROWS = 2
export const RESIZE_DEBOUNCE_MS = 120
const APPROVAL_BLOCK_ROWS = 10

export interface ActiveRowsBudgetInput {
  readonly windowRows: number
  readonly columns: number
  readonly busy: boolean
  readonly inputRows: number
  readonly hasCompletion: boolean
  readonly hasApproval: boolean
  readonly showHint: boolean
}

/**
 * Active-region row budget: terminal rows minus the fixed chrome rendered
 * below it (mascot, spinner, prompt/approval) and a small safety margin.
 */
export function computeActiveRowsBudget(input: ActiveRowsBudgetInput): number {
  // Narrow terminals hide the art but keep the one-line `mode · role` status
  // plus its leading margin.
  const mascotRows = shouldShowMascot(input.columns) ? 6 : 2
  const spinnerRows = input.busy ? 2 : 0
  const inputBlockRows = input.hasApproval
    ? APPROVAL_BLOCK_ROWS
    : 1 + Math.max(1, input.inputRows) + (input.showHint ? 1 : 0) + (input.hasCompletion ? 1 : 0)
  return Math.max(3, input.windowRows - mascotRows - spinnerRows - inputBlockRows - TERMINAL_SAFETY_ROWS)
}

function Spinner({ label }: { readonly label: string }): ReactElement {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setFrame((value) => (value + 1) % SPINNER_FRAMES.length), 80)
    return () => clearInterval(timer)
  }, [])
  return <Text color={UI_COLORS.accent}>{`${SPINNER_FRAMES[frame] ?? '⠋'} ${label}`}</Text>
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

function restoreItemsFor(session: ChatSession, resumed: boolean, mode: 'mock' | 'live', columns: number): ChatItem[] {
  const restored = chatItemsFromSession(session, { resumed })
  if (resumed) {
    // The resume banner comes from the shared session rebuild with the full
    // UUID; shorten it on screen like the startup banner. Non-UUID fixture ids
    // are left untouched.
    const short = shortSessionId(session.id)
    const first = restored[0]
    if (short === session.id || first === undefined || first.kind !== 'system') return restored
    return [{ ...first, text: first.text.replace(session.id, short) }, ...restored.slice(1)]
  }
  return [
    {
      kind: 'system',
      id: 'welcome',
      text: formatStartupBanner(session, mode, columns),
      at: session.createdAt,
      tone: 'info',
    },
    ...restored,
  ]
}

interface PendingApprovalState {
  readonly view: ApprovalPromptView
  readonly settle: (result: ApprovalPromptResult) => void
}

interface ActiveRun {
  readonly runId: string
  readonly handle: ChatTurnHandle
  /** Role owning this turn (`/ask` may differ from the active prompt role). */
  readonly agent: string
}

export function App(props: ChatAppProps): ReactElement {
  const { conductor, broker, sessionStore, manifest, workspace, mode, session: initialSession } = props
  const { exit } = useApp()
  const { stdout } = useStdout()
  const shutdownSignal = props.shutdownSignal
  const windowSize = useWindowSize()
  const columns = windowSize.columns > 0 ? windowSize.columns : 80
  const windowRows = windowSize.rows > 0 ? windowSize.rows : 24
  const inputMaxRows = Math.max(1, Math.min(8, windowRows - 14))

  const initialAgent = resolveSessionAgent(initialSession, manifest, props.activeAgent)
  const normalizedInitialSession = normalizeSession(initialSession, initialAgent)
  const sessionRef = useRef<ChatSession>(normalizedInitialSession)
  const [items, setItems] = useState<ChatItem[]>(() =>
    restoreItemsFor(normalizedInitialSession, props.resumed, mode, columns),
  )
  const itemsRef = useRef<ChatItem[]>(items)
  const [viewEpoch, setViewEpoch] = useState(0)
  const [inputState, setInputState] = useState<InputState>(() =>
    createInputState({ history: initialSession.messages.filter((message) => message.role === 'user').map((message) => message.text) }),
  )
  const inputStateRef = useRef(inputState)
  const [busy, setBusy] = useState(false)
  const [activeRunId, setActiveRunId] = useState<string | undefined>(undefined)
  const [runOutcome, setRunOutcome] = useState<'idle' | 'succeeded' | 'failed' | 'cancelled'>('idle')
  const [activity, setActivity] = useState<string | undefined>(undefined)
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | undefined>(undefined)
  const [activeAgent, setActiveAgent] = useState<string>(initialAgent)

  const pendingRef = useRef<PendingApprovalState | undefined>(undefined)
  const activeRef = useRef<ActiveRun | undefined>(undefined)
  const activeAgentRef = useRef(initialAgent)
  const runPromiseRef = useRef<Promise<void> | undefined>(undefined)
  const shutdownRef = useRef(false)
  const mountedRef = useRef(true)

  const clearTerminal = useCallback(() => {
    if (props.onClearScreen !== undefined) {
      props.onClearScreen()
      return
    }
    clearTerminalScreen(stdout as unknown as TerminalClearStream)
  }, [props.onClearScreen, stdout])
  const clearTerminalRef = useRef(clearTerminal)
  clearTerminalRef.current = clearTerminal

  const lastSizeRef = useRef({ columns, rows: windowRows })
  const resizeSeenInitialRef = useRef(false)
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    if (!resizeSeenInitialRef.current) {
      resizeSeenInitialRef.current = true
      lastSizeRef.current = { columns, rows: windowRows }
      return
    }
    const previous = lastSizeRef.current
    if (previous.columns === columns && previous.rows === windowRows) return
    // Remember the latest size immediately so a burst of resize events
    // coalesces into one clear + Static remount at the settled width.
    lastSizeRef.current = { columns, rows: windowRows }
    if (resizeTimerRef.current !== undefined) clearTimeout(resizeTimerRef.current)
    resizeTimerRef.current = setTimeout(() => {
      resizeTimerRef.current = undefined
      if (!mountedRef.current) return
      clearTerminalRef.current()
      setViewEpoch((value) => value + 1)
    }, RESIZE_DEBOUNCE_MS)
  }, [columns, windowRows])
  useEffect(() => {
    return () => {
      if (resizeTimerRef.current !== undefined) clearTimeout(resizeTimerRef.current)
    }
  }, [])

  const setItemsSafe = useCallback((next: ChatItem[]) => {
    itemsRef.current = next
    if (mountedRef.current) setItems(next)
  }, [])

  const appendItem = useCallback(
    (item: ChatItem) => {
      // Any surfaced error flips the mascot off a stale success face until the
      // next submission or a successful turn.
      if (item.kind === 'error') setRunOutcome('failed')
      setItemsSafe([...itemsRef.current, item])
    },
    [setItemsSafe],
  )

  const appendSystem = useCallback(
    (text: string, tone: ChatTone = 'info') => {
      if (tone === 'error') setRunOutcome('failed')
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
            if (mountedRef.current) {
              setPendingApproval(undefined)
              // Resume the thinking phase only while the turn still runs; a
              // rejection/cancel clears activity via its own events.
              setActivity(`思考中 · ${activeRef.current?.agent ?? activeAgentRef.current}`)
            }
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
        if (mountedRef.current) {
          setPendingApproval(state)
          setActivity(`等待批准 · ${view.role ?? activeRef.current?.agent ?? activeAgentRef.current}`)
        }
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
    const active = activeRef.current
    if (active !== undefined) active.handle.cancel('用户 Ctrl-C')
    broker.cancelPending()
    pendingRef.current?.settle({ granted: false, note: '用户中断（Ctrl-C）' })
    if (active !== undefined) {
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
    await shutdownConductorSafe(conductor)
    if (mountedRef.current) exit()
  }, [broker, conductor, exit])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      activeRef.current?.handle.cancel('界面关闭')
      broker.cancelPending()
      pendingRef.current?.settle({ granted: false, note: '界面关闭（fail-closed）' })
      if (!shutdownRef.current) void shutdownConductorSafe(conductor)
    }
  }, [broker, conductor])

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
    async (message: string, turnOptions?: { readonly agent?: string; readonly userDisplay?: string }) => {
      const chatId = sessionRef.current.id
      const activeAgentAtStart = activeAgentRef.current
      // /ask overrides the role for this turn only; activeAgentRef stays put.
      const agent = turnOptions?.agent ?? activeAgentAtStart
      const persistedAgentSessions = { ...(sessionRef.current.agentSessions ?? {}) }
      const handover = buildHandoverBlock(sessionRef.current, agent)
      const userAt = new Date().toISOString()
      appendItem({
        kind: 'user',
        id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: turnOptions?.userDisplay ?? message,
        at: userAt,
      })

      let handle: ChatTurnHandle
      try {
        handle = conductor.chatTurn({
          chatId,
          agent,
          message,
          ...(handover.text.length > 0 ? { handover: handover.text } : {}),
          workspace,
          agentSessions: persistedAgentSessions,
          ...(props.timeoutMs !== undefined ? { timeoutMs: props.timeoutMs } : {}),
        })
      } catch (error) {
        const info = errorInfo(error)
        appendItem({
          kind: 'error',
          id: `error-${Date.now()}`,
          code: info.code,
          message: chatErrorText(info.code, info.message),
          at: new Date().toISOString(),
        })
        setRunOutcome('failed')
        return
      }

      const runId = handle.runId
      // The turn rejects independently of event consumption; mark it handled
      // now so an event-stream error cannot surface an unhandled rejection.
      void handle.result.catch(() => {})
      activeRef.current = { runId, handle, agent }
      broker.beginRun(runId)
      setActiveRunId(runId)
      setBusy(true)
      setActivity(`思考中 · ${agent}`)

      mutateSession((session) => {
        const startedAt = new Date().toISOString()
        const withUser: ChatSession = {
          ...session,
          activeAgent: activeAgentAtStart,
          messages: [
            ...session.messages,
            { id: `msg-user-${Date.now()}`, role: 'user', text: message, at: userAt },
          ],
          runs: [
            ...session.runs,
            { runId, goal: message, mode, startedAt, status: 'running', agent },
          ],
        }
        return withEvent(withUser, { type: 'run.started', runId, message: `mode=${mode} · agent=${agent}` }, startedAt)
      })

      let latestReceipt: Receipt | null = null
      let assistantText = ''
      let lastTextRole: string | undefined
      let previousEventType: ChatTurnEvent['type'] | undefined
      let failure: { readonly code: string; readonly message: string } | undefined
      let runStatus: ChatRunStatus = 'running'
      let turnResult: ChatTurnResult | undefined
      // Fallback for cancelled/failed turns where handle.result rejects before a
      // ChatTurnResult exists; successful turns persist turnResult.delegations.
      const eventDelegations: ChatTurnDelegation[] = []

      try {
        for await (const event of handle.events) {
          setItemsSafe(applyConductorEvent(itemsRef.current, event))
          switch (event.type) {
            case 'chat.turn.started':
              setActivity(`思考中 · ${event.agent}`)
              break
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
              if (
                assistantText.length > 0 &&
                (previousEventType !== 'text' || (lastTextRole !== undefined && lastTextRole !== event.role))
              ) {
                assistantText += '\n'
              }
              assistantText += event.text
              lastTextRole = event.role
              setActivity(`流式输出 · ${event.role}`)
              break
            case 'task.status':
              setActivity(event.status === 'running' ? `执行中 · ${event.role}` : undefined)
              break
            case 'tool':
              // Activity must not stay pinned to a finished tool (e.g. an old
              // child skill row) while the parent waits for the next event.
              setActivity(event.phase === 'start' ? `工具 · ${event.role} ${event.name}` : undefined)
              break
            case 'delegation':
              setActivity(undefined)
              break
            case 'delegation.started':
              setActivity(
                `委派 · ${event.fromRole.toUpperCase()} → ${event.children.map((role) => role.toUpperCase()).join('、')}`,
              )
              break
            case 'delegation.finished':
              eventDelegations.push({
                childRunId: event.childRunId,
                status: event.status,
                receiptStatus: event.receiptStatus,
                primary: event.primary,
                supporting: event.supporting,
                roles: event.children,
                governor: event.governor ?? null,
                error: event.error ?? null,
              })
              setActivity(undefined)
              break
            case 'receipt':
              latestReceipt = event.receipt
              setActivity(undefined)
              break
            case 'error':
              setActivity(undefined)
              break
            case 'artifact':
              break
          }
          previousEventType = event.type
        }
        const result = await handle.result
        turnResult = result
        latestReceipt = result.receipt
        if (result.status === 'succeeded') {
          runStatus = 'succeeded'
          setRunOutcome('succeeded')
          if (assistantText.length === 0 && result.text.trim().length > 0) {
            const resultText = result.text.trim()
            assistantText = resultText
            appendItem({
              kind: 'assistant',
              id: `${runId}:result`,
              runId,
              taskId: runId,
              role: result.agent,
              text: resultText,
              at: new Date().toISOString(),
              streaming: false,
            })
          }
        } else {
          runStatus = result.status
          setRunOutcome(result.status === 'cancelled' ? 'cancelled' : 'failed')
          const code =
            result.receipt.error?.code ??
            (result.status === 'cancelled' ? 'AST_EXECUTOR_CANCELLED' : 'AST_EXECUTOR_FAILED')
          const message = chatErrorText(code, result.receipt.error?.message ?? result.text ?? '聊天回合未成功')
          failure = { code, message }
          const alreadyShown = itemsRef.current.some(
            (item) =>
              item.kind === 'error' &&
              item.runId === runId &&
              item.code === code &&
              item.message === message,
          )
          if (runStatus !== 'cancelled' && !alreadyShown) {
            appendItem({
              kind: 'error',
              id: `error-${runId}`,
              runId,
              code,
              message,
              at: new Date().toISOString(),
            })
          }
        }
      } catch (error) {
        const info = errorInfo(error)
        const message = chatErrorText(info.code, info.message)
        failure = { code: info.code, message }
        runStatus = info.code.includes('CANCELLED') ? 'cancelled' : 'failed'
        setRunOutcome(runStatus === 'cancelled' ? 'cancelled' : 'failed')
        if (latestReceipt === null && info.receipt !== undefined && info.receipt !== null) {
          latestReceipt = info.receipt
        }
        const alreadyShown = itemsRef.current.some(
          (item) =>
            item.kind === 'error' &&
            item.runId === runId &&
            item.code === info.code &&
            item.message === message,
        )
        if (runStatus !== 'cancelled' && !alreadyShown) {
          appendItem({
            kind: 'error',
            id: `error-${runId}`,
            runId,
            code: info.code,
            message,
            at: new Date().toISOString(),
          })
        }
      } finally {
        try {
          if (runStatus === 'cancelled') appendSystem('已取消', 'info')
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
        const fromConductor = currentAgentSessions(conductor, chatId)
        const resolvedAgentSessions = {
          ...(fromConductor ?? {}),
          ...(turnResult?.agentSessions ?? {}),
        }
        activeRef.current = undefined
        broker.endRun(runId)
        mutateSession((session) => {
          const agentSessions = {
            ...(session.agentSessions ?? {}),
            ...resolvedAgentSessions,
          }
          let finalMessages = session.messages
          if (assistantText.length > 0) {
            finalMessages = [
              ...finalMessages,
              {
                id: `msg-assistant-${Date.now()}`,
                role: 'assistant',
                text: assistantText,
                at: finishedAt,
                runId,
                agent,
              },
            ]
          }
          const agentSeen =
            runStatus === 'succeeded'
              ? { ...(session.agentSeen ?? {}), [agent]: countVisibleMessages(finalMessages) }
              : (session.agentSeen ?? {})
          const next: ChatSession = {
            ...withRunPatch(session, runId, {
              status: runStatus,
              finishedAt,
              agent,
              ...(turnResult !== undefined
                ? { children: turnResult.children, delegations: turnResult.delegations }
                : eventDelegations.length > 0
                  ? {
                      children: eventDelegations.map((delegation) => delegation.childRunId),
                      delegations: eventDelegations,
                    }
                  : {}),
              ...(latestReceipt !== null ? { receiptId: latestReceipt.receipt_id, receiptStatus: latestReceipt.status } : {}),
              ...(assistantText.length > 0 ? { assistantText } : {}),
              ...(failure !== undefined ? { error: failure } : {}),
            }),
            activeAgent: activeAgentRef.current,
            agentSessions,
            agentSeen,
            messages: finalMessages,
          }
          const statusText = failure !== undefined ? `${runStatus} · ${failure.message} [${failure.code}]` : runStatus
          return withEvent(next, { type: 'run.finished', runId, message: statusText }, finishedAt)
        })
        if (mountedRef.current) {
          const settled = settleUnfinishedItems(itemsRef.current)
          if (settled !== itemsRef.current) setItemsSafe(settled)
          setActiveRunId(undefined)
          setBusy(false)
          setActivity(undefined)
        }
      }
    },
    [appendItem, appendSystem, broker, conductor, mode, mutateSession, props.timeoutMs, setItemsSafe, workspace],
  )

  const resetInputState = useCallback((target: ChatSession) => {
    const history = target.messages.filter((message) => message.role === 'user').map((message) => message.text)
    const next = createInputState({ history })
    inputStateRef.current = next
    setInputState(next)
  }, [])

  const roleIds = useMemo(() => buildRoleIndex(manifest).map((entry) => entry.id), [manifest])
  const completionConfig = useMemo<CompletionConfig>(
    () => ({ commands: SLASH_COMMANDS, argCompletions: { agent: roleIds, ask: roleIds } }),
    [roleIds],
  )

  const handleSubmit = useCallback(
    async (raw: string) => {
      const line = raw.trim()
      if (line.length === 0) return
      const isSlash = line.startsWith('/')
      // A fresh user message leaves any prior error/success face behind; slash
      // commands keep it (errors flip to failed, /clear and session switches
      // reset to idle on their own branches).
      if (!isSlash) setRunOutcome('idle')
      const echoCommand = (): void => {
        appendItem({
          kind: 'user',
          id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text: line,
          at: new Date().toISOString(),
        })
      }
      if (isSlash) {
        const parsed = parseSlashCommand(line)
        if (activeRef.current !== undefined && parsed !== null && ['clear', 'new', 'resume'].includes(parsed.name)) {
          echoCommand()
          appendSystem('当前任务仍在执行；完成后或按 Ctrl-C 取消。', 'warn')
          return
        }
        const result = await executeSlashCommand(line, {
          session: sessionRef.current,
          conductor,
          manifest,
          sessionStore,
          workspace,
          ...(props.configWorkspace !== undefined ? { configWorkspace: props.configWorkspace } : {}),
          mode,
          columns,
          ...(props.home !== undefined ? { home: props.home } : {}),
          ...(props.model !== undefined ? { model: props.model } : {}),
        })
        if (result === null) return
        if (result.effect?.kind === 'switch-session') {
          const previousChatId = sessionRef.current.id
          const target = result.effect.session
          const targetAgent = resolveSessionAgent(target, manifest)
          const normalizedTarget = normalizeSession(target, targetAgent)
          if (previousChatId !== normalizedTarget.id) closeChatSafe(conductor, previousChatId)
          sessionRef.current = normalizedTarget
          activeAgentRef.current = targetAgent
          setActiveAgent(targetAgent)
          const switched = result.effect
          if (switched.clear) clearTerminal()
          // Session switches render the target's history from scratch; the
          // command's confirmation line is appended as the last item so it is
          // never swallowed by the early return below.
          const baseItems = switched.resumed
            ? chatItemsFromSession(normalizedTarget, { resumed: false })
            : switched.clear
              ? []
              : restoreItemsFor(normalizedTarget, false, mode, columns)
          setItemsSafe(baseItems)
          resetInputState(normalizedTarget)
          setViewEpoch((value) => value + 1)
          setRunOutcome('idle')
          if (result.text.length > 0) {
            appendSystem(result.text, result.kind === 'error' ? 'error' : 'info')
          }
          return
        }
        if (result.effect?.kind === 'set-agent') {
          const agent = result.effect.agent
          activeAgentRef.current = agent
          setActiveAgent(agent)
          const at = new Date().toISOString()
          mutateSession((session) =>
            withEvent(
              { ...session, activeAgent: agent },
              { type: 'command', message: `${result.command} → ${agent}` },
              at,
            ),
          )
          echoCommand()
          if (result.text.length > 0) appendSystem(result.text, 'info')
          return
        }
        if (result.effect?.kind === 'start-turn') {
          if (activeRef.current !== undefined) {
            echoCommand()
            appendSystem('当前任务仍在执行；完成后或按 Ctrl-C 取消。', 'warn')
            return
          }
          // The slash invocation is the user-visible row for `/ask`, while the
          // conductor still receives only the message text.
          setRunOutcome('idle')
          const promise = startRun(result.effect.message, {
            agent: result.effect.agent,
            userDisplay: line,
          })
          runPromiseRef.current = promise
          try {
            await promise
          } finally {
            runPromiseRef.current = undefined
          }
          return
        }
        if (result.effect?.kind === 'clear') {
          // Nothing to echo: the clear wipes the viewport before output appears.
          clearTerminal()
          setItemsSafe([])
          setViewEpoch((value) => value + 1)
          setRunOutcome('idle')
        } else {
          // Inline commands appear above their output so each block has an owner.
          echoCommand()
        }
        if (result.text.length > 0) {
          appendSystem(result.text, result.kind === 'error' ? 'error' : 'info')
        }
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
        appendSystem('当前任务仍在执行；完成后或按 Ctrl-C 取消。', 'warn')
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
    [
      appendItem,
      appendSystem,
      clearTerminal,
      columns,
      conductor,
      gracefulShutdown,
      manifest,
      mode,
      mutateSession,
      props.configWorkspace,
      props.home,
      props.model,
      resetInputState,
      sessionStore,
      setItemsSafe,
      startRun,
      workspace,
    ],
  )

  const applyInputAction = useCallback(
    (action: InputAction) => {
      const transition = reduceInput(inputStateRef.current, action)
      inputStateRef.current = transition.state
      setInputState(transition.state)
      if (transition.effect?.type === 'submit') void handleSubmit(transition.effect.value)
    },
    [handleSubmit],
  )

  const cancelActiveTurn = useCallback((): boolean => {
    const active = activeRef.current
    const pending = pendingRef.current
    if (active === undefined && pending === undefined) return false
    active?.handle.cancel('用户 Ctrl-C')
    broker.cancelPending()
    pending?.settle({ granted: false, note: '用户中断（Ctrl-C）' })
    setActivity('正在取消…')
    return true
  }, [broker])

  useInput((inputChar, key) => {
    if (!(key.ctrl && inputChar === 'c')) return
    // An in-flight turn cancels and returns to the prompt; Ctrl-C only exits
    // once the session is idle.
    if (!cancelActiveTurn()) void gracefulShutdown()
  })

  const mascotState: MascotState =
    pendingApproval !== undefined
      ? 'approval'
      : busy
        ? 'thinking'
        : runOutcome === 'succeeded'
          ? 'done'
          : runOutcome === 'failed'
            ? 'error'
            : 'waiting'
  const modelLabel = props.model ?? (mode === 'mock' ? 'mock' : '未知模型')
  const agentLabel = activeAgent
  const promptLabel = `${activeAgent} › `
  const inputWrapWidth = Math.max(1, columns - displayWidth(promptLabel))
  const inputRows = layoutInput(inputState.value, inputState.cursor, inputWrapWidth, { maxRows: inputMaxRows }).rows.length
  const showHint = busy || (inputState.value.length === 0 && inputState.completion === undefined)
  const activeRows = computeActiveRowsBudget({
    windowRows,
    columns,
    busy,
    inputRows,
    hasCompletion: inputState.completion !== undefined,
    hasApproval: pendingApproval !== undefined,
    showHint,
  })
  // Match the prompt hint to the spinner phase so waiting/streaming never
  // contradict each other; the draft stays editable but Enter cannot submit.
  const activityPhase = (activity ?? '处理中').split(' · ')[0] ?? '处理中'
  const busyHint = busy ? `${activityPhase} · 回车暂不可提交 · Ctrl-C 取消` : undefined

  return (
    <Box flexDirection="column">
      <EventList
        key={viewEpoch}
        items={items}
        busy={busy}
        activeRunId={activeRunId}
        width={columns}
        rows={activeRows}
        {...(props.onRenderItem !== undefined ? { onRenderItem: props.onRenderItem } : {})}
      />
      <Mascot
        state={mascotState}
        version={props.version ?? '0.0.0'}
        mode={mode}
        model={modelLabel}
        workspace={workspace}
        agent={agentLabel}
        columns={columns}
        {...(props.home !== undefined ? { home: props.home } : {})}
      />
      {busy ? (
        <Box marginTop={1}>
          <Spinner label={activity ?? '处理中'} />
        </Box>
      ) : null}
      {pendingApproval !== undefined ? (
        <ApprovalPrompt view={pendingApproval.view} onDecision={pendingApproval.settle} width={columns} />
      ) : (
        <Box flexDirection="column" marginTop={1}>
          <PromptInput
            state={inputState}
            onAction={applyInputAction}
            width={columns}
            completion={completionConfig}
            active
            busy={busy}
            {...(busyHint !== undefined ? { busyHint } : {})}
            maxRows={inputMaxRows}
            prompt={promptLabel}
          />
        </Box>
      )}
    </Box>
  )
}
