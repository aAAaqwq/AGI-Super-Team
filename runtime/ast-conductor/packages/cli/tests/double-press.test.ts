import { describe, expect, it } from 'vitest'
import { DOUBLE_PRESS_WINDOW_MS, advanceDoublePress } from '../src/ui/double-press.js'

describe('double-press confirmation', () => {
  it('arms on the first press and fires only within the 2s window', () => {
    expect(DOUBLE_PRESS_WINDOW_MS).toBe(2000)
    const first = advanceDoublePress(undefined, 10_000)
    expect(first).toEqual({ fire: false, armedAt: 10_000 })

    const second = advanceDoublePress(first.armedAt, 10_000 + DOUBLE_PRESS_WINDOW_MS)
    expect(second).toEqual({ fire: true, armedAt: undefined })

    const expired = advanceDoublePress(first.armedAt, 10_000 + DOUBLE_PRESS_WINDOW_MS + 1)
    expect(expired).toEqual({ fire: false, armedAt: 10_000 + DOUBLE_PRESS_WINDOW_MS + 1 })
  })

  it('resets after firing so a third press arms again', () => {
    const first = advanceDoublePress(undefined, 100)
    const fired = advanceDoublePress(first.armedAt, 200)
    expect(fired.fire).toBe(true)
    const third = advanceDoublePress(fired.armedAt, 300)
    expect(third).toEqual({ fire: false, armedAt: 300 })
  })
})
