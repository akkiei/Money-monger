/**
 * engine/result.ts
 * Uniform result type for guarded engine actions. Actions never throw on a
 * rule violation — they return a typed failure the command layer maps to an
 * ERROR event.
 */
import type { ErrorCode } from '../shared/types';

export type ActionResult = { ok: true } | { ok: false; error: ErrorCode };

export const OK: ActionResult = { ok: true };

export function fail(error: ErrorCode): ActionResult {
  return { ok: false, error };
}
