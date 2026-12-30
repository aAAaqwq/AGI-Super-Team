import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { homedir } from 'node:os'
import { Box, Text, useApp, useInput, useStdout, useWindowSize } from 'ink'
import { roleBudgetStatus, type RoleBudgets, type ChatTurnDelegation, type ChatTurnEvent, type ChatTurnHandle, type ChatTurnResult, type Conductor } from '@ast/conductor'
import type { ApprovalPromptResult, ApprovalPromptView } from '@ast/conductor/approval'
import type { Receipt, RuntimeManifest } from '@ast/contracts'
import type { ChatRunRecord, ChatRunStatus, ChatSession, ChatSessionEvent, ChatUsageState, SessionStore } from '../sessions/store.js'
import type { ApprovalBroker } from '../approval/bridge.js'
import { errorInfo } from '../errors.js'
import {
  applyConductorEvent,
  chatErrorText,
  chatItemsFromSession,
  chatPlanTasksFromPlan,
  formatApprovalRecordLine,
  makeWelcomeItem,
  shortSessionId,
  type ChatItem,
  type ChatTone,
} from '../render/chat.js'
import {
  SLASH_COMMANDS,
  executeSlashCommand,
  parseSlashCommand,
} from '../commands/chat-commands.js'
import { copyAssistantReply } from '../commands/chat-copy.js'
import { loadModelCatalog, type ModelChoice } from '../commands/model-catalog.js'
import { buildRoleIndex } from '../commands/agent-index.js'
import { buildHandoverBlock, countVisibleMessages } from '../sessions/handover.js'
import { displayWidth } from '../render/width.js'
import { ApprovalPrompt } from './ApprovalPrompt.js'
import { copyToClipboard, type ClipboardFn } from './clipboard.js'
import { DOUBLE_PRESS_WINDOW_MS, advanceDoublePress } from './double-press.js'
import { EventList, completedTranscriptRows, settleUnfinishedItems } from './EventList.js'
import {
  clearTerminalScreen,
  closeChatSafe,
  currentAgentSessions,
  normalizeSession,
  resolveSessionAgent,
  shutdownConductorSafe,
  type TerminalClearStream,
} from './chat-session.js'
import { HistorySearchView } from './HistorySearchView.js'
import { buildShortcutLines, matchKey } from './keymap.js'
import type { FooterContextKind, FooterNoticeTone } from './Footer.js'
import type { MascotState } from './Mascot.js'
import { Composer, RunningStatus, deriveRunningStatus } from './Composer.js'
import { DEFAULT_PROMPT, PromptInput } from './PromptInput.js'
import { layoutInput } from './input-layout.js'
import { ShortcutsOverlay } from './ShortcutsOverlay.js'
import { ModelPicker, buildModelPickerLines, type ModelPickerState } from './ModelPicker.js'
import { EffortPicker, EFFORT_CHOICES, initialEffortPickerIndex, type EffortChoice, type EffortPickerState } from './EffortPicker.js'
import { SessionPicker, SESSION_PICKER_ROWS, type SessionPickerState } from './SessionPicker.js'
import { detectRoleMention } from './role-mention.js'
import { nextPermissionMode, permissionModeChoice, normalizePermissionMode } from './permission-modes.js'
import { SlashMenu } from './SlashMenu.js'
import {
  buildSlashMenu,
  buildSlashMenuLines,
  resolveSlashMenuSelection,
  type SlashMenuModel,
  type SlashMenuSelection,
} from './slash-menu.js'
import {
  backspaceHistorySearchQuery,
  buildHistorySearchLines,
  createHistorySearch,
  currentHistorySearchMatch,
  cycleHistorySearchOlder,
  updateHistorySearchQuery,
  type HistorySearchState,
} from './history-search.js'
import {
  createInputState,
  isCompletionCycle,
  reduceInput,
  type CompletionConfig,
  type InputAction,
  type InputState,
} from './input-model.js'

export interface ChatAppProps {
  readonly session: ChatSession
  readonly resumed: boolean
  /** Open the session picker immediately for `ast chat --resume` without an id. */
  readonly resumePicker?: boolean
  readonly mode: 'mock' | 'live'
  readonly workspace: string
  readonly configWorkspace?: string
  readonly kitId?: string
  readonly timeoutMs?: number
  readonly conductor: Conductor
  readonly broker: ApprovalBroker
  readonly sessionStore: SessionStore
  readonly budgets?: RoleBudgets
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
  /** Reveals folded detail rows in the transcript (Ctrl+O toggles this). */
  readonly expanded?: boolean
  /** Clipboard writer override (tests inject a fake instead of spawning pbcopy/xclip). */
  readonly clipboard?: ClipboardFn | undefined
}

export const ESC_CLEAR_HINT = '再按 Esc 清空输入'
export const CTRL_C_EXIT_HINT = '再按一次 Ctrl+C 退出（或 Ctrl+D）'
export const CLEAR_SCREEN_NOTICE = '已清屏；会话记录保留，/new 开新会话。'

/** Leaves spare rows so Ink never thinks the active frame overflows the viewport. */
export const TERMINAL_SAFETY_ROWS = 2
export const RESIZE_DEBOUNCE_MS = 120
/** Conservative height (incl. marginTop) of the round approval prompt box. */
export const APPROVAL_BLOCK_ROWS = 10
export const COMPOSER_RULE_ROWS = 2
export const COMPOSER_TOP_GAP_ROWS = 1
export const FOOTER_ROWS = 1
export const MIN_ACTIVE_ROWS = 3

/** Toast timings: copy confirmation, copy error, and Ctrl+O expand/collapse notice. */
export const COPY_TOAST_MS = 2500
export const COPY_ERROR_TOAST_MS = 5000
export const EXPAND_TOAST_MS = 2500

export interface ChromeRowsInput {
  readonly busy: boolean
  readonly inputRows: number
  readonly hasCompletion: boolean
  readonly hasApproval: boolean
  readonly menuRows?: number | undefined
}

/** Fixed chrome rows rendered below the active region (status, rules, input, footer). */
export function computeChromeRows(input: ChromeRowsInput): number {
  const statusRows = input.busy ? 1 : 0
  const inputBlockRows = input.hasApproval
    ? APPROVAL_BLOCK_ROWS
    : Math.max(1, input.inputRows) + (input.hasCompletion ? 1 : 0) + Math.max(0, input.menuRows ?? 0)
  return statusRows + COMPOSER_TOP_GAP_ROWS + COMPOSER_RULE_ROWS + inputBlockRows + FOOTER_ROWS
}

export interface ActiveRowsBudgetInput {
  readonly windowRows: number
  readonly columns: number
  readonly busy: boolean
  readonly inputRows: number
  readonly hasCompletion: boolean
  readonly hasApproval: boolean
  /** Slash menu rows rendered above the prompt; reduces the active area. */
  readonly menuRows?: number | undefined
}

/**
 * Active-region row budget: terminal rows minus the fixed chrome rendered
 * below it (running status line, composer rules, input/approval block, footer)
 * and a small safety margin.
 */
export function computeActiveRowsBudget(input: ActiveRowsBudgetInput): number {
  return Math.max(
    MIN_ACTIVE_ROWS,
    input.windowRows - computeChromeRows(input) - TERMINAL_SAFETY_ROWS,
  )
}

