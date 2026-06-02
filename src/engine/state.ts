/**
 * engine/state.ts
 * Construction of the logical GameState + the START_GAME transition.
 * Phase 1 operates on the plain GameState interface; Phase 2 mirrors these
 * shapes as @colyseus/schema classes.
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type {
  Deed,
  GameConfigKnobs,
  GameState,
  Player,
  PlayerId,
  TokenColor,
} from '../shared/types';
import { shuffle } from './rng';

export interface SeatInput {
  id: PlayerId;
  name: string;
  color?: TokenColor | '';
  isAI?: boolean;
  isHost?: boolean;
}

export function createPlayer(seat: SeatInput, startingCash: number): Player {
  return {
    id: seat.id,
    name: seat.name,
    color: seat.color ?? '',
    isAI: seat.isAI ?? false,
    isHost: seat.isHost ?? false,
    cash: startingCash,
    position: 0,
    status: 'active',
    connection: 'online',
    clearanceCards: 0,
    pendingDiscount: false,
  };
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

  const players: Record<PlayerId, Player> = {};
  for (const seat of params.seats) {
    players[seat.id] = createPlayer(seat, params.config.startingCash);
  }

  const deeds: Record<string, Deed> = {};
  for (const tile of board.tiles) {
    if (tile.type === 'property' || tile.type === 'utility') {
      deeds[String(tile.index)] = {
        tileIndex: tile.index,
        ownerId: null,
        buildings: 0,
        mortgaged: false,
      };
    }
  }

  return {
    code: params.code,
    config: params.config,
    phase: 'lobby',
    round: 0,
    turnOrder: [],
    turnIndex: 0,
    roundAnchor: '',
    turnEndsAt: 0,
    players,
    deeds,
    feed: [],
    rngSeed: params.rngSeed,
    rngCursor: 0,
    decks: {
      govt_notice: board.cards.govt_notice.map((c) => c.id),
      govt_grant: board.cards.govt_grant.map((c) => c.id),
    },
    turnDoubles: 0,
    awaitingRoll: false,
    rollAgain: false,
    extraTurnPending: false,
  };
}

// START_GAME: randomize turn order + card decks (seeded), set the round anchor,
// begin play. Starting cash was already dealt at player creation.
export function startGame(state: GameState): void {
  const ids = Object.keys(state.players);
  state.turnOrder = shuffle(state, ids);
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

// Active player id, or '' if none.
export function activePlayerId(state: GameState): PlayerId {
  return state.turnOrder[state.turnIndex] ?? '';
}
