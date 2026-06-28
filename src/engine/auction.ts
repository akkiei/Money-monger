/**
 * engine/auction.ts
 * Sealed-bid auction (TECH_SPEC §7.10). Bid amounts live in `state.auctionBids`
 * (server-only, never synced); `pendingAuction.submittedIds` is the public part.
 */
import { ArraySchema } from '@colyseus/schema';
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { PlayerId, TileIndex } from '../shared/types';
import { SealedAuction, type GameState } from '../state/schema';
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
  const a = new SealedAuction();
  a.tileIndex = tileIndex;
  a.endsAt = 0; // real timer set by the room (Phase 3)
  a.eligibleIds = new ArraySchema<string>(...activePlayers(state));
  a.submittedIds = new ArraySchema<string>();
  state.pendingAuction = a;
  state.phase = 'auction';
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
  const p = state.players.get(playerId);
  if (!p) return fail('BAD_REQUEST');
  if (amount < minBid(config, a.tileIndex) || amount > p.cash) {
    return fail('INSUFFICIENT_FUNDS');
  }
  (state.auctionBids ??= {})[playerId] = amount;
  a.submittedIds.push(playerId);
  return OK;
}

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

// Auto-fold any eligible bidder who isn't connected, so the auction never waits
// on a player who dropped and won't return (they simply don't bid).
export function foldAbsentBidders(state: GameState): void {
  const a = state.pendingAuction;
  if (!a) return;
  for (const id of [...a.eligibleIds]) {
    if (!id || a.submittedIds.includes(id)) continue;
    if (state.players.get(id)?.connection !== 'online') fold(state, id);
  }
}

export interface AuctionResult {
  winnerId: PlayerId | null;
  amount: number;
  tie: boolean;
  allBids: { playerId: PlayerId; amount: number }[];
}

export function resolveAuction(
  state: GameState,
  _config: BoardConfig = BOARD_CONFIG,
): AuctionResult {
  const a = state.pendingAuction;
  const bids = state.auctionBids ?? {};
  const allBids = Object.entries(bids).map(([playerId, amount]) => ({ playerId, amount }));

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
      const deed = state.deeds.get(String(a.tileIndex));
      if (deed) deed.ownerId = winnerId;
    }
  }

  state.pendingAuction = undefined;
  state.auctionBids = undefined;
  state.phase = 'playing';
  state.awaitingRoll = state.rollAgain;

  return { winnerId, amount, tie, allBids: allBids.sort((x, y) => y.amount - x.amount) };
}
