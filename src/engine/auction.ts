/**
 * engine/auction.ts
 * Sealed-bid auction (TECH_SPEC §7.10). Triggered when a player passes on a
 * purchase (or bankrupt-to-bank assets return). Every active player submits one
 * private bid; amounts live in `state.auctionBids` (server-only, never synced)
 * while `pendingAuction.submittedIds` is the public "who has bid" status. On
 * reveal the highest bid wins; ties broken by seeded RNG.
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { GameState, PlayerId, TileIndex } from '../shared/types';
import { getTile } from './board';
import { BANK, bankTransfer } from './banker';
import { activePlayers } from './raisefunds';
import { nextInt } from './rng';
import { fail, OK, type ActionResult } from './result';

function minBid(config: BoardConfig, tileIndex: TileIndex): number {
  const t = getTile(tileIndex, config);
  return t && (t.type === 'property' || t.type === 'utility') ? t.price : 0;
}

export function startAuction(
  state: GameState,
  tileIndex: TileIndex,
  _config: BoardConfig = BOARD_CONFIG,
): void {
  state.phase = 'auction';
  state.pendingAuction = {
    tileIndex,
    endsAt: 0, // real timer set by the room (Phase 3)
    eligibleIds: activePlayers(state),
    submittedIds: [],
  };
  state.auctionBids = {};
}

export function submitBid(
  state: GameState,
  playerId: PlayerId,
  amount: number,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const a = state.pendingAuction;
  if (!a) return fail('ILLEGAL_ACTION');
  if (!a.eligibleIds.includes(playerId)) return fail('ILLEGAL_ACTION');
  if (a.submittedIds.includes(playerId)) return fail('ILLEGAL_ACTION');
  const p = state.players[playerId];
  if (!p) return fail('BAD_REQUEST');
  if (amount < minBid(config, a.tileIndex) || amount > p.cash) {
    return fail('INSUFFICIENT_FUNDS');
  }
  (state.auctionBids ??= {})[playerId] = amount;
  a.submittedIds.push(playerId);
  return OK;
}

// Decline to bid (counts as submitted, no amount).
export function fold(state: GameState, playerId: PlayerId): ActionResult {
  const a = state.pendingAuction;
  if (!a) return fail('ILLEGAL_ACTION');
  if (!a.eligibleIds.includes(playerId)) return fail('ILLEGAL_ACTION');
  if (!a.submittedIds.includes(playerId)) a.submittedIds.push(playerId);
  return OK;
}

export function allBidsIn(state: GameState): boolean {
  const a = state.pendingAuction;
  return a ? a.eligibleIds.every((id) => a.submittedIds.includes(id)) : false;
}

export interface AuctionResult {
  winnerId: PlayerId | null;
  amount: number;
  tie: boolean;
  allBids: { playerId: PlayerId; amount: number }[];
}

// Reveal + award. Resumes the passer's turn (no raise-funds possible — bids are
// capped at the bidder's cash).
export function resolveAuction(
  state: GameState,
  _config: BoardConfig = BOARD_CONFIG,
): AuctionResult {
  const a = state.pendingAuction;
  const bids = state.auctionBids ?? {};
  const allBids = Object.entries(bids).map(([playerId, amount]) => ({
    playerId,
    amount,
  }));

  let winnerId: PlayerId | null = null;
  let amount = 0;
  let tie = false;

  if (allBids.length > 0) {
    const max = Math.max(...allBids.map((b) => b.amount));
    const top = allBids.filter((b) => b.amount === max);
    tie = top.length > 1;
    const pick = tie ? top[nextInt(state, 0, top.length - 1)] : top[0];
    winnerId = pick.playerId;
    amount = max;
    bankTransfer(state, winnerId, BANK, amount);
    if (a) {
      const deed = state.deeds[String(a.tileIndex)];
      if (deed) deed.ownerId = winnerId;
    }
  }

  delete state.pendingAuction;
  delete state.auctionBids;
  state.phase = 'playing';
  state.awaitingRoll = state.rollAgain; // resume the passer's turn

  return {
    winnerId,
    amount,
    tie,
    allBids: allBids.sort((x, y) => y.amount - x.amount),
  };
}
