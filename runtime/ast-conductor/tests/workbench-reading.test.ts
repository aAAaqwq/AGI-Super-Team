import { describe, expect, it } from 'vitest'
import type { RunView } from '@ast/contracts/service'
import { reading, destination, reviewLabel } from '../apps/web/src/features/inbox/reading.js'

it('does not present an unavailable, pending or failed receipt as verified', () => {
  expect(reviewLabel('pending')).toBe('尚未复核')
  expect(reviewLabel(null)).toBe('尚未复核')
  expect(reviewLabel('failed')).toBe('回执失败')
  expect(reviewLabel('verified')).toBe('已复核')
})

function record(runId: string, chatId: string, status: RunView['status'] = 'succeeded'): RunView {
  return { runId, chatId, goal: `goal ${runId}`, startedAt: '2026-12-30T19:00:00Z', status,
    receiptStatus: 'pending', text: status === 'succeeded' ? `text ${runId}` : '', selection: null }
}
const first = record('a1', 'a')
const second = record('a2', 'a')
const failure = record('b', 'b', 'failed')
const rows = Object.freeze([failure, second, first])

describe('workbench reading order (service returns newest first)', () => {
  it('does not hide an earlier delivery behind a later failure or attribute it to the failure', () => {
    const view = reading(rows, 'today', null)
    expect(view.selected).toBe(failure)
    expect(view.paper).toBe(second)
    expect(view.otherPaper).toBe(true)
    expect(view.threads.map(x => x.latest.runId)).toEqual(['b', 'a2'])
    expect(view.papers).toEqual([second, first])
  })
  it('keeps conversational answers out of the deliverable list', () => {
    const chat = { ...second, intent: 'chat' as const }
    const data = reading([chat, first], 'today', null)
    expect(data.thread?.latest).toBe(chat)
    expect(data.papers).toEqual([first])
    expect(data.paper).toBe(first)
  })
  it('keeps the exact selected turn and shows one chronological thread without mixing conversations', () => {
    for (const tab of ['today', 'tasks', 'results']) {
      const view = reading(rows, tab, 'a1')
      expect(view.selected).toBe(first)
      expect(view.paper).toBe(first)
      expect(view.thread?.history).toEqual([first, second])
      expect(destination(tab, view.selected)).toEqual({ view: tab, run: 'a1' })
    }
    expect(rows).toEqual([failure, second, first])
  })
  it('distinguishes usable text from errors, cancellations and empty responses', () => {
    const errors = ['cancelled','failed','interrupted'].map((s, i) => ({ ...record(String(i), 'a', s as RunView['status']), text: 'partial' }))
    expect(reading([...errors, { ...first, text: ' ' }], 'results', null).papers).toEqual([])
    expect(reading([], 'tasks', null).selected).toBeUndefined()
    expect(destination('today', undefined)).toEqual({ view: 'today' })
    expect(reading([failure], 'today', null).paper).toBeUndefined()
  })
  it('does not silently fall back to another conversation in a scoped result', () => {
    expect(reading(rows, 'results', 'b').paper).toBeUndefined()
    expect(reading(rows, 'results', null).selected).toBe(second)
    expect(reading([failure, first], 'tasks', 'gone').missing).toBe(true)
    expect(reading(rows, 'today', 'gone').selected).toBeUndefined()
    const retry = record('a3', 'a', 'failed')
    expect(reading([retry, second, first], 'results', 'a3').paper).toBe(second)
  })
  it('gives an explicitly supplied open decision priority, never infers one from plain text', () => {
    const active = record('c', 'c', 'running')
    expect(reading([failure,active,first], 'today', null).selected).toBe(active)
    expect(reading([failure,active,first], 'today', null, 'a1').selected).toBe(first)
    expect(reading([failure,active,first], 'today', 'b', 'a1').selected).toBe(failure)
  })
})
