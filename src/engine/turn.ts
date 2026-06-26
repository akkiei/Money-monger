/**
 * engine/turn.ts
 * The turn integrator (TECH_SPEC §7.2–§7.3): dice → movement → landing →
 * doubles/audit/cards → advancement. Turn-flow flags (awaitingRoll, rollAgain,
 * turnDoubles, extraTurnPending) live on GameState (server-only).
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  computeSalary,
  type TaxTile,
} from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import type { CardDeck, ErrorCode, PlayerId } from '../shared/types';
import { PendingPurchase, type GameState } from '../state/schema';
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
import { emit } from './emit';

export interface RollOutcome {
  ok: boolean;
  error?: ErrorCode;
  dice?: DiceRoll;
  path?: number[];
  passedStart?: boolean;
  sentToAudit?: boolean;
  auditRoll?: boolean;
  rollAgain?: boolean;
  pending?: 'purchase' | 'raise' | null;
}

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

export function roll(state: GameState, config: BoardConfig = BOARD_CONFIG): RollOutcome {
  if (state.phase !== 'playing') return { ok: false, error: 'ILLEGAL_ACTION' };
  const playerId = activePlayerId(state);
  const p = state.players.get(playerId);
  if (!p) return { ok: false, error: 'BAD_REQUEST' };
  if (decisionPending(state)) return { ok: false, error: 'ILLEGAL_ACTION' };
  if (!state.awaitingRoll) return { ok: false, error: 'NOT_YOUR_TURN' };

  const dice = rollDice(state);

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

  if (dice.isDoubles && state.turnDoubles >= GAME_CONFIG.MAX_DOUBLES_IN_A_ROW) {
    applyAudit(state, playerId, config);
    state.rollAgain = false;
    state.awaitingRoll = false;
    return { ok: true, dice, sentToAudit: true, rollAgain: false };
  }

  const mv = move(state, playerId, dice.total, config);
  resolveLanding(state, playerId, dice.total, config);

  // One roll per turn (no doubles bonus roll). After the roll, the player only
  // resolves any pending decision (buy/pass/raise) and then ends the turn.
  state.rollAgain = false;
  state.awaitingRoll = false;

  return {
    ok: true,
    dice,
    path: mv.path,
    passedStart: mv.passedStart,
    rollAgain: state.rollAgain,
    pending: state.pendingPurchase ? 'purchase' : state.pendingRaise ? 'raise' : null,
  };
}

function move(
  state: GameState,
  playerId: PlayerId,
  steps: number,
  config: BoardConfig,
): { path: number[]; passedStart: boolean } {
  const total = config.totalTiles;
  const p = state.players.get(playerId)!;
  const from = p.position;
  const path: number[] = [];
  let passedStart = false;
  for (let s = 1; s <= steps; s++) {
    const idx = (from + s) % total;
    path.push(idx);
    if (idx === 0) passedStart = true;
  }
  p.position = (from + steps) % total;
  if (passedStart) {
    const salary = computeSalary(config, false);
    bankPay(state, playerId, salary);
    emit(state, 'SALARY_PAID', { playerId, amount: salary });
  }
  return { path, passedStart };
}

function teleport(
  state: GameState,
  playerId: PlayerId,
  to: number,
  collectSalary: boolean,
  config: BoardConfig,
): void {
  const p = state.players.get(playerId)!;
  const wrapped = to <= p.position;
  p.position = to;
  if (collectSalary && (wrapped || to === 0)) {
    const salary = computeSalary(config, false);
    bankPay(state, playerId, salary);
    emit(state, 'SALARY_PAID', { playerId, amount: salary });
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
      : state.players.get(playerId)!.cash;
  return Math.floor(base * tile.calculation.rate);
}

export function resolveLanding(
  state: GameState,
  playerId: PlayerId,
  diceTotal: number,
  config: BoardConfig = BOARD_CONFIG,
): void {
  const p = state.players.get(playerId)!;
  const tile = getTile(p.position, config);
  if (!tile) return;

  switch (tile.type) {
    case 'go_to_audit':
      applyAudit(state, playerId, config);
      return;

    case 'tax': {
      const amount = taxAmount(state, playerId, tile, config);
      chargeOrResolve(state, playerId, amount, null, config);
      emit(state, 'TAX_PAID', { playerId, tileIndex: p.position, amount });
      return;
    }

    case 'property':
    case 'utility': {
      const deed = state.deeds.get(String(p.position));
      if (!deed) return;
      if (deed.ownerId === '') {
        const pp = new PendingPurchase();
        pp.tileIndex = p.position;
        pp.playerId = playerId;
        state.pendingPurchase = pp;
        return;
      }
      if (deed.ownerId === playerId || deed.mortgaged) return;
      const rent = computeRent(state, p.position, diceTotal, config);
      if (rent > 0) {
        chargeOrResolve(state, playerId, rent, deed.ownerId, config);
        emit(state, 'RENT_CHARGED', { payerId: playerId, receiverId: deed.ownerId, tileIndex: p.position, amount: rent });
      }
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
  const cashBefore = state.players.get(playerId)?.cash ?? 0;
  const out = applyCardEffect(state, playerId, card, config);
  emit(state, 'CARD_DRAWN', { playerId, deck, cardId: card.id, delta: (state.players.get(playerId)?.cash ?? 0) - cashBefore });
  if (out.moveTo !== undefined) {
    teleport(state, playerId, out.moveTo, out.collectSalaryOnPass === true, config);
    if (out.applyAuditAfterMove) applyAudit(state, playerId, config);
    else resolveLanding(state, playerId, diceTotal, config);
  }
}

export function decideBuy(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const pp = state.pendingPurchase;
  if (!pp) return fail('ILLEGAL_ACTION');
  const before = state.players.get(pp.playerId)?.cash ?? 0;
  const res = buyProperty(state, pp.playerId, pp.tileIndex, config);
  if (!res.ok) return res;
  emit(state, 'PURCHASE', { playerId: pp.playerId, tileIndex: pp.tileIndex, price: before - (state.players.get(pp.playerId)?.cash ?? 0) });
  state.pendingPurchase = undefined;
  afterDecisionResolved(state);
  return OK;
}

export function decidePass(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const pp = state.pendingPurchase;
  if (!pp) return fail('ILLEGAL_ACTION');
  const tileIndex = pp.tileIndex;
  state.pendingPurchase = undefined;
  startAuction(state, tileIndex, config); // auction-unsold on by default (MVP)
  const a = state.pendingAuction;
  if (a) emit(state, 'AUCTION_STARTED', { tileIndex, endsAt: a.endsAt, eligibleIds: [...a.eligibleIds].filter((x): x is string => !!x) });
  afterDecisionResolved(state);
  return OK;
}

export function afterDecisionResolved(state: GameState): void {
  state.awaitingRoll = decisionPending(state) ? false : state.rollAgain;
}

export function endTurn(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  if (state.phase !== 'playing') return fail('ILLEGAL_ACTION');
  if (decisionPending(state)) return fail('ILLEGAL_ACTION');
  if (state.awaitingRoll || state.rollAgain) return fail('ILLEGAL_ACTION');
  advanceTurn(state, config);
  return OK;
}

function advanceTurn(state: GameState, _config: BoardConfig): void {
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
    if (state.players.get(state.turnOrder[idx]!)?.status === 'active') break;
  }
  state.turnIndex = idx;
  beginTurn(state);

  if (state.turnOrder[idx] === state.roundAnchor) {
    state.round += 1;
  }
}
