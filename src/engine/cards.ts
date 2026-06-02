/**
 * engine/cards.ts
 * Card decks + the 12 effect keys (TECH_SPEC §7.9). Flow-changing effects
 * (move/audit/extra-turn) are returned as a CardOutcome for the turn loop.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  type CardDef,
} from '../config/board.config';
import type { CardDeck, PlayerId, TileIndex } from '../shared/types';
import { PendingRaise, type GameState } from '../state/schema';
import { ownedDeeds } from './board';
import { bankPay, bankTransfer } from './banker';
import { canBuildOn } from './property';
import { activePlayers, chargeOrResolve } from './raisefunds';

export interface CardOutcome {
  card: CardDef;
  moveTo?: TileIndex;
  collectSalaryOnPass?: boolean;
  applyAuditAfterMove?: boolean;
  extraTurn?: boolean;
  raiseFunds?: boolean;
}

function getCardDef(config: BoardConfig, deck: CardDeck, id: string): CardDef | undefined {
  return config.cards[deck].find((c) => c.id === id);
}

export function drawCard(
  state: GameState,
  deck: CardDeck,
  config: BoardConfig = BOARD_CONFIG,
): CardDef | undefined {
  const order = state.decks[deck];
  const id = order.shift();
  if (id === undefined) return undefined;
  const card = getCardDef(config, deck, id);
  if (!card) return undefined;
  if (card.effectKey !== 'GET_AUDIT_CLEARANCE') order.push(id);
  return card;
}

function num(params: Record<string, unknown>, key: string, fallback = 0): number {
  const v = params[key];
  return typeof v === 'number' ? v : fallback;
}

export function applyCardEffect(
  state: GameState,
  playerId: PlayerId,
  card: CardDef,
  config: BoardConfig = BOARD_CONFIG,
): CardOutcome {
  const p = state.players.get(playerId);
  const out: CardOutcome = { card };
  if (!p) return out;

  switch (card.effectKey) {
    case 'MOVE_TO_TILE':
      out.moveTo = num(card.params, 'tileIndex');
      out.collectSalaryOnPass = card.params.collectSalary === true;
      out.applyAuditAfterMove = card.params.applyAudit === true;
      return out;

    case 'COLLECT_FIXED':
      bankPay(state, playerId, num(card.params, 'amount'));
      return out;

    case 'PAY_FIXED': {
      const r = chargeOrResolve(state, playerId, num(card.params, 'amount'), null, config);
      out.raiseFunds = r.raiseFunds;
      return out;
    }

    case 'COLLECT_FROM_ALL': {
      const amount = num(card.params, 'amount');
      for (const otherId of activePlayers(state)) {
        if (otherId === playerId) continue;
        chargeOrResolve(state, otherId, amount, playerId, config);
      }
      return out;
    }

    case 'PAY_TO_ALL':
      return payToAll(state, playerId, num(card.params, 'amount'), out);

    case 'PAY_PER_BUILDING': {
      const towerCost = num(card.params, 'towerCost');
      const hqCost = num(card.params, 'hqCost');
      let towers = 0;
      let hqs = 0;
      for (const deed of ownedDeeds(state, playerId)) {
        if (deed.buildings === 4) hqs += 1;
        else towers += deed.buildings;
      }
      const total = towers * towerCost + hqs * hqCost;
      if (total > 0) {
        out.raiseFunds = chargeOrResolve(state, playerId, total, null, config).raiseFunds;
      }
      return out;
    }

    case 'COLLECT_PER_PLAYER':
      bankPay(state, playerId, num(card.params, 'amount') * activePlayers(state).length);
      return out;

    case 'GET_AUDIT_CLEARANCE':
      p.clearanceCards += 1;
      return out;

    case 'EXTRA_TURN':
      state.extraTurnPending = true;
      out.extraTurn = true;
      return out;

    case 'PROPERTY_DISCOUNT':
      p.pendingDiscount = true;
      return out;

    case 'FREE_BUILD':
      freeBuild(state, playerId, config);
      return out;

    default:
      return out;
  }
}

function payToAll(
  state: GameState,
  playerId: PlayerId,
  amount: number,
  out: CardOutcome,
): CardOutcome {
  const opponents = activePlayers(state).filter((id) => id !== playerId);
  const total = amount * opponents.length;
  const p = state.players.get(playerId);
  if (!p || total === 0) return out;

  if (p.cash >= total) {
    for (const otherId of opponents) bankTransfer(state, playerId, otherId, amount);
    return out;
  }

  const pr = new PendingRaise();
  pr.playerId = playerId;
  pr.amount = total;
  pr.creditorId = '';
  state.pendingRaise = pr;
  state.pendingDistribution = { recipients: opponents, amount };
  out.raiseFunds = true;
  return out;
}

function freeBuild(state: GameState, playerId: PlayerId, config: BoardConfig): void {
  for (const deed of ownedDeeds(state, playerId)) {
    if (canBuildOn(state, playerId, deed.tileIndex, config)) {
      deed.buildings += 1;
      return;
    }
  }
}
