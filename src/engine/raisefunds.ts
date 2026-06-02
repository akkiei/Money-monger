/**
 * engine/raisefunds.ts
 * Insufficient-funds + bankruptcy (TECH_SPEC §7.7).
 *
 *  • A charge that a player can't cover is HELD (never partially applied).
 *  • If the debtor is the ACTIVE player → set `pendingRaise` and wait for them
 *    to mortgage/sell then RAISE_FUNDS_DONE (or DECLARE_BANKRUPTCY).
 *  • If the debtor is a NON-active player (e.g. a card made them insolvent) →
 *    the Banker auto-liquidates, and auto-bankrupts if still short.
 *  • Bankruptcy routes assets to the creditor (rent) or the bank (tax/fine),
 *    mortgaged deeds carry their lien; the player becomes a spectator and is
 *    removed from the rotation.
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { GameState, PlayerId } from '../shared/types';
import { activePlayerId } from './state';
import { BANK, bankPay, bankTransfer, type Party } from './banker';
import { ownedDeeds } from './board';
import { mortgage, sellBuilding } from './property';
import { fail, OK, type ActionResult } from './result';

export interface ChargeResult {
  settled: boolean;
  raiseFunds?: boolean; // active player must interactively raise funds
  bankrupted?: boolean; // non-active player was auto-bankrupted
}

/**
 * Charge `payerId` `amount`, paid to `creditorId` (a player) or the bank (null).
 * Atomic: on shortfall nothing is debited and the flow above kicks in.
 */
export function chargeOrResolve(
  state: GameState,
  payerId: PlayerId,
  amount: number,
  creditorId: PlayerId | null,
  config: BoardConfig = BOARD_CONFIG,
): ChargeResult {
  const to: Party = creditorId ?? BANK;

  const res = bankTransfer(state, payerId, to, amount);
  if (res.ok) return { settled: true };

  // Active debtor → interactive raise-funds.
  if (payerId === activePlayerId(state)) {
    state.pendingRaise = { playerId: payerId, amount, creditorId };
    return { settled: false, raiseFunds: true };
  }

  // Non-active debtor → auto-liquidate, retry, else auto-bankrupt.
  autoLiquidate(state, payerId, amount, config);
  const retry = bankTransfer(state, payerId, to, amount);
  if (retry.ok) return { settled: true };

  declareBankruptcy(state, payerId, creditorId, config);
  return { settled: false, bankrupted: true };
}

// Sell buildings, then mortgage tiles, until cash >= target or assets exhausted.
export function autoLiquidate(
  state: GameState,
  playerId: PlayerId,
  target: number,
  config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players[playerId];
  if (!p) return;

  // Sell buildings (even-sell only permits the district max; loop until stuck).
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

  // Mortgage remaining unbuilt, unmortgaged tiles.
  for (const deed of ownedDeeds(state, playerId)) {
    if (p.cash >= target) break;
    if (!deed.mortgaged && deed.buildings === 0) {
      mortgage(state, playerId, deed.tileIndex, config);
    }
  }
}

// RAISE_FUNDS_DONE: complete the held charge once the player has covered it.
export function raiseFundsDone(state: GameState): ActionResult {
  const pr = state.pendingRaise;
  if (!pr) return fail('ILLEGAL_ACTION');
  const p = state.players[pr.playerId];
  if (!p) return fail('BAD_REQUEST');
  if (p.cash < pr.amount) return fail('INSUFFICIENT_FUNDS'); // still short

  bankTransfer(state, pr.playerId, pr.creditorId ?? BANK, pr.amount);
  delete state.pendingRaise;

  // PAY_TO_ALL deferred distribution: now credit each opponent.
  if (state.pendingDistribution) {
    for (const r of state.pendingDistribution.recipients) {
      bankPay(state, r, state.pendingDistribution.amount);
    }
    delete state.pendingDistribution;
  }
  return OK;
}

// DECLARE_BANKRUPTCY command — resolves the active raise-funds flow.
export function declareBankruptcyCommand(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const pr = state.pendingRaise;
  if (!pr) return fail('ILLEGAL_ACTION');
  declareBankruptcy(state, pr.playerId, pr.creditorId, config);
  return OK;
}

/**
 * Liquidate a player into bankruptcy.
 *  • creditor (rent debt) → deeds transfer to the creditor; mortgaged deeds keep
 *    their lien (mortgaged flag stays); remaining cash goes to the creditor.
 *  • bank (tax/fine/card debt) → deeds return to the bank (cleared); those would
 *    later be auctioned (auction hook added with the auction module).
 */
export function declareBankruptcy(
  state: GameState,
  playerId: PlayerId,
  creditorId: PlayerId | null,
  _config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players[playerId];
  if (!p) return;

  const toCreditor = creditorId !== null && Boolean(state.players[creditorId]);

  for (const deed of ownedDeeds(state, playerId)) {
    if (toCreditor) {
      deed.ownerId = creditorId; // lien carries: mortgaged/buildings unchanged
    } else {
      deed.ownerId = null;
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
  if (p.audit) delete p.audit;
  if (state.pendingRaise?.playerId === playerId) {
    delete state.pendingRaise;
    delete state.pendingDistribution; // unpaid PAY_TO_ALL is voided on bankruptcy
  }

  removeFromRotation(state, playerId);
}

// Remove a player from the turn rotation, keeping the index on the correct
// next player and recomputing the round anchor if it was the removed player.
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

// Players still in the game (not bankrupt/spectator).
export function activePlayers(state: GameState): PlayerId[] {
  return Object.values(state.players)
    .filter((p) => p.status === 'active')
    .map((p) => p.id);
}
