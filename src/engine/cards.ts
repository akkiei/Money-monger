/**
 * engine/cards.ts
 * Card decks (TECH_SPEC §7.9). Effects are engine logic keyed by `effectKey`;
 * the theme supplies flavor text per card id. Decks are pre-shuffled (seeded)
 * at START_GAME; a drawn card returns to the bottom, except a clearance card
 * which is held by the player (removed from the deck).
 *
 * Cash effects go through the Banker / raise-funds gate. Effects that change
 * the turn flow (move, audit, extra turn) are returned as a CardOutcome for
 * the turn loop to carry out — keeping cards.ts decoupled from turn.ts.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  type CardDef,
} from '../config/board.config';
import type { CardDeck, GameState, PlayerId, TileIndex } from '../shared/types';
import { ownedDeeds } from './board';
import { BANK, bankPay, bankTransfer } from './banker';
import { canBuildOn } from './property';
import { activePlayers, chargeOrResolve } from './raisefunds';

export interface CardOutcome {
  card: CardDef;
  moveTo?: TileIndex; // MOVE_TO_TILE → turn loop moves + resolves landing
  collectSalaryOnPass?: boolean;
  applyAuditAfterMove?: boolean; // gn_move_to_audit
  extraTurn?: boolean; // EXTRA_TURN
  raiseFunds?: boolean; // a charge put the active player into raise-funds
}

function getCardDef(
  config: BoardConfig,
  deck: CardDeck,
  id: string,
): CardDef | undefined {
  return config.cards[deck].find((c) => c.id === id);
}

// Draw the top card of a deck; return it to the bottom unless it's held.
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
  if (card.effectKey !== 'GET_AUDIT_CLEARANCE') order.push(id); // held cards leave the deck
  return card;
}

function num(params: Record<string, unknown>, key: string, fallback = 0): number {
  const v = params[key];
  return typeof v === 'number' ? v : fallback;
}

// Apply a drawn card's effect. Returns follow-ups for the turn loop.
export function applyCardEffect(
  state: GameState,
  playerId: PlayerId,
  card: CardDef,
  config: BoardConfig = BOARD_CONFIG,
): CardOutcome {
  const p = state.players[playerId];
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
        const r = chargeOrResolve(state, playerId, total, null, config);
        out.raiseFunds = r.raiseFunds;
      }
      return out;
    }

    case 'COLLECT_PER_PLAYER': {
      const total = num(card.params, 'amount') * activePlayers(state).length;
      bankPay(state, playerId, total);
      return out;
    }

    case 'GET_AUDIT_CLEARANCE':
      p.clearanceCards += 1;
      return out;

    case 'EXTRA_TURN':
      state.extraTurnPending = true;
      out.extraTurn = true;
      return out;

    case 'PROPERTY_DISCOUNT':
      p.pendingDiscount = true; // consumed on the next BUY (50% off)
      return out;

    case 'FREE_BUILD':
      freeBuild(state, playerId, config);
      return out;

    default:
      return out;
  }
}

// Active player pays `amount` to every opponent. If they can't cover the full
// sum up-front, raise-funds for the total and credit opponents on completion.
function payToAll(
  state: GameState,
  playerId: PlayerId,
  amount: number,
  out: CardOutcome,
): CardOutcome {
  const opponents = activePlayers(state).filter((id) => id !== playerId);
  const total = amount * opponents.length;
  const p = state.players[playerId];
  if (!p || total === 0) return out;

  if (p.cash >= total) {
    for (const otherId of opponents) bankTransfer(state, playerId, otherId, amount);
    return out;
  }

  state.pendingRaise = { playerId, amount: total, creditorId: null };
  state.pendingDistribution = { recipients: opponents, amount };
  out.raiseFunds = true;
  return out;
}

// FREE_BUILD: place one free tower/HQ on the first eligible owned tile.
// (Auto-pick for MVP; could become a player choice later.)
function freeBuild(
  state: GameState,
  playerId: PlayerId,
  config: BoardConfig,
): void {
  for (const deed of ownedDeeds(state, playerId)) {
    if (canBuildOn(state, playerId, deed.tileIndex, config)) {
      deed.buildings = (deed.buildings + 1) as typeof deed.buildings;
      return;
    }
  }
}
