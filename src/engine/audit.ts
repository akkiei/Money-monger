/**
 * engine/audit.ts
 * The audit mechanic / jail replacement (TECH_SPEC §7.8).
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { AuditChoice, PlayerId } from '../shared/types';
import { AuditState, type GameState } from '../state/schema';
import { auditTileIndex } from './board';
import { bankCharge } from './banker';
import { emit } from './emit';
import { fail, OK, type ActionResult } from './result';

export function isUnderAudit(state: GameState, playerId: PlayerId): boolean {
  return Boolean(state.players.get(playerId)?.audit);
}

export function applyAudit(
  state: GameState,
  playerId: PlayerId,
  config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players.get(playerId);
  if (!p) return;
  p.position = auditTileIndex(config);
  const a = new AuditState();
  a.turnsLeft = config.auditRules.turns;
  a.doubleAttempts = 0;
  p.audit = a;
  emit(state, 'AUDIT_APPLIED', { playerId, turns: a.turnsLeft });
}

export function clearAudit(state: GameState, playerId: PlayerId): void {
  const p = state.players.get(playerId);
  if (p && p.audit) p.audit = undefined;
}

export function resolveAudit(
  state: GameState,
  playerId: PlayerId,
  choice: AuditChoice,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const p = state.players.get(playerId);
  if (!p || !p.audit) return fail('ILLEGAL_ACTION');

  switch (choice) {
    case 'pay': {
      if (!bankCharge(state, playerId, config.auditRules.settleCost).ok) {
        return fail('INSUFFICIENT_FUNDS');
      }
      clearAudit(state, playerId);
      emit(state, 'AUDIT_RESOLVED', { playerId, method: 'pay' });
      return OK;
    }
    case 'card': {
      if (p.clearanceCards <= 0) return fail('ILLEGAL_ACTION');
      p.clearanceCards -= 1;
      clearAudit(state, playerId);
      emit(state, 'AUDIT_RESOLVED', { playerId, method: 'card' });
      return OK;
    }
    case 'wait': {
      p.audit.turnsLeft -= 1;
      // Waiting consumes the turn: clear the roll flags so the room can advance
      // play to the next player (the room ends the turn after a 'wait').
      state.rollAgain = false;
      state.awaitingRoll = false;
      if (p.audit.turnsLeft <= 0) {
        clearAudit(state, playerId);
        emit(state, 'AUDIT_RESOLVED', { playerId, method: 'wait' });
      }
      return OK;
    }
    default:
      return fail('BAD_REQUEST');
  }
}

export interface AuditRollOutcome {
  released: boolean;
  autoReleased: boolean;
}

export function registerAuditRoll(
  state: GameState,
  playerId: PlayerId,
  isDoubles: boolean,
  config: BoardConfig = BOARD_CONFIG,
): AuditRollOutcome {
  const p = state.players.get(playerId);
  if (!p || !p.audit) return { released: false, autoReleased: false };

  if (isDoubles) {
    clearAudit(state, playerId);
    emit(state, 'AUDIT_RESOLVED', { playerId, method: 'doubles' });
    return { released: true, autoReleased: false };
  }

  p.audit.doubleAttempts += 1;
  p.audit.turnsLeft -= 1;
  if (
    p.audit.doubleAttempts >= config.auditRules.maxDoubleAttempts ||
    p.audit.turnsLeft <= 0
  ) {
    clearAudit(state, playerId);
    emit(state, 'AUDIT_RESOLVED', { playerId, method: 'auto' });
    return { released: false, autoReleased: true };
  }
  return { released: false, autoReleased: false };
}
