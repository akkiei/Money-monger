/**
 * engine/turn.ts
 * The turn integrator (TECH_SPEC §7.2–§7.3). Ties together dice, movement,
 * landing resolution, doubles, audit, cards, and turn advancement.
 *
 * Turn-flow flags on GameState (server-only):
 *   awaitingRoll  — the active player may ROLL (turn start, or after doubles)
 *   rollAgain     — last roll was a non-terminal double → roll again after the
 *                   current landing/decision resolves
 *   turnDoubles   — consecutive doubles this turn (3rd → audit)
 *   extraTurnPending — EXTRA_TURN card: same player takes another turn
 *
 * NOTE (MVP): PASS currently leaves the tile with the bank — the sealed-bid
 * auction hook is added with auction.ts. Round-limit / continue-vote / game-over
 * are handled by rounds.ts.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  computeSalary,
  type TaxTile,
} from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import type { CardDeck, ErrorCode, GameState, PlayerId } from '../shared/types';
import { activePlayerId } from './state';
import { getTile } from './board';
import { bankPay } from './banker';
import { computeRent } from './rent';
import { netWorth } from './networth';
import { applyAudit, isUnderAudit, registerAuditRoll } from './audit';
import { applyCardEffect, drawCard } from './cards';
import { chargeOrResolve } from './raisefunds';
import { startAuction } from './auction';
import { buyProperty } from './property';
import { fail, OK, type ActionResult } from './result';
import { rollDice, type DiceRoll } from './rng';

export interface RollOutcome {
  ok: boolean;
  error?: ErrorCode;
  dice?: DiceRoll;
  path?: number[];
  passedStart?: boolean;
  sentToAudit?: boolean;
  auditRoll?: boolean; // an under-audit roll attempt (no normal move)
  rollAgain?: boolean;
  pending?: 'purchase' | 'raise' | null;
}

// Reset per-turn flags for whoever is now the active player.
export function beginTurn(state: GameState): void {
  state.turnDoubles = 0;
  state.rollAgain = false;
  state.awaitingRoll = true;
}

function decisionPending(state: GameState): boolean {
  return Boolean(
    state.pendingPurchase ||
      state.pendingRaise ||
      state.pendingAuction ||
      state.pendingVote,
  );
}

// ── ROLL ──────────────────────────────────────────────────────
export function roll(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): RollOutcome {
  if (state.phase !== 'playing') return { ok: false, error: 'ILLEGAL_ACTION' };
  const playerId = activePlayerId(state);
  const p = state.players[playerId];
  if (!p) return { ok: false, error: 'BAD_REQUEST' };
  if (decisionPending(state)) return { ok: false, error: 'ILLEGAL_ACTION' };
  if (!state.awaitingRoll) return { ok: false, error: 'NOT_YOUR_TURN' };

  const dice = rollDice(state);

  // Under audit: a roll is an escape attempt, not a normal move.
  if (isUnderAudit(state, playerId)) {
    const res = registerAuditRoll(state, playerId, dice.isDoubles, config);
    state.rollAgain = false;
    state.awaitingRoll = false;
    if (res.released) {
      const mv = move(state, playerId, dice.total, config);
      resolveLanding(state, playerId, dice.total, config);
      return { ok: true, dice, path: mv.path, passedStart: mv.passedStart, rollAgain: false };
    }
    return { ok: true, dice, auditRoll: true, rollAgain: false };
  }

  if (dice.isDoubles) state.turnDoubles += 1;

  // Third double in a row → straight to audit, no move.
  if (dice.isDoubles && state.turnDoubles >= GAME_CONFIG.MAX_DOUBLES_IN_A_ROW) {
    applyAudit(state, playerId, config);
    state.rollAgain = false;
    state.awaitingRoll = false;
    return { ok: true, dice, sentToAudit: true, rollAgain: false };
  }

  const mv = move(state, playerId, dice.total, config);
  resolveLanding(state, playerId, dice.total, config);

  state.rollAgain =
    dice.isDoubles &&
    state.turnDoubles < GAME_CONFIG.MAX_DOUBLES_IN_A_ROW &&
    !isUnderAudit(state, playerId) &&
    p.status === 'active';
  // A pending decision blocks rolling until resolved; otherwise roll-again
  // status decides whether the player may roll once more.
  state.awaitingRoll = decisionPending(state) ? false : state.rollAgain;

  return {
    ok: true,
    dice,
    path: mv.path,
    passedStart: mv.passedStart,
    rollAgain: state.rollAgain,
    pending: state.pendingPurchase ? 'purchase' : state.pendingRaise ? 'raise' : null,
  };
}

// Step-by-step move; pays salary when passing/landing on Start.
function move(
  state: GameState,
  playerId: PlayerId,
  steps: number,
  config: BoardConfig,
): { path: number[]; passedStart: boolean } {
  const total = config.totalTiles;
  const p = state.players[playerId];
  const from = p.position;
  const path: number[] = [];
  let passedStart = false;
  for (let s = 1; s <= steps; s++) {
    const idx = (from + s) % total;
    path.push(idx);
    if (idx === 0) passedStart = true;
  }
  p.position = (from + steps) % total;
  if (passedStart) bankPay(state, playerId, computeSalary(config, false));
  return { path, passedStart };
}

// Jump to a tile (card moves). Pays salary if it wraps past Start and the card
// grants it.
function teleport(
  state: GameState,
  playerId: PlayerId,
  to: number,
  collectSalary: boolean,
  config: BoardConfig,
): void {
  const p = state.players[playerId];
  const wrapped = to <= p.position;
  p.position = to;
  if (collectSalary && (wrapped || to === 0)) {
    bankPay(state, playerId, computeSalary(config, false));
  }
}

function taxAmount(
  state: GameState,
  playerId: PlayerId,
  tile: TaxTile,
  config: BoardConfig,
): number {
  if (tile.calculation.mode === 'fixed') return tile.calculation.amount;
  const base =
    tile.calculation.of === 'net_worth'
      ? netWorth(state, playerId, config)
      : state.players[playerId].cash;
  return Math.floor(base * tile.calculation.rate);
}

// Resolve whatever tile the player now stands on.
export function resolveLanding(
  state: GameState,
  playerId: PlayerId,
  diceTotal: number,
  config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players[playerId];
  const tile = getTile(p.position, config);
  if (!tile) return;

  switch (tile.type) {
    case 'go_to_audit':
      applyAudit(state, playerId, config);
      return;

    case 'tax':
      chargeOrResolve(state, playerId, taxAmount(state, playerId, tile, config), null, config);
      return;

    case 'property':
    case 'utility': {
      const deed = state.deeds[String(p.position)];
      if (!deed) return;
      if (deed.ownerId === null) {
        state.pendingPurchase = { tileIndex: p.position, playerId };
        return;
      }
      if (deed.ownerId === playerId || deed.mortgaged) return;
      const rent = computeRent(state, p.position, diceTotal, config);
      if (rent > 0) chargeOrResolve(state, playerId, rent, deed.ownerId, config);
      return;
    }

    case 'card_govt_notice':
      resolveCard(state, playerId, 'govt_notice', diceTotal, config);
      return;
    case 'card_govt_grant':
      resolveCard(state, playerId, 'govt_grant', diceTotal, config);
      return;

    default:
      return; // start, rest_stop, audit (just visiting)
  }
}

function resolveCard(
  state: GameState,
  playerId: PlayerId,
  deck: CardDeck,
  diceTotal: number,
  config: BoardConfig,
): void {
  const card = drawCard(state, deck, config);
  if (!card) return;
  const out = applyCardEffect(state, playerId, card, config);
  if (out.moveTo !== undefined) {
    teleport(state, playerId, out.moveTo, out.collectSalaryOnPass === true, config);
    if (out.applyAuditAfterMove) applyAudit(state, playerId, config);
    else resolveLanding(state, playerId, diceTotal, config);
  }
}

// ── Purchase decision (pendingPurchase) ───────────────────────
export function decideBuy(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const pp = state.pendingPurchase;
  if (!pp) return fail('ILLEGAL_ACTION');
  const res = buyProperty(state, pp.playerId, pp.tileIndex, config);
  if (!res.ok) return res;
  delete state.pendingPurchase;
  afterDecisionResolved(state);
  return OK;
}

export function decidePass(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const pp = state.pendingPurchase;
  if (!pp) return fail('ILLEGAL_ACTION');
  delete state.pendingPurchase;
  // MVP: auction-unsold is on by default → the bank auctions the tile.
  startAuction(state, pp.tileIndex, config);
  afterDecisionResolved(state); // pendingAuction set → awaitingRoll = false
  return OK;
}

// Recompute whether the active player may roll after a decision resolves.
// Call after BUY/PASS, RAISE_FUNDS_DONE, and auction resolution.
export function afterDecisionResolved(state: GameState): void {
  state.awaitingRoll = decisionPending(state) ? false : state.rollAgain;
}

// ── END TURN / advancement ────────────────────────────────────
export function endTurn(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  if (state.phase !== 'playing') return fail('ILLEGAL_ACTION');
  if (decisionPending(state)) return fail('ILLEGAL_ACTION');
  // Must finish rolling first; doubles force another roll.
  if (state.awaitingRoll || state.rollAgain) return fail('ILLEGAL_ACTION');
  advanceTurn(state, config);
  return OK;
}

function advanceTurn(state: GameState, _config: BoardConfig): void {
  // EXTRA_TURN: same player goes again.
  if (state.extraTurnPending) {
    state.extraTurnPending = false;
    beginTurn(state);
    return;
  }

  const len = state.turnOrder.length;
  if (len === 0) {
    state.phase = 'game_over';
    return;
  }

  let idx = state.turnIndex;
  for (let i = 0; i < len; i++) {
    idx = (idx + 1) % len;
    if (state.players[state.turnOrder[idx]]?.status === 'active') break;
  }
  state.turnIndex = idx;
  beginTurn(state);

  // A round completes when play returns to the round anchor.
  if (state.turnOrder[idx] === state.roundAnchor) {
    state.round += 1;
    // ROUND_COMPLETED + round-limit / continue-vote handled by rounds.ts.
  }
}
