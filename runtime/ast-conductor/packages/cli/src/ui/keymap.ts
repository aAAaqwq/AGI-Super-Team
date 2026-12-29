import { displayWidth, segmentGraphemes } from '../render/width.js'

/**
 * Single source of truth for keyboard shortcuts. App dispatch, the `?`
 * overlay, `/shortcuts` and tests all read ACTIONS; never hardcode key names.
 */

export type KeymapGroup = '对话' | '界面' | '输入'

export type KeymapActionId =
  | 'chat:cycleAgent'
  | 'chat:cyclePermission'
  | 'chat:copyLast'
  | 'chat:interruptOrEscape'
  | 'chat:newline'
  | 'app:toggleExpanded'
  | 'app:clearScreen'
  | 'app:interruptOrExit'
  | 'app:exit'
  | 'app:shortcuts'
  | 'history:search'
  | 'completion'

export interface KeymapAction {
  readonly id: KeymapActionId
  /** Chord strings as displayed to the user (primary chord first). */
  readonly keys: readonly string[]
  /** Short label used on narrow terminals. */
  readonly label: string
  /** Full description used on wide terminals, in `?`, and in `/shortcuts`. */
  readonly description: string
  readonly group: KeymapGroup
}

export const ACTIONS = [
  {
    id: 'chat:cyclePermission',
    keys: ['shift+tab'],
    label: '审批模式',
    description: '切换审批模式（工作区可写 → 只读 → 完全访问）',
    group: '对话',
  },
  {
    id: 'chat:cycleAgent',
    keys: ['ctrl+t'],
    label: '切换角色',
    description: '切换角色（ceo → cco → … → pe → ceo）',
    group: '对话',
  },
  {
    id: 'chat:copyLast',
    keys: ['ctrl+y'],
    label: '复制回答',
    description: '复制最近一条回答',
    group: '对话',
  },
  {
    id: 'chat:interruptOrEscape',
    keys: ['esc'],
    label: '取消/清空',
    description: '取消当前回合 / 双击清空输入',
    group: '对话',
  },
  {
    id: 'app:toggleExpanded',
    keys: ['ctrl+o'],
    label: '展开/收起',
    description: '展开/收起工具与回执细节',
    group: '界面',
  },
  {
    id: 'app:clearScreen',
    keys: ['ctrl+l'],
    label: '清屏',
    description: '清屏',
    group: '界面',
  },
  {
    id: 'app:interruptOrExit',
    keys: ['ctrl+c'],
    label: '取消/退出',
    description: '取消当前回合；空闲时再按一次退出',
    group: '界面',
  },
  {
    id: 'app:exit',
    keys: ['ctrl+d'],
    label: '退出',
    description: '退出',
    group: '界面',
  },
  {
    id: 'app:shortcuts',
    keys: ['?'],
    label: '快捷键',
    description: '打开/关闭快捷键',
    group: '界面',
  },
  {
    id: 'history:search',
    keys: ['ctrl+r'],
    label: '搜索历史',
    description: '搜索输入历史',
    group: '输入',
  },
  {
    id: 'chat:newline',
    keys: ['alt+enter'],
    label: '换行',
    description: '换行（行尾 \\ 亦可）',
    group: '输入',
  },
  {
    id: 'completion',
    keys: ['tab'],
    label: '补全',
    description: '补全命令/角色',
    group: '输入',
  },
] as const satisfies readonly KeymapAction[]

export type ActionId = (typeof ACTIONS)[number]['id']

export const KEYMAP_TITLE = '快捷键'
/** Short close label; the rendered hint row aligns `esc` under the key column. */
export const KEYMAP_CLOSE_HINT = 'esc 关闭'
export const KEYMAP_GROUP_MIN_COLUMNS = 60

const KEY_INDENT = '  '
const KEY_GAP = '  '
const KEY_COLUMN_WIDTH = Math.max(
  ...ACTIONS.flatMap((action) => action.keys.map((key) => displayWidth(key))),
)

const ACTION_BY_ID = new Map<string, KeymapAction>(ACTIONS.map((action) => [action.id, action]))

export function findAction(id: string): KeymapAction | undefined {
  return ACTION_BY_ID.get(id)
}

export function getAction(id: ActionId): KeymapAction {
  const action = ACTION_BY_ID.get(id)
  if (action === undefined) throw new Error(`unknown keymap action: ${id}`)
  return action
}

export function actionsInGroup(group: KeymapGroup): readonly KeymapAction[] {
  return ACTIONS.filter((action) => action.group === group)
}

/** Groups in the order they are rendered; each carries its actions in ACTIONS order. */
export function groupedActions(): ReadonlyArray<{ readonly group: KeymapGroup; readonly actions: readonly KeymapAction[] }> {
  const groups: KeymapGroup[] = []
  for (const action of ACTIONS) {
    if (!groups.includes(action.group)) groups.push(action.group)
  }
  return groups.map((group) => ({ group, actions: actionsInGroup(group) }))
}

export interface KeyEventLike {
  readonly ctrl?: boolean | undefined
  readonly shift?: boolean | undefined
  readonly meta?: boolean | undefined
  readonly tab?: boolean | undefined
  readonly return?: boolean | undefined
  readonly escape?: boolean | undefined
}

