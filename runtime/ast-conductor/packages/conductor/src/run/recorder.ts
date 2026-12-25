import type { RunStore, RunStoreEventInput } from './store.js'
import type { RunState } from './state.js'
import {
  toStoredEventData,
  type ChatTurnEvent,
  type ConductorEventBase,
  type ConductorEventBus,
} from '../api/events.js'

export interface RunRecorderOptions {
  /**
   * Observer invoked after an event is persisted and published (e.g. to forward
   * child-run task status into the parent chat turn). Failures are isolated.
   */
  readonly onEvent?: ((event: ChatTurnEvent) => void) | undefined
}

/**
 * Appends events to the RunStore first (seq/at/state authority), then publishes
 * them on the in-process bus. Shared by ast run, delegation child runs and chat
 * turns so ordering/state rules stay in one place.
 */
export class RunRecorder {
  private state: RunState = 'created'
  private readonly onEvent: ((event: ChatTurnEvent) => void) | undefined

  constructor(
    private readonly runId: string,
    private readonly store: RunStore,
    private readonly bus: ConductorEventBus,
    options: RunRecorderOptions = {},
  ) {
    this.onEvent = options.onEvent
  }

  get currentState(): RunState {
    return this.state
  }

  emit(make: (base: ConductorEventBase) => ChatTurnEvent, targetState?: RunState): ChatTurnEvent {
    const nextState = targetState ?? this.state
    const provisional = make({
      runId: this.runId,
      seq: 0,
      at: new Date(0).toISOString(),
      state: nextState,
    })
    const input: RunStoreEventInput = {
      type: provisional.type,
      state: nextState,
      ...(provisional.message !== undefined ? { message: provisional.message } : {}),
      data: toStoredEventData(provisional),
    }
    const stored = this.store.appendEvent(this.runId, input)
    this.state = stored.state
    const event = {
      ...provisional,
      seq: stored.seq,
      at: stored.at,
      state: stored.state,
    } as ChatTurnEvent
    this.bus.publish(event)
    if (this.onEvent !== undefined) {
      try {
        this.onEvent(event)
      } catch {
        // An observer (parent forwarding) must never break the running child.
      }
    }
    return event
  }
}