export interface FrameHeightInput {
  readonly windowRows: number
  readonly completedRows: number
  readonly chromeRows: number
  readonly busy: boolean
}

/**
 * Height of the dynamic frame (active transcript + spacer + composer). Rows
 * left over after the committed <Static> transcript keep the composer pinned
 * to the terminal bottom; once history fills the screen the frame shrinks to
 * the chrome (plus a small active slot while busy) so new static lines stay
 * visible above the composer.
 */
export function computeFrameHeight(input: FrameHeightInput): number {
  // Ink appends a trailing newline to non-fullscreen frames; reserving the
  // last terminal row keeps that newline from scrolling the welcome block off
  // the top when static + dynamic content would otherwise fill the viewport.
  const usableRows = Math.max(1, input.windowRows - 1)
  const remainingRows = usableRows - input.completedRows
  const fitRows = Math.max(input.chromeRows, Math.min(usableRows, remainingRows))
  const minFrameRows = Math.min(
    usableRows,
    input.chromeRows + (input.busy ? TERMINAL_SAFETY_ROWS + MIN_ACTIVE_ROWS : 0),
  )
  return Math.max(fitRows, minFrameRows)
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

interface WelcomeChrome {
  readonly model: string
  readonly agent: string
  readonly workspace: string
  readonly home?: string | undefined
}

function welcomeFor(session: ChatSession, mode: 'mock' | 'live', chrome: WelcomeChrome): ChatItem {
  return makeWelcomeItem({
    sessionId: session.id,
    mode,
    model: chrome.model,
    agent: chrome.agent,
    workspace: chrome.workspace,
    state: 'waiting',
    at: session.createdAt,
    ...(chrome.home !== undefined ? { home: chrome.home } : {}),
  })
}

function restoreItemsFor(
  session: ChatSession,
  resumed: boolean,
  mode: 'mock' | 'live',
  chrome: WelcomeChrome,
): ChatItem[] {
  const welcome = welcomeFor(session, mode, chrome)
  const restored = chatItemsFromSession(session, { resumed })
  if (!resumed) return [welcome, ...restored]
  // The resumed transcript carries a short confirmation line; shorten any
  // legacy full UUID there and never render a `--resume <id>` banner.
  const short = shortSessionId(session.id)
  const systemIndex = restored.findIndex((item) => item.kind === 'system')
  if (short === session.id || systemIndex === -1) return [welcome, ...restored]
  const first = restored[systemIndex]!
  if (first.kind !== 'system') return [welcome, ...restored]
  const updated = [...restored]
  updated[systemIndex] = { ...first, text: first.text.replace(session.id, short) }
  return [welcome, ...updated]
}

/** Slash commands that can run without waiting for the active turn to finish. */
export const BUSY_IMMEDIATE_COMMANDS: ReadonlySet<string> = new Set([
  '/help',
  '/shortcuts',
  '/model',
  '/effort',
  '/permission',
  '/cwd',
  '/cd',
  '/workspace',
  '/context',
  '/cost',
  '/monitor',
  '/config',
  '/copy',
  '/team',
  '/skills',
  '/memory',
  '/receipt',
  '/route',
  '/agent',
  '/ceo',
])

function safeGetChatUsage(conductor: Conductor, chatId: string): ChatUsageState | undefined {
  if (typeof conductor.getChatUsage !== 'function') return undefined
  try {
    const snapshot = conductor.getChatUsage(chatId)
    return snapshot !== undefined && snapshot.totals.requests > 0 ? snapshot : undefined
  } catch {
    return undefined
  }
}

interface QueuedTurn {
  readonly message: string
  readonly display: string
  readonly agent?: string | undefined
  readonly itemId: string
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

interface StartRunOptions {
  readonly agent?: string
  readonly userDisplay?: string
  readonly queued?: boolean
  readonly itemId?: string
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

  const defaultModelLabel = props.model ?? (mode === 'mock' ? 'mock' : '未知模型')
  const [sessionModel, setSessionModel] = useState<string | undefined>(initialSession.model)
  const [sessionEffort, setSessionEffort] = useState<string | undefined>(initialSession.effort)
  const [sessionPermissionMode, setSessionPermissionMode] = useState<string | undefined>(initialSession.permissionMode)
  const initialModelLabel = initialSession.model ?? defaultModelLabel
  const initialAgent = resolveSessionAgent(initialSession, manifest, props.activeAgent)
  const initialWorkspace = initialSession.workspace ?? workspace
  const [sessionWorkspace, setSessionWorkspace] = useState<string>(initialWorkspace)
  const workspaceRef = useRef<string>(initialWorkspace)
  const normalizedInitialSession = normalizeSession(initialSession, initialAgent)
  const welcomeChrome = useMemo<WelcomeChrome>(
    () => ({
      model: initialModelLabel,
      agent: initialAgent,
      workspace: initialWorkspace,
      ...(props.home !== undefined ? { home: props.home } : {}),
    }),
    [initialAgent, initialModelLabel, props.home, initialWorkspace],
  )
  const sessionRef = useRef<ChatSession>(normalizedInitialSession)
  const [items, setItems] = useState<ChatItem[]>(() =>
    restoreItemsFor(normalizedInitialSession, props.resumed, mode, welcomeChrome),
  )
  const itemsRef = useRef<ChatItem[]>(items)
  const [viewEpoch, setViewEpoch] = useState(0)
  const [expanded, setExpanded] = useState<boolean>(props.expanded ?? false)
  const expandedRef = useRef(expanded)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [modelPicker, setModelPicker] = useState<ModelPickerState | undefined>(undefined)
  const modelPickerRequestRef = useRef(0)
  const [effortPicker, setEffortPicker] = useState<EffortPickerState | undefined>(undefined)
  const [sessionPicker, setSessionPicker] = useState<SessionPickerState | undefined>(undefined)
  const [historySearch, setHistorySearch] = useState<HistorySearchState | undefined>(undefined)
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false)
  const [slashMenuSelection, setSlashMenuSelection] = useState<SlashMenuSelection | undefined>(undefined)
  const [notice, setNotice] = useState<{ readonly text: string; readonly tone: FooterNoticeTone } | undefined>(
    undefined,
  )
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const escArmRef = useRef<number | undefined>(undefined)
  const ctrlCArmRef = useRef<number | undefined>(undefined)
  const slashMenuDismissedRef = useRef(false)
  const slashMenuSelectionRef = useRef<SlashMenuSelection | undefined>(undefined)
  const expandedPropRef = useRef(props.expanded)
  const [inputState, setInputState] = useState<InputState>(() =>
    createInputState({ history: initialSession.messages.filter((message) => message.role === 'user').map((message) => message.text) }),
  )
  const inputStateRef = useRef(inputState)
  const [busy, setBusy] = useState(false)
  const [activeRunId, setActiveRunId] = useState<string | undefined>(undefined)
  const [turnStartedAt, setTurnStartedAt] = useState<number | undefined>(undefined)
  const [runOutcome, setRunOutcome] = useState<'idle' | 'succeeded' | 'failed' | 'cancelled'>('idle')
  const [activity, setActivity] = useState<string | undefined>(undefined)
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | undefined>(undefined)
  const [activeAgent, setActiveAgent] = useState<string>(initialAgent)

  const pendingRef = useRef<PendingApprovalState | undefined>(undefined)
  const activeRef = useRef<ActiveRun | undefined>(undefined)
  const activeAgentRef = useRef(initialAgent)
  const runPromiseRef = useRef<Promise<void> | undefined>(undefined)
  const queuedRef = useRef<QueuedTurn[]>([])
  const [queuedCount, setQueuedCount] = useState(0)
  const startRunRef = useRef<((message: string, options?: StartRunOptions) => Promise<void>) | undefined>(undefined)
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
  useEffect(() => {
    if (props.expanded === undefined) return
    if (expandedPropRef.current === props.expanded) return
    expandedPropRef.current = props.expanded
    // Same replay as Ctrl+O so <Static> history restyles at the new state.
    clearTerminalRef.current()
    expandedRef.current = props.expanded
    setExpanded(props.expanded)
    setViewEpoch((value) => value + 1)
  }, [props.expanded])
  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== undefined) clearTimeout(noticeTimerRef.current)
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

  useEffect(() => {
    if (props.resumePicker !== true) return
    try {
      const sessions = props.sessionStore.list().filter((session) => session.id !== sessionRef.current.id)
      if (sessions.length > 0) setSessionPicker({ kind: 'resume', sessions, index: 0 })
      else appendSystem('没有可恢复的会话；已打开新会话。')
    } catch (error) {
      const info = errorInfo(error)
      appendSystem(`读取会话列表失败：${info.message} [${info.code}]`, 'error')
    }
  }, [appendSystem, props.resumePicker, props.sessionStore])

  const showNotice = useCallback(
    (text: string, tone: FooterNoticeTone = 'warn', durationMs: number = DOUBLE_PRESS_WINDOW_MS) => {
      if (noticeTimerRef.current !== undefined) clearTimeout(noticeTimerRef.current)
      if (mountedRef.current) setNotice({ text, tone })
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = undefined
        if (mountedRef.current) setNotice(undefined)
      }, durationMs)
    },
    [],
  )

  const clearNotice = useCallback(() => {
    if (noticeTimerRef.current !== undefined) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = undefined
    }
    if (mountedRef.current) setNotice(undefined)
  }, [])

  const commitInputState = useCallback((next: InputState) => {
    inputStateRef.current = next
    if (mountedRef.current) setInputState(next)
  }, [])

  const setSlashMenuDismissedState = useCallback((dismissed: boolean) => {
    slashMenuDismissedRef.current = dismissed
    if (mountedRef.current) setSlashMenuDismissed(dismissed)
  }, [])

  const setSlashMenuSelectionState = useCallback((selection: SlashMenuSelection | undefined) => {
    slashMenuSelectionRef.current = selection
    if (mountedRef.current) setSlashMenuSelection(selection)
  }, [])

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

  const toggleExpanded = useCallback(() => {
    // <Static> prints completed items once, so reprint history by clearing and
    // remounting EventList at the new expanded state (same path as resize).
    const next = !expandedRef.current
    expandedRef.current = next
    clearTerminalRef.current()
    setExpanded(next)
    setViewEpoch((value) => value + 1)
    // Long expanded histories can scroll the block header off-screen; keep the
    // current Ctrl+O affordance visible in the footer for a moment.
    showNotice(next ? '已展开细节 · ctrl+o 收起' : '已收起细节 · ctrl+o 展开', 'info', EXPAND_TOAST_MS)
  }, [showNotice])

  const performClearScreen = useCallback(() => {
    if (activeRef.current !== undefined || pendingRef.current !== undefined) {
      appendSystem('当前任务仍在执行；完成后或按 Ctrl-C 取消。', 'warn')
      return
    }
    escArmRef.current = undefined
    ctrlCArmRef.current = undefined
    clearNotice()
    setHistorySearch(undefined)
    setShortcutsOpen(false)
    clearTerminalRef.current()
    setItemsSafe([])
    setViewEpoch((value) => value + 1)
    setRunOutcome('idle')
    appendSystem(CLEAR_SCREEN_NOTICE, 'info')
  }, [appendSystem, clearNotice, setItemsSafe])

  const commitAgentSwitch = useCallback(
    (agent: string, eventMessage: string, confirmation: string) => {
      activeAgentRef.current = agent
      setActiveAgent(agent)
      const at = new Date().toISOString()
      mutateSession((session) =>
        withEvent({ ...session, activeAgent: agent }, { type: 'command', message: eventMessage }, at),
      )
      if (confirmation.length > 0) appendSystem(confirmation, 'success')
    },
    [appendSystem, mutateSession],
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
    async (message: string, turnOptions?: StartRunOptions) => {
      const chatId = sessionRef.current.id
      const activeAgentAtStart = activeAgentRef.current
      // /ask overrides the role for this turn only; activeAgentRef stays put.
      const agent = turnOptions?.agent ?? activeAgentAtStart
      const persistedAgentSessions = { ...(sessionRef.current.agentSessions ?? {}) }
      const handover = buildHandoverBlock(sessionRef.current, agent)
      const userAt = new Date().toISOString()
      if (turnOptions?.itemId !== undefined) {
        setItemsSafe(
          itemsRef.current.map((item) =>
            item.kind === 'user' && item.id === turnOptions.itemId ? { ...item, queued: false } : item,
          ),
        )
      } else {
        appendItem({
          kind: 'user',
          id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text: turnOptions?.userDisplay ?? message,
          at: userAt,
        })
      }

      let handle: ChatTurnHandle
      try {
        handle = conductor.chatTurn({
          chatId,
          agent,
          message,
          ...(handover.text.length > 0 ? { handover: handover.text } : {}),
          workspace: workspaceRef.current,
          agentSessions: persistedAgentSessions,
          ...(sessionRef.current.usage !== undefined ? { priorUsage: sessionRef.current.usage } : {}),
          ...(sessionRef.current.model !== undefined ? { model: sessionRef.current.model } : {}),
          ...(sessionRef.current.effort !== undefined ? { reasoningEffort: sessionRef.current.effort } : {}),
          ...(sessionRef.current.permissionMode !== undefined
            ? { permissionMode: sessionRef.current.permissionMode }
            : {}),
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
      setTurnStartedAt(Date.now())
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
          if (runStatus === 'cancelled') appendSystem('已取消', 'warn')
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
        const usage = turnResult?.usage ?? safeGetChatUsage(conductor, chatId)
        if (props.budgets && usage) {
          for (const [role, record] of Object.entries(usage.roles)) {
            const status = roleBudgetStatus(role, record.totalTokens, props.budgets)
            const before = sessionRef.current.usage?.roles[role]?.totalTokens ?? 0
            if (status?.reached && before < status.limit) {
              appendSystem(`${role} 已用 ${record.totalTokens} / ${status.limit} token${status.blocked ? '，已暂停该角色的新任务' : '，可用 /cost 查看'}`, 'warn')
            }
          }
        }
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
            ...(usage !== undefined ? { usage } : {}),
          }
          const statusText = failure !== undefined ? `${runStatus} · ${failure.message} [${failure.code}]` : runStatus
          return withEvent(next, { type: 'run.finished', runId, message: statusText }, finishedAt)
        })
        if (mountedRef.current) {
          const settled = settleUnfinishedItems(itemsRef.current)
          if (settled !== itemsRef.current) setItemsSafe(settled)
          setActiveRunId(undefined)
          setBusy(false)
          setTurnStartedAt(undefined)
          setActivity(undefined)
        }
        const nextQueued = queuedRef.current.shift()
        if (nextQueued !== undefined) {
          if (mountedRef.current) setQueuedCount(queuedRef.current.length)
          if (!shutdownRef.current) {
            setTimeout(() => {
              if (!mountedRef.current || shutdownRef.current) return
              const promise = startRunRef.current?.(nextQueued.message, {
                ...(nextQueued.agent !== undefined ? { agent: nextQueued.agent } : {}),
                userDisplay: nextQueued.display,
                itemId: nextQueued.itemId,
                queued: true,
              })
              if (promise !== undefined) runPromiseRef.current = promise
            }, 0)
          }
        } else if (mountedRef.current) {
          setQueuedCount(0)
        }
      }
    },
    [appendItem, appendSystem, broker, conductor, mode, mutateSession, props.timeoutMs, setItemsSafe, workspace],
  )

  startRunRef.current = startRun

  const enqueueTurn = useCallback(
    (message: string, options?: { readonly agent?: string; readonly userDisplay?: string }) => {
      const itemId = `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const display = options?.userDisplay ?? message
      appendItem({
        kind: 'user',
        id: itemId,
        text: display,
        at: new Date().toISOString(),
        queued: true,
      })
      queuedRef.current.push({
        message,
        display,
        ...(options?.agent !== undefined ? { agent: options.agent } : {}),
        itemId,
      })
      setQueuedCount(queuedRef.current.length)
    },
    [appendItem],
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
      clearNotice()
      escArmRef.current = undefined
      ctrlCArmRef.current = undefined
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
        if (activeRef.current !== undefined && parsed !== null && ['clear', 'new', 'resume', 'rewind'].includes(parsed.name)) {
          echoCommand()
          appendSystem('当前任务仍在执行；完成后或按 Ctrl-C 取消。', 'warn')
          return
        }
        const result = await executeSlashCommand(line, {
          session: sessionRef.current,
          conductor,
          manifest,
          sessionStore,
          ...(props.budgets ? { budgets: props.budgets } : {}),
          workspace: workspaceRef.current,
          ...(props.configWorkspace !== undefined ? { configWorkspace: props.configWorkspace } : {}),
          mode,
          columns,
          ...(props.home !== undefined ? { home: props.home } : {}),
          ...(props.model !== undefined ? { model: props.model } : {}),
          ...(props.clipboard !== undefined ? { clipboard: props.clipboard } : {}),
          getChatUsage: () => {
            try {
              if (typeof conductor.getChatUsage === 'function') return conductor.getChatUsage(sessionRef.current.id)
            } catch {
              // Fall back to the persisted session snapshot.
            }
            return sessionRef.current.usage
          },
          runtime: {
            busy: activeRef.current !== undefined || pendingRef.current !== undefined,
            ...(activeRunId !== undefined ? { runId: activeRunId } : {}),
            agent: activeRef.current?.agent ?? activeAgentRef.current,
            ...(turnStartedAt !== undefined ? { startedAt: turnStartedAt } : {}),
            ...(activity !== undefined ? { activity } : {}),
            queued: queuedRef.current.length,
          },
        })
        if (result === null) return
        if (result.effect?.kind === 'switch-session') {
          const previousChatId = sessionRef.current.id
          const target = result.effect.session
          const targetAgent = resolveSessionAgent(target, manifest)
          const normalizedTarget = normalizeSession(target, targetAgent)
          if (result.effect.resetChat === true) {
            try {
              if (typeof conductor.resetChat === 'function') await conductor.resetChat(previousChatId)
              else closeChatSafe(conductor, previousChatId)
            } catch {
              // Rewind already persisted the session; a reset failure falls back
              // to a fresh session id mapping on the next turn.
            }
          } else if (previousChatId !== normalizedTarget.id) {
            closeChatSafe(conductor, previousChatId)
          }
          sessionRef.current = normalizedTarget
          activeAgentRef.current = targetAgent
          setActiveAgent(targetAgent)
          setSessionModel(normalizedTarget.model)
          setSessionEffort(normalizedTarget.effort)
          setSessionPermissionMode(normalizedTarget.permissionMode)
          const targetWorkspace =
            normalizedTarget.workspace ?? (result.command === '/new' ? workspaceRef.current : workspace)
          workspaceRef.current = targetWorkspace
          setSessionWorkspace(targetWorkspace)
          if (typeof conductor.setWorkspace === 'function' && normalizedTarget.workspace !== undefined) {
            try {
              await conductor.setWorkspace(normalizedTarget.id, targetWorkspace)
            } catch {
              // Session switch still opens; the next turn surfaces any workspace error.
            }
          }
          queuedRef.current = []
          setQueuedCount(0)
          const switched = result.effect
          if (switched.clear) clearTerminal()
          // Session switches render the target's history from scratch; the
          // welcome block sits at the top and the command's confirmation line
          // is appended as the last item so it is never swallowed below.
          const targetChrome: WelcomeChrome = {
            model: normalizedTarget.model ?? defaultModelLabel,
            agent: targetAgent,
            workspace: targetWorkspace,
            ...(props.home !== undefined ? { home: props.home } : {}),
          }
          const baseItems = [
            welcomeFor(normalizedTarget, mode, targetChrome),
            ...chatItemsFromSession(normalizedTarget, { resumed: false }),
          ]
          setItemsSafe(baseItems)
          resetInputState(normalizedTarget)
          setViewEpoch((value) => value + 1)
          setHistorySearch(undefined)
          setShortcutsOpen(false)
          setRunOutcome('idle')
          if (result.text.length > 0) {
            appendSystem(result.text, result.kind === 'error' ? 'error' : 'info')
          }
          return
        }
        if (result.effect?.kind === 'open-model-picker') {
          echoCommand()
          setEffortPicker(undefined)
          const requestId = modelPickerRequestRef.current + 1
          modelPickerRequestRef.current = requestId
          setModelPicker({
            choices: [],
            index: 0,
            currentModel: sessionRef.current.model,
            defaultModel: null,
            loading: true,
          })
          const cwd = props.configWorkspace ?? workspace
          void loadModelCatalog({ cwd, home: props.home ?? homedir(), env: process.env })
            .then((catalog) => {
              if (!mountedRef.current || modelPickerRequestRef.current !== requestId) return
              const currentValue = sessionRef.current.model ?? null
              const found = catalog.choices.findIndex((choice) => choice.value === currentValue)
              setModelPicker({
                choices: catalog.choices,
                index: found >= 0 ? found : 0,
                currentModel: sessionRef.current.model,
                defaultModel: catalog.defaultModel,
                loading: false,
                ...(catalog.warning !== undefined ? { warning: catalog.warning } : {}),
              })
            })
            .catch(() => {
              if (!mountedRef.current || modelPickerRequestRef.current !== requestId) return
              setModelPicker({
                choices: [],
                index: 0,
                currentModel: sessionRef.current.model,
                defaultModel: null,
                loading: false,
                warning: '读取模型配置失败；运行 ast config 检查',
              })
            })
          return
        }
        if (result.effect?.kind === 'open-effort-picker') {
          echoCommand()
          setModelPicker(undefined)
          setEffortPicker({ index: initialEffortPickerIndex(sessionRef.current.effort), current: sessionRef.current.effort })
          return
        }
        if (result.effect?.kind === 'open-session-picker') {
          echoCommand()
          setModelPicker(undefined)
          setEffortPicker(undefined)
          setSessionPicker({ kind: 'resume', sessions: result.effect.sessions, index: 0 })
          return
        }
        if (result.effect?.kind === 'open-rewind-picker') {
          echoCommand()
          setModelPicker(undefined)
          setEffortPicker(undefined)
          setSessionPicker({ kind: 'rewind', session: sessionRef.current, turns: result.effect.turns, index: 0 })
          return
        }
        if (result.effect?.kind === 'set-workspace') {
          echoCommand()
          const target = result.effect.workspace
          if (typeof conductor.setWorkspace === 'function') {
            try {
              await conductor.setWorkspace(sessionRef.current.id, target)
            } catch (error) {
              const info = errorInfo(error)
              appendSystem(`切换工作区失败：${info.message} [${info.code}]`, 'error')
              return
            }
          }
          const at = new Date().toISOString()
          mutateSession((session) =>
            withEvent({ ...session, workspace: target }, { type: 'command', message: `${result.command} ${target}` }, at),
          )
          workspaceRef.current = target
          setSessionWorkspace(target)
          if (result.text.length > 0) appendSystem(result.text, 'info')
          return
        }
        if (result.effect?.kind === 'set-session-options') {
          echoCommand()
          const effect = result.effect
          const at = new Date().toISOString()
          const nextSession = mutateSession((session) => {
            let patched: ChatSession = session
            if (effect.model !== undefined) {
              const { model: _previousModel, ...rest } = patched
              patched = effect.model === null ? rest : { ...rest, model: effect.model }
            }
            if (effect.effort !== undefined) {
              const { effort: _previousEffort, ...rest } = patched
              patched = effect.effort === null ? rest : { ...rest, effort: effect.effort }
            }
            if (effect.permissionMode !== undefined) {
              const { permissionMode: _previousPermission, ...rest } = patched
              patched =
                effect.permissionMode === null ? rest : { ...rest, permissionMode: effect.permissionMode }
            }
            return withEvent(patched, { type: 'command', message: result.command }, at)
          })
          setSessionModel(nextSession.model)
          setSessionEffort(nextSession.effort)
          setSessionPermissionMode(nextSession.permissionMode)
          if (effect.permissionMode !== undefined && typeof conductor.setPermissionMode === 'function') {
            try {
              await conductor.setPermissionMode(nextSession.id, normalizePermissionMode(nextSession.permissionMode))
            } catch (error) {
              const info = errorInfo(error)
              appendSystem(`审批模式切换失败：${info.message} [${info.code}]`, 'error')
            }
          }
          if (result.text.length > 0) appendSystem(result.text, 'info')
          return
        }
        if (result.effect?.kind === 'set-agent') {
          const agent = result.effect.agent
          echoCommand()
          commitAgentSwitch(agent, `${result.command} → ${agent}`, result.text)
          return
        }
        if (result.effect?.kind === 'start-turn') {
          if (activeRef.current !== undefined) {
            enqueueTurn(result.effect.message, { agent: result.effect.agent, userDisplay: line })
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
          setHistorySearch(undefined)
          setShortcutsOpen(false)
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
      const mention = detectRoleMention(line, roleIds)
      if (activeRef.current !== undefined) {
        const activeRun = activeRef.current
        // Explicit role mention for a different role: targeted follow-up turn.
        if (mention !== undefined && mention !== activeRun.agent) {
          enqueueTurn(line, { agent: mention })
          return
        }
        // Queued input goes into the running turn when dsh supports steering
        // (Claude Code style); otherwise it stays queued for the next turn.
        if (typeof activeRun.handle.steer === 'function') {
          try {
            await activeRun.handle.steer(line)
            const at = new Date().toISOString()
            appendItem({
              kind: 'user',
              id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              text: line,
              at,
            })
            mutateSession((session) => ({
              ...session,
              messages: [...session.messages, { id: `msg-user-${Date.now()}`, role: 'user', text: line, at }],
            }))
            return
          } catch {
            // Steering can fail (session not ready yet); fall back to the queue.
          }
        }
        enqueueTurn(line, mention !== undefined ? { agent: mention } : undefined)
        return
      }
      const promise = startRun(line, mention !== undefined ? { agent: mention } : undefined)
      runPromiseRef.current = promise
      try {
        await promise
      } finally {
        runPromiseRef.current = undefined
      }
    },
    [
      activeRunId,
      activity,
      appendItem,
      appendSystem,
      clearNotice,
      clearTerminal,
      columns,
      commitAgentSwitch,
      conductor,
      defaultModelLabel,
      enqueueTurn,
      gracefulShutdown,
      manifest,
      mode,
      mutateSession,
      props.clipboard,
      props.configWorkspace,
      props.home,
      resetInputState,
      roleIds,
      sessionStore,
      setItemsSafe,
      startRun,
      turnStartedAt,
      workspace,
    ],
  )

  const applyModelChoice = useCallback(
    (choice: ModelChoice, defaultModel: string | null): void => {
      modelPickerRequestRef.current += 1
      setModelPicker(undefined)
      const at = new Date().toISOString()
      const nextSession = mutateSession((session) => {
        const { model: _previousModel, ...rest } = session
        const patched: ChatSession = choice.value === null ? rest : { ...rest, model: choice.value }
        return withEvent(
          patched,
          { type: 'command', message: choice.value === null ? '/model default' : `/model ${choice.value}` },
          at,
        )
      })
      setSessionModel(nextSession.model)
      appendSystem(
        choice.value === null
          ? `已恢复默认模型${defaultModel !== null ? `：${defaultModel}` : ''}（下一回合生效）`
          : `已切换当前会话模型：${choice.value}（下一回合生效）`,
        'info',
      )
    },
    [appendSystem, mutateSession],
  )

  const applyEffortChoice = useCallback(
    (choice: EffortChoice): void => {
      setEffortPicker(undefined)
      const at = new Date().toISOString()
      const nextSession = mutateSession((session) => {
        const { effort: _previousEffort, ...rest } = session
        const patched: ChatSession = choice.value === null ? rest : { ...rest, effort: choice.value }
        return withEvent(
          patched,
          { type: 'command', message: choice.value === null ? '/effort default' : `/effort ${choice.value}` },
          at,
        )
      })
      setSessionEffort(nextSession.effort)
      appendSystem(
        choice.value === null
          ? '已恢复默认思考强度（模型默认，下一回合生效）'
          : `已设置思考强度：${choice.value}（下一回合生效）`,
        'info',
      )
    },
    [appendSystem, mutateSession],
  )

  const applyInputAction = useCallback(
    (action: InputAction) => {
      const previous = inputStateRef.current
      const transition = reduceInput(previous, action)
      if (transition.state.value !== previous.value) {
        // Typing re-opens a menu dismissed with Esc and drops stale highlight
        // state; plain Tab completion stays on the inline hint path instead of
        // popping the menu back up after an explicit Esc.
        if (action.type !== 'tab') {
          if (slashMenuDismissedRef.current) setSlashMenuDismissedState(false)
        }
        if (slashMenuSelectionRef.current !== undefined) setSlashMenuSelectionState(undefined)
      }
      commitInputState(transition.state)
      if (transition.effect?.type === 'submit') void handleSubmit(transition.effect.value)
    },
    [commitInputState, handleSubmit, setSlashMenuDismissedState, setSlashMenuSelectionState],
  )

  const menuModelFromRef = useCallback((): SlashMenuModel => {
    return buildSlashMenu(inputStateRef.current, completionConfig, {
      dismissed: slashMenuDismissedRef.current,
    })
  }, [completionConfig])

  const completeSlashMenu = useCallback(
    (model: SlashMenuModel, selectedIndex: number) => {
      const entry = model.entries[selectedIndex]
      if (entry === undefined) {
        applyInputAction({ type: 'tab', completion: completionConfig })
        return
      }
      const current = inputStateRef.current
      const cycle =
        isCompletionCycle(current.completion) && current.completion.start === 0
          ? current.completion
          : undefined
      const activeName = cycle?.candidates[cycle.index]?.toLowerCase()
      // First Tab completes the highlighted item; a repeated Tab on an already
      // completed no-arg command cycles to the next match (candidate hint
      // semantics), while ↑/↓ followed by Tab jumps straight to the highlight.
      const completed =
        activeName !== undefined &&
        activeName === entry.name.toLowerCase() &&
        current.value.toLowerCase() === entry.name.toLowerCase()
      const targetIndex = completed ? (selectedIndex + 1) % model.entries.length : selectedIndex
      const target = model.entries[targetIndex] as (typeof model.entries)[number]
      if (target.metadata.args.length > 0) {
        // Trailing space hands control to argument typing and closes the menu.
        applyInputAction({ type: 'complete', replacement: `${target.name} ` })
        return
      }
      applyInputAction({
        type: 'complete',
        replacement: target.name,
        candidates: model.entries.map((item) => item.name),
        index: targetIndex,
      })
    },
    [applyInputAction, completionConfig],
  )

  const submitSlashMenu = useCallback(
    (model: SlashMenuModel, selectedIndex: number) => {
      const entry = model.entries[selectedIndex]
      const busyNow = activeRef.current !== undefined || pendingRef.current !== undefined
      const exact = entry !== undefined && inputStateRef.current.value.toLowerCase() === entry.name.toLowerCase()
      // While a turn runs only an exact, immediately-safe slash command may
      // execute; partial prefixes stay editable for the queued message.
      if (busyNow && (entry === undefined || !exact || !BUSY_IMMEDIATE_COMMANDS.has(entry.name))) return
      if (entry === undefined) {
        // No candidate: fall through to the normal submit path (unknown command).
        applyInputAction({ type: 'enter' })
        return
      }
      if (entry.metadata.args.length === 0 || exact) {
        applyInputAction({ type: 'submit-value', value: entry.name })
        return
      }
      // Argument-taking command typed only as a prefix: complete and wait for args.
      applyInputAction({ type: 'complete', replacement: `${entry.name} ` })
    },
    [applyInputAction],
  )

  const moveSlashMenuSelection = useCallback(
    (delta: -1 | 1) => {
      const model = menuModelFromRef()
      if (!model.visible || model.entries.length === 0) return
      const current = resolveSlashMenuSelection(model, slashMenuSelectionRef.current)
      const next = Math.max(0, Math.min(model.entries.length - 1, current + delta))
      setSlashMenuSelectionState({ key: model.key, index: next })
    },
    [menuModelFromRef, setSlashMenuSelectionState],
  )

  const cancelActiveTurn = useCallback(
    (source: 'ctrl-c' | 'escape'): boolean => {
      const active = activeRef.current
      const pending = pendingRef.current
      if (active === undefined && pending === undefined) return false
      const handleReason = source === 'escape' ? '用户中断（Esc）' : '用户 Ctrl-C'
      const note = source === 'escape' ? '用户中断（Esc）' : '用户中断（Ctrl-C）'
      active?.handle.cancel(handleReason)
      broker.cancelPending()
      pending?.settle({ granted: false, note })
      setActivity('正在取消…')
      return true
    },
    [broker],
  )

  const handleEscape = useCallback(() => {
    if (cancelActiveTurn('escape')) {
      escArmRef.current = undefined
      ctrlCArmRef.current = undefined
      clearNotice()
      return
    }
    const current = inputStateRef.current
    if (current.value.length === 0) return
    // Esc closes the slash menu first and keeps the draft; the next Esc follows
    // the M2 double-press clear rule.
    if (menuModelFromRef().visible) {
      escArmRef.current = undefined
      setSlashMenuDismissedState(true)
      setSlashMenuSelectionState(undefined)
      if (current.completion !== undefined) {
        commitInputState(reduceInput(current, { type: 'escape' }).state)
      }
      return
    }
    const step = advanceDoublePress(escArmRef.current, Date.now())
    if (step.fire) {
      escArmRef.current = undefined
      clearNotice()
      commitInputState(reduceInput(current, { type: 'clear' }).state)
      return
    }
    escArmRef.current = step.armedAt
    if (current.completion !== undefined) {
      commitInputState(reduceInput(current, { type: 'escape' }).state)
    }
    showNotice(ESC_CLEAR_HINT, 'warn')
  }, [
    cancelActiveTurn,
    clearNotice,
    commitInputState,
    menuModelFromRef,
    setSlashMenuDismissedState,
    setSlashMenuSelectionState,
    showNotice,
  ])

  const handleCtrlC = useCallback(() => {
    if (cancelActiveTurn('ctrl-c')) {
      escArmRef.current = undefined
      ctrlCArmRef.current = undefined
      clearNotice()
      return
    }
    const step = advanceDoublePress(ctrlCArmRef.current, Date.now())
    if (step.fire) {
      ctrlCArmRef.current = undefined
      escArmRef.current = undefined
      clearNotice()
      void gracefulShutdown()
      return
    }
    ctrlCArmRef.current = step.armedAt
    escArmRef.current = undefined
    showNotice(CTRL_C_EXIT_HINT, 'warn')
  }, [cancelActiveTurn, clearNotice, gracefulShutdown, showNotice])

  const handleCtrlD = useCallback(() => {
    if (activeRef.current !== undefined || pendingRef.current !== undefined) return
    ctrlCArmRef.current = undefined
    escArmRef.current = undefined
    clearNotice()
    void gracefulShutdown()
  }, [clearNotice, gracefulShutdown])

  const cycleAgent = useCallback(() => {
    if (roleIds.length === 0) return
    const current = activeAgentRef.current
    const index = roleIds.indexOf(current)
    const next = roleIds[(index + 1) % roleIds.length] as string
    escArmRef.current = undefined
    ctrlCArmRef.current = undefined
    clearNotice()
    commitInputState(reduceInput(inputStateRef.current, { type: 'clear' }).state)
    setHistorySearch(undefined)
    commitAgentSwitch(next, `ctrl+t → ${next}`, `已切换到 ${next}`)
  }, [clearNotice, commitAgentSwitch, commitInputState, roleIds])

  const cyclePermission = useCallback(() => {
    const next = nextPermissionMode(sessionRef.current.permissionMode)
    const choice = permissionModeChoice(next)
    escArmRef.current = undefined
    ctrlCArmRef.current = undefined
    clearNotice()
    const at = new Date().toISOString()
    const nextSession = mutateSession((session) =>
      withEvent(
        { ...session, permissionMode: next },
        { type: 'command', message: `shift+tab → permission:${next}` },
        at,
      ),
    )
    setSessionPermissionMode(nextSession.permissionMode)
    if (typeof conductor.setPermissionMode === 'function') {
      void conductor.setPermissionMode(nextSession.id, next).catch((error) => {
        const info = errorInfo(error)
        appendSystem(`审批模式切换失败：${info.message} [${info.code}]`, 'error')
      })
    }
    appendSystem(
      `审批模式：${choice.label}（${choice.id}）${choice.hint.length > 0 ? ` · ${choice.hint}` : ''}`,
      'info',
    )
  }, [appendSystem, clearNotice, conductor, mutateSession])

  const handleCopyLast = useCallback(() => {
    const copied = copyAssistantReply(sessionRef.current, 1, props.clipboard ?? copyToClipboard)
    if (copied.ok) {
      // Ctrl+Y confirmation is transient: a footer toast, never transcript history.
      showNotice(`已复制到剪贴板（${copied.chars} 字）`, 'success', COPY_TOAST_MS)
    } else {
      showNotice(copied.message, 'error', COPY_ERROR_TOAST_MS)
    }
  }, [props.clipboard, showNotice])

  const startHistorySearch = useCallback(() => {
    escArmRef.current = undefined
    ctrlCArmRef.current = undefined
    clearNotice()
    setHistorySearch(createHistorySearch(inputStateRef.current.history))
  }, [clearNotice])

  const acceptHistorySearch = useCallback(
    (search: HistorySearchState) => {
      const match = currentHistorySearchMatch(search, inputStateRef.current.history)
      setHistorySearch(undefined)
      if (match === undefined) return
      const current = inputStateRef.current
      commitInputState({
        value: match,
        cursor: match.length,
        history: current.history,
        historyIndex: null,
        draft: '',
      })
    },
    [commitInputState],
  )

  const openShortcutsIfAllowed = useCallback(() => {
    if (pendingRef.current !== undefined || activeRef.current !== undefined) return
    if (historySearch !== undefined) return
    if (inputStateRef.current.value.length > 0) return
    escArmRef.current = undefined
    ctrlCArmRef.current = undefined
    clearNotice()
    setShortcutsOpen(true)
  }, [clearNotice, historySearch])

  useInput((inputChar, key) => {
    const action = matchKey(inputChar, key)
    const actionId = action?.id

    // Approval prompt owns input while pending; only cancel keys are global.
    if (pendingRef.current !== undefined) {
      if (actionId === 'app:interruptOrExit') handleCtrlC()
      else if (actionId === 'chat:interruptOrEscape') handleEscape()
      return
    }

    // Session and rewind pickers are modal over the composer.
    if (sessionPicker !== undefined) {
      if (actionId === 'chat:interruptOrEscape') {
        setSessionPicker(undefined)
        return
      }
      if (key.upArrow === true) {
        setSessionPicker((previous) =>
          previous === undefined ? previous : { ...previous, index: Math.max(0, previous.index - 1) },
        )
        return
      }
      if (key.downArrow === true) {
        setSessionPicker((previous) => {
          if (previous === undefined) return previous
          const total = previous.kind === 'resume' ? previous.sessions.length : previous.turns.length
          return { ...previous, index: Math.min(total - 1, previous.index + 1) }
        })
        return
      }
      if (key.return === true || inputChar === '\r' || inputChar === '\n') {
        const selected = sessionPicker
        setSessionPicker(undefined)
        if (selected.kind === 'resume') {
          const session = selected.sessions[selected.index]
          if (session !== undefined) void handleSubmit(`/resume ${session.id}`)
        } else {
          void handleSubmit(`/rewind ${selected.index + 1}`)
        }
        return
      }
      return
    }

    // Effort picker overlay is modal over the composer.
    if (effortPicker !== undefined) {
      if (actionId === 'chat:interruptOrEscape') {
        setEffortPicker(undefined)
        return
      }
      if (key.upArrow === true) {
        setEffortPicker((previous) =>
          previous === undefined ? previous : { ...previous, index: Math.max(0, previous.index - 1) },
        )
        return
      }
      if (key.downArrow === true) {
        setEffortPicker((previous) =>
          previous === undefined
            ? previous
            : { ...previous, index: Math.min(EFFORT_CHOICES.length - 1, previous.index + 1) },
        )
        return
      }
      if ((key.return === true || inputChar === '\r' || inputChar === '\n') && key.shift !== true) {
        const choice = EFFORT_CHOICES[effortPicker.index]
        if (choice !== undefined) applyEffortChoice(choice)
        return
      }
      return
    }

    // Model picker overlay is modal over the composer.
    if (modelPicker !== undefined) {
      if (actionId === 'chat:interruptOrEscape') {
        modelPickerRequestRef.current += 1
        setModelPicker(undefined)
        return
      }
      if (modelPicker.loading) return
      if (key.upArrow === true) {
        setModelPicker({ ...modelPicker, index: Math.max(0, modelPicker.index - 1) })
        return
      }
      if (key.downArrow === true) {
        setModelPicker({
          ...modelPicker,
          index: Math.max(0, Math.min(modelPicker.choices.length - 1, modelPicker.index + 1)),
        })
        return
      }
      if ((key.return === true || inputChar === '\r' || inputChar === '\n') && key.shift !== true) {
        const choice = modelPicker.choices[modelPicker.index]
        if (choice !== undefined) applyModelChoice(choice, modelPicker.defaultModel)
        return
      }
      return
    }

    if (actionId === 'app:toggleExpanded') {
      toggleExpanded()
      return
    }
    if (actionId === 'app:clearScreen') {
      performClearScreen()
      return
    }
    if (actionId === 'app:interruptOrExit') {
      handleCtrlC()
      return
    }
    if (actionId === 'app:exit') {
      handleCtrlD()
      return
    }
    if (actionId === 'chat:copyLast') {
      handleCopyLast()
      return
    }

    // Shortcuts overlay is modal over the composer.
    if (shortcutsOpen) {
      if (
        actionId === 'app:shortcuts' ||
        actionId === 'chat:interruptOrEscape' ||
        key.return === true ||
        inputChar === '\r' ||
        inputChar === '\n'
      ) {
        setShortcutsOpen(false)
      }
      return
    }

    // Ctrl+R history search is modal over the prompt.
    if (historySearch !== undefined) {
      const history = inputStateRef.current.history
      if (actionId === 'history:search') {
        setHistorySearch(cycleHistorySearchOlder(historySearch, history))
        return
      }
      if (actionId === 'chat:interruptOrEscape') {
        setHistorySearch(undefined)
        return
      }
      if (key.return === true || inputChar === '\r' || inputChar === '\n') {
        acceptHistorySearch(historySearch)
        return
      }
      if (key.backspace === true || key.delete === true) {
        setHistorySearch(backspaceHistorySearchQuery(historySearch, history))
        return
      }
      if (
        inputChar.length > 0 &&
        key.ctrl !== true &&
        key.meta !== true &&
        key.tab !== true &&
        key.escape !== true
      ) {
        setHistorySearch(updateHistorySearchQuery(historySearch, history, inputChar))
        return
      }
      return
    }

    // Slash menu owns navigation/accept keys while it is open; PromptInput
    // keeps editing text and App's switch still handles Ctrl+T / Shift+Tab / Esc.
    const menu = menuModelFromRef()
    if (menu.visible) {
      const selected = resolveSlashMenuSelection(menu, slashMenuSelectionRef.current)
      if (key.upArrow === true) {
        moveSlashMenuSelection(-1)
        return
      }
      if (key.downArrow === true) {
        moveSlashMenuSelection(1)
        return
      }
      if (key.tab === true && key.shift !== true) {
        completeSlashMenu(menu, selected)
        return
      }
      const plainEnter =
        (key.return === true || inputChar === '\r' || inputChar === '\n') &&
        key.shift !== true &&
        key.meta !== true
      if (plainEnter) {
        submitSlashMenu(menu, selected)
        return
      }
    }

    switch (actionId) {
      case 'chat:cycleAgent':
        cycleAgent()
        return
      case 'chat:cyclePermission':
        cyclePermission()
        return
      case 'history:search':
        startHistorySearch()
        return
      case 'chat:interruptOrEscape':
        handleEscape()
        return
      case 'app:shortcuts':
        openShortcutsIfAllowed()
        return
      default:
        return
    }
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
  const agentLabel = activeAgent
  const canOpenShortcuts =
    !busy &&
    pendingApproval === undefined &&
    modelPicker === undefined &&
    sessionPicker === undefined &&
    historySearch === undefined &&
    inputState.value.length === 0
  const shortcutLines = shortcutsOpen ? buildShortcutLines(columns) : undefined
  const modelPickerLines = modelPicker !== undefined ? buildModelPickerLines(modelPicker) : undefined
  const searchLines =
    historySearch !== undefined ? buildHistorySearchLines(historySearch, inputState.history, columns) : undefined
  const slashMenuModel = buildSlashMenu(inputState, completionConfig, { dismissed: slashMenuDismissed })
  const slashMenuVisible =
    pendingApproval === undefined &&
    modelPicker === undefined &&
    sessionPicker === undefined &&
    !shortcutsOpen &&
    historySearch === undefined &&
    slashMenuModel.visible
  const slashMenuSelected = resolveSlashMenuSelection(slashMenuModel, slashMenuSelection)
  const slashMenuLines = slashMenuVisible
    ? buildSlashMenuLines(slashMenuModel, slashMenuSelected, columns)
    : []
  const inputWrapWidth = Math.max(1, columns - displayWidth(DEFAULT_PROMPT))
  const normalInputRows = layoutInput(inputState.value, inputState.cursor, inputWrapWidth, {
    maxRows: inputMaxRows,
  }).rows.length
  const inputRows =
    sessionPicker !== undefined
      ? SESSION_PICKER_ROWS
      : modelPickerLines !== undefined
        ? modelPickerLines.length
        : shortcutLines !== undefined
          ? shortcutLines.length
          : searchLines !== undefined
            ? searchLines.length
            : normalInputRows
  const menuRows = slashMenuVisible ? slashMenuLines.length : 0
  const hasCompletion =
    pendingApproval === undefined &&
    modelPicker === undefined &&
    sessionPicker === undefined &&
    !shortcutsOpen &&
    historySearch === undefined &&
    !slashMenuVisible &&
    inputState.completion !== undefined
  const chromeInput: ChromeRowsInput = {
    busy,
    inputRows,
    menuRows,
    hasCompletion,
    hasApproval: pendingApproval !== undefined,
  }
  const chromeRows = computeChromeRows(chromeInput)
  // Bottom-anchor the composer: the dynamic frame takes whatever viewport rows
  // the committed <Static> transcript leaves behind, and a flexGrow spacer sits
  // between the active transcript and the composer. When history outgrows the
  // viewport the frame keeps a small active slot so the composer stays pinned.
  const completedRows = completedTranscriptRows(items, busy, activeRunId, columns, expanded)
  const frameRows = computeFrameHeight({ windowRows, completedRows, chromeRows, busy })
  const activeRows = computeActiveRowsBudget({ ...chromeInput, columns, windowRows: frameRows })
  const runningParts = busy
    ? deriveRunningStatus(activity, activeRef.current?.agent ?? activeAgentRef.current)
    : undefined
  const approvedView = pendingApproval
  const footerContext: FooterContextKind =
    pendingApproval !== undefined
      ? 'approval'
      : historySearch !== undefined
        ? 'history-search'
        : busy
          ? 'busy'
          : slashMenuVisible
            ? 'slash-menu'
            : 'idle'
  const currentModel = sessionModel ?? defaultModelLabel
  const permissionLabel = permissionModeChoice(sessionPermissionMode).label
  const modelDisplay = sessionEffort !== undefined ? `${currentModel} · effort ${sessionEffort}` : currentModel
  const footer = {
    state: mascotState,
    mode,
    agent: agentLabel,
    model: modelDisplay,
    ...(sessionPermissionMode !== undefined ? { permissionMode: permissionLabel } : {}),
    workspace: sessionWorkspace,
    ...(props.home !== undefined ? { home: props.home } : {}),
    columns,
    context: footerContext,
    ...(notice !== undefined ? { notice } : {}),
  }

  return (
    <Box flexDirection="column" height={frameRows}>
      <EventList
        key={viewEpoch}
        items={items}
        busy={busy}
        activeRunId={activeRunId}
        width={columns}
        rows={activeRows}
        expanded={expanded}
        {...(props.onRenderItem !== undefined ? { onRenderItem: props.onRenderItem } : {})}
      />
      <Box flexGrow={1} />
      <Composer
        width={columns}
        footer={footer}
        {...(runningParts !== undefined && turnStartedAt !== undefined
          ? {
              status: (
                <RunningStatus
                  phase={runningParts.phase}
                  role={runningParts.role}
                  startedAt={turnStartedAt}
                  queued={queuedCount}
                />
              ),
            }
          : {})}
        {...(approvedView !== undefined
          ? {
              approval: (
                <ApprovalPrompt
                  view={approvedView.view}
                  onDecision={approvedView.settle}
                  width={columns}
                />
              ),
            }
          : {})}
      >
        {approvedView === undefined ? (
          modelPicker !== undefined ? (
            <ModelPicker state={modelPicker} />
          ) : sessionPicker !== undefined ? (
            <SessionPicker state={sessionPicker} store={props.sessionStore} columns={columns} />
          ) : effortPicker !== undefined ? (
            <EffortPicker state={effortPicker} />
          ) : shortcutsOpen && shortcutLines !== undefined ? (
            <ShortcutsOverlay width={columns} lines={shortcutLines} />
          ) : historySearch !== undefined ? (
            <HistorySearchView state={historySearch} history={inputState.history} width={columns} />
          ) : (
            <>
              {slashMenuVisible && slashMenuLines.length > 0 ? <SlashMenu lines={slashMenuLines} /> : null}
              <PromptInput
                state={inputState}
                onAction={applyInputAction}
                width={columns}
                completion={completionConfig}
                active
                busy={busy}
                maxRows={inputMaxRows}
                prompt={DEFAULT_PROMPT}
                shortcutsEnabled={canOpenShortcuts}
                onShortcuts={openShortcutsIfAllowed}
                slashMenuOpen={slashMenuVisible}
                escapeToApp
              />
            </>
          )
        ) : null}
      </Composer>
    </Box>
  )
}
