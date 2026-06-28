/**
 * engine/emit.ts — queue an ephemeral broadcast event from inside the engine.
 * Engine functions mutate state directly and push events here; GameRoom drains
 * `state.pendingEvents` and broadcasts them after each command.
 */
import type { EventPayloads, EventType } from '../shared/types';
import type { GameState } from '../state/schema';

export function emit<T extends EventType>(state: GameState, type: T, payload: EventPayloads[T]): void {
  state.pendingEvents.push({ type, payload });
}
