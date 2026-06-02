/**
 * engine/state.ts
 * Construction of the GameState (schema instance) + the START_GAME transition.
 */
import { ArraySchema } from '@colyseus/schema';
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { GameConfigKnobs, PlayerId, TokenColor } from '../shared/types';
import { Deed, GameState, Player } from '../state/schema';
import { shuffle } from './rng';

export interface SeatInput {
  id: PlayerId;
  name: string;
  color?: TokenColor | '';
  isAI?: boolean;
  isHost?: boolean;
}

export function createPlayer(seat: SeatInput, startingCash: number): Player {
  const p = new Player();
  p.id = seat.id;
  p.name = seat.name;
  p.color = seat.color ?? '';
  p.isAI = seat.isAI ?? false;
  p.isHost = seat.isHost ?? false;
  p.cash = startingCash;
  p.position = 0;
  p.status = 'active';
  p.connection = 'online';
  p.clearanceCards = 0;
  p.pendingDiscount = false;
  return p;
}

export interface CreateStateParams {
  code: string;
  config: GameConfigKnobs;
  seats: SeatInput[];
  rngSeed: string;
  board?: BoardConfig;
}

// Build a fresh lobby-phase state with one bank-owned deed per ownable tile.
export function createInitialState(params: CreateStateParams): GameState {
  const board = params.board ?? BOARD_CONFIG;
  const s = new GameState();

  s.code = params.code;
  s.themeId = params.config.themeId;
  s.countryId = params.config.countryId;
  s.startingCash = params.config.startingCash;
  s.maxRounds = params.config.maxRounds ?? -1; // -1 = Unlimited
  s.phase = 'lobby';
  s.round = 0;
  s.turnIndex = 0;
  s.roundAnchor = '';
  s.turnEndsAt = 0;

  for (const seat of params.seats) {
    s.players.set(seat.id, createPlayer(seat, params.config.startingCash));
  }
  for (const tile of board.tiles) {
    if (tile.type === 'property' || tile.type === 'utility') {
      const d = new Deed();
      d.tileIndex = tile.index;
      d.ownerId = '';
      d.buildings = 0;
      d.mortgaged = false;
      s.deeds.set(String(tile.index), d);
    }
  }

  s.rngSeed = params.rngSeed;
  s.rngCursor = 0;
  s.decks = {
    govt_notice: board.cards.govt_notice.map((c) => c.id),
    govt_grant: board.cards.govt_grant.map((c) => c.id),
  };
  s.turnDoubles = 0;
  s.awaitingRoll = false;
  s.rollAgain = false;
  s.extraTurnPending = false;
  return s;
}

// START_GAME: randomize turn order + card decks (seeded), set the anchor, play.
export function startGame(state: GameState): void {
  const ids = Array.from(state.players.keys());
  state.turnOrder = new ArraySchema<string>(...shuffle(state, ids));
  state.turnIndex = 0;
  state.roundAnchor = state.turnOrder[0] ?? '';
  state.round = 1;
  state.phase = 'playing';
  state.turnDoubles = 0;
  state.rollAgain = false;
  state.awaitingRoll = true;
  state.decks.govt_notice = shuffle(state, state.decks.govt_notice);
  state.decks.govt_grant = shuffle(state, state.decks.govt_grant);
}

export function activePlayerId(state: GameState): PlayerId {
  return state.turnOrder[state.turnIndex] ?? '';
}
