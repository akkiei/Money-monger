/**
 * engine/audit.ts
 * The audit mechanic (jail replacement, TECH_SPEC §7.8). A player is sent to
 * the audit tile and is "under audit" for up to `auditRules.turns`. Each of
 * their turns they may pay, use a clearance card, wait, or roll for doubles.
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { AuditChoice, GameState, PlayerId } from '../shared/types';
import { auditTileIndex } from './board';
import { bankCharge } from './banker';
import { fail, OK, type ActionResult } from './result';

export function isUnderAudit(state: GameState, playerId: PlayerId): boolean {
  return Boolean(state.players[playerId]?.audit);
}

// Send a player to the audit tile and start the audit clock (no rent change;
// they still collect rent while audited — that's handled elsewhere).
export function applyAudit(
  state: GameState,
  playerId: PlayerId,
  config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players[playerId];
  if (!p) return;
  p.position = auditTileIndex(config);
  p.audit = { turnsLeft: config.auditRules.turns, doubleAttempts: 0 };
}

export function clearAudit(state: GameState, playerId: PlayerId): void {
  const p = state.players[playerId];
  if (p && p.audit) delete p.audit;
}

// RESOLVE_AUDIT: pay (settle), card (use clearance), or wait (sit out a turn).
export function resolveAudit(
  state: GameState,
  playerId: PlayerId,
  choice: AuditChoice,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const p = state.players[playerId];
  if (!p || !p.audit) return fail('ILLEGAL_ACTION');

  switch (choice) {
    case 'pay': {
      const res = bankCharge(state, playerId, config.auditRules.settleCost);
      if (!res.ok) return fail('INSUFFICIENT_FUNDS'); // paying is optional
      clearAudit(state, playerId);
      return OK;
    }
    case 'card': {
      if (p.clearanceCards <= 0) return fail('ILLEGAL_ACTION');
      p.clearanceCards -= 1;
      clearAudit(state, playerId);
      return OK;
    }
    case 'wait': {
      p.audit.turnsLeft -= 1;
      if (p.audit.turnsLeft <= 0) clearAudit(state, playerId); // auto-release
      return OK;
    }
    default:
      return fail('BAD_REQUEST');
  }
}

export interface AuditRollOutcome {
  released: boolean; // cleared via doubles → caller should move the player that roll
  autoReleased: boolean; // ran out of attempts/turns → freed without moving
}

// Called by the turn loop when an audited player rolls. Doubles → freed and the
// player moves that roll; otherwise the attempt is wasted (and may auto-release).
export function registerAuditRoll(
  state: GameState,
  playerId: PlayerId,
  isDoubles: boolean,
  config: BoardConfig = BOARD_CONFIG,
): AuditRollOutcome {
  const p = state.players[playerId];
  if (!p || !p.audit) return { released: false, autoReleased: false };

  if (isDoubles) {
    clearAudit(state, playerId);
    return { released: true, autoReleased: false };
  }

  p.audit.doubleAttempts += 1;
  p.audit.turnsLeft -= 1;
  if (
    p.audit.doubleAttempts >= config.auditRules.maxDoubleAttempts ||
    p.audit.turnsLeft <= 0
  ) {
    clearAudit(state, playerId);
    return { released: false, autoReleased: true };
  }
  return { released: false, autoReleased: false };
}
