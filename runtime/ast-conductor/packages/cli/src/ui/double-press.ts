/** Shared two-press confirmation window (Esc clear input, Ctrl-C exit). */

export const DOUBLE_PRESS_WINDOW_MS = 2000

export interface DoublePressStep {
  readonly fire: boolean
  readonly armedAt: number | undefined
}

/**
 * Pure two-press state transition: the first press arms and shows a hint;
 * a second press within `windowMs` fires and disarms; an expired arm behaves
 * like a fresh first press.
 */
export function advanceDoublePress(
  armedAt: number | undefined,
  now: number,
  windowMs: number = DOUBLE_PRESS_WINDOW_MS,
): DoublePressStep {
  if (armedAt !== undefined && now >= armedAt && now - armedAt <= windowMs) {
    return { fire: true, armedAt: undefined }
  }
  return { fire: false, armedAt: now }
}
