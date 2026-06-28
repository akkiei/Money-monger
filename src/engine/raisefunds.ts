/**
 * engine/raisefunds.ts
 * Insufficient-funds + bankruptcy (TECH_SPEC §7.7).
 * `creditorId === '' | null` means the debt is owed to the bank.
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { PlayerId } from '../shared/types';
import { PendingRaise, type GameState } from '../state/schema';
import { activePlayerId } from './state';
import { BANK, bankPay, bankTransfer, type Party } from './banker';
import { ownedDeeds } from './board';
import { mortgage, sellBuilding } from './property';
import { fail, OK, type ActionResult } from './result';

export interface ChargeResult {
  settled: boolean;
  raiseFunds?: boolean;
  bankrupted?: boolean;
}

function bankParty(creditorId: PlayerId | null): Party {
  return creditorId && creditorId !== '' ? creditorId : BANK;
}

export function chargeOrResolve(
  state: GameState,
  payerId: PlayerId,
  amount: number,
  creditorId: PlayerId | null,
  config: BoardConfig = BOARD_CONFIG,
): ChargeResult {
  const to = bankParty(creditorId);

  if (bankTransfer(state, payerId, to, amount).ok) return { settled: true };

  if (payerId === activePlayerId(state)) {
    const pr = new PendingRaise();
    pr.playerId = payerId;
    pr.amount = amount;
    pr.creditorId = creditorId ?? '';
    state.pendingRaise = pr;
    return { settled: false, raiseFunds: true };
  }

  autoLiquidate(state, payerId, amount, config);
  if (bankTransfer(state, payerId, to, amount).ok) return { settled: true };

  declareBankruptcy(state, payerId, creditorId, config);
  return { settled: false, bankrupted: true };
}

export function autoLiquidate(
  state: GameState,
  playerId: PlayerId,
  target: number,
  config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players.get(playerId);
  if (!p) return;

  let progressed = true;
  while (p.cash < target && progressed) {
    progressed = false;
    for (const deed of ownedDeeds(state, playerId)) {
      if (p.cash >= target) break;
      if (deed.buildings > 0 && sellBuilding(state, playerId, deed.tileIndex, config).ok) {
        progressed = true;
      }
    }
  }
  for (const deed of ownedDeeds(state, playerId)) {
    if (p.cash >= target) break;
    if (!deed.mortgaged && deed.buildings === 0) {
      mortgage(state, playerId, deed.tileIndex, config);
    }
  }
}

export function raiseFundsDone(state: GameState): ActionResult {
  const pr = state.pendingRaise;
  if (!pr) return fail('ILLEGAL_ACTION');
  const p = state.players.get(pr.playerId);
  if (!p) return fail('BAD_REQUEST');
  if (p.cash < pr.amount) return fail('INSUFFICIENT_FUNDS');

  bankTransfer(state, pr.playerId, pr.creditorId === '' ? BANK : pr.creditorId, pr.amount);
  state.pendingRaise = undefined;

  if (state.pendingDistribution) {
    for (const r of state.pendingDistribution.recipients) {
      bankPay(state, r, state.pendingDistribution.amount);
    }
    state.pendingDistribution = undefined;
  }
  return OK;
}

export function declareBankruptcyCommand(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const pr = state.pendingRaise;
  if (!pr) return fail('ILLEGAL_ACTION');
  declareBankruptcy(state, pr.playerId, pr.creditorId === '' ? null : pr.creditorId, config);
  return OK;
}

export function declareBankruptcy(
  state: GameState,
  playerId: PlayerId,
  creditorId: PlayerId | null,
  _config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players.get(playerId);
  if (!p) return;

  const toCreditor =
    creditorId !== null && creditorId !== '' && state.players.has(creditorId);

  for (const deed of ownedDeeds(state, playerId)) {
    if (toCreditor) {
      deed.ownerId = creditorId as PlayerId; // lien carries (mortgaged/buildings unchanged)
    } else {
      deed.ownerId = '';
      deed.buildings = 0;
      deed.mortgaged = false;
    }
  }

  if (toCreditor && p.cash > 0) {
    bankTransfer(state, playerId, creditorId as PlayerId, p.cash);
  } else {
    p.cash = 0;
  }

  p.status = 'spectator';
  if (p.audit) p.audit = undefined;
  if (state.pendingRaise?.playerId === playerId) {
    state.pendingRaise = undefined;
    state.pendingDistribution = undefined;
  }

  removeFromRotation(state, playerId);
}

export function removeFromRotation(state: GameState, playerId: PlayerId): void {
  const idx = state.turnOrder.indexOf(playerId);
  if (idx === -1) return;

  state.turnOrder.splice(idx, 1);
  if (idx < state.turnIndex) state.turnIndex -= 1;

  if (state.turnOrder.length === 0) {
    state.turnIndex = 0;
    state.roundAnchor = '';
    return;
  }
  state.turnIndex %= state.turnOrder.length;
  if (state.roundAnchor === playerId) {
    state.roundAnchor = state.turnOrder[state.turnIndex] ?? '';
  }
}

export function activePlayers(state: GameState): PlayerId[] {
  return Array.from(state.players.values())
    .filter((p) => p.status === 'active')
    .map((p) => p.id);
}