/**
 * Maps an Ink key event to a keymap action. Text editing keys (arrows,
 * backspace, plain Enter, plain Tab, shifted/alt Enter, printable characters
 * other than `?`) are left to the input model and return undefined.
 */
export function matchKey(input: string, key: KeyEventLike): KeymapAction | undefined {
  if (key.escape === true) return getAction('chat:interruptOrEscape')
  if (key.tab === true) return key.shift === true ? getAction('chat:cyclePermission') : getAction('completion')
  if (key.return === true && (key.meta === true || key.shift === true)) return getAction('chat:newline')
  if (key.ctrl === true) {
    switch (input.toLowerCase()) {
      case 'o':
        return getAction('app:toggleExpanded')
      case 'r':
        return getAction('history:search')
      case 'y':
        return getAction('chat:copyLast')
      case 't':
        return getAction('chat:cycleAgent')
      case 'l':
        return getAction('app:clearScreen')
      case 'c':
        return getAction('app:interruptOrExit')
      case 'd':
        return getAction('app:exit')
      default:
        return undefined
    }
  }
  if (input === '?' && key.meta !== true) return getAction('app:shortcuts')
  return undefined
}

function truncateRight(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (displayWidth(text) <= maxWidth) return text
  if (maxWidth === 1) return '…'
  const budget = maxWidth - 1
  let kept = ''
  let width = 0
  for (const segment of segmentGraphemes(text)) {
    if (width + segment.width > budget) break
    kept += segment.text
    width += segment.width
  }
  return `${kept}…`
}

function padRightWidth(text: string, width: number): string {
  const gap = width - displayWidth(text)
  return gap > 0 ? `${text}${' '.repeat(gap)}` : text
}

export type ShortcutLineKind = 'title' | 'spacer' | 'group' | 'action' | 'hint'

export interface ShortcutLine {
  readonly kind: ShortcutLineKind
  readonly text: string
  readonly actionId?: KeymapActionId | undefined
  readonly group?: KeymapGroup | undefined
  /** Action rows only: leading indent, padded key cell, and description. */
  readonly lead?: string | undefined
  readonly keyText?: string | undefined
  readonly restText?: string | undefined
}

function normalizeColumns(columns: number): number {
  if (!Number.isFinite(columns) || columns <= 0) return 100
  return Math.max(1, Math.floor(columns))
}

/**
 * Builds the shortcut table shared by the `?` overlay and `/shortcuts`.
 * Wide terminals group rows by section with full descriptions; narrow
 * terminals drop headings and use short labels so 46 columns never overflow.
 */
export function buildShortcutLines(columns = 100): ShortcutLine[] {
  const width = normalizeColumns(columns)
  const grouped = width >= KEYMAP_GROUP_MIN_COLUMNS
  const lines: ShortcutLine[] = [{ kind: 'title', text: truncateRight(KEYMAP_TITLE, width) }]
  let currentGroup: KeymapGroup | undefined
  for (const action of ACTIONS) {
    if (grouped && action.group !== currentGroup) {
      // Blank spacer rows separate groups so section labels read as headings.
      if (currentGroup !== undefined) lines.push({ kind: 'spacer', text: '' })
      currentGroup = action.group
      lines.push({
        kind: 'group',
        text: truncateRight(action.group, width),
        group: action.group,
      })
    }
    const keyText = action.keys.join(' / ')
    const description = grouped ? action.description : action.label
    const prefixWidth = displayWidth(KEY_INDENT) + KEY_COLUMN_WIDTH + displayWidth(KEY_GAP)
    if (width <= prefixWidth) {
      const compact = `${KEY_INDENT}${keyText} ${description}`
      lines.push({
        kind: 'action',
        text: truncateRight(compact, width),
        actionId: action.id,
      })
      continue
    }
    const keyCell = `${padRightWidth(truncateRight(keyText, KEY_COLUMN_WIDTH), KEY_COLUMN_WIDTH)}${KEY_GAP}`
    const rest = truncateRight(description, width - prefixWidth)
    lines.push({
      kind: 'action',
      text: `${KEY_INDENT}${keyCell}${rest}`,
      actionId: action.id,
      lead: KEY_INDENT,
      keyText: keyCell,
      restText: rest,
    })
  }
  // Start `esc 关闭` in the key-name column instead of floating at col 0.
  const closeLine = `${KEY_INDENT}${KEYMAP_CLOSE_HINT}`
  if (displayWidth(closeLine) <= width) {
    lines.push({
      kind: 'hint',
      text: closeLine,
      lead: KEY_INDENT,
      keyText: 'esc',
      restText: ' 关闭',
    })
  } else {
    lines.push({ kind: 'hint', text: truncateRight(KEYMAP_CLOSE_HINT, width) })
  }
  return lines
}

export function formatShortcutLines(columns = 100): string[] {
  return buildShortcutLines(columns).map((line) => line.text)
}

export function shortcutsText(columns = 100): string {
  return formatShortcutLines(columns).join('\n')
}
