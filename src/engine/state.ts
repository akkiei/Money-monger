/**
 * engine/state.ts
 * Construction of the GameState (schema instance) + the START_GAME transition.
 */
import { ArraySchema } from '@colyseus/schema';
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type {
  ConnectionStatus,
  EventType,
  GameConfigKnobs,
  GamePhase,
  PlayerId,
  PlayerStatus,
  TokenColor,
} from '../shared/types';
import {
  AuditState,
  ContinueVote,
  Deed,
  FeedEntry,
  GameState,
  PendingPurchase,
  PendingRaise,
  Player,
  SealedAuction,
} from '../state/schema';
import { shuffle } from './rng';

export interface SeatInput {
  id: PlayerId;
  name: string;
  color?: TokenColor | '';
  isAI?: boolean;
  isHost?: boolean;
}

// The 10-color token palette. Each player is assigned a unique random color on
// join; it drives their presence on the board and their owned-property blocks.
export const PLAYER_COLORS: TokenColor[] = [
  'red',
  'blue',
  'green',
  'yellow',
  'purple',
  'orange',
  'pink',
  'cyan',
  'aqua',
  'magenta',
];

/** Pick a random color not already taken; falls back to any if all 10 are used. */
export function pickColor(taken: Iterable<string>): TokenColor {
  const used = new Set(taken);
  const free = PLAYER_COLORS.filter((c) => !used.has(c));
  const pool = free.length > 0 ? free : PLAYER_COLORS;
  return pool[Math.floor(Math.random() * pool.length)]!;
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

// ── Snapshot rehydration ──────────────────────────────────────────────────
// Rebuild a GameState schema instance from a JSON snapshot (the inverse of
// GameRoom.serializeState). Used to resume a game after a server restart.
// Defensive throughout: the snapshot is untrusted JSON from the DB.
type Json = Record<string, unknown>;
const asObj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const bool = (v: unknown): boolean => v === true;
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)) : []);

export function hydrateState(raw: unknown): GameState {
  const j = asObj(raw);
  const s = new GameState();

  s.code = str(j.code);
  s.themeId = str(j.themeId);
  s.countryId = str(j.countryId);
  s.startingCash = num(j.startingCash);
  s.maxRounds = j.maxRounds == null ? -1 : num(j.maxRounds, -1);
  s.phase = (str(j.phase, 'lobby') as GamePhase);
  s.round = num(j.round);
  s.turnIndex = num(j.turnIndex);
  s.roundAnchor = str(j.roundAnchor);
  s.turnEndsAt = num(j.turnEndsAt);
  s.awaitingRoll = bool(j.awaitingRoll);
  s.rollAgain = bool(j.rollAgain);
  s.turnOrder = new ArraySchema<string>(...strArr(j.turnOrder));

  for (const [id, pv] of Object.entries(asObj(j.players))) {
    const pj = asObj(pv);
    const p = new Player();
    p.id = str(pj.id, id);
    p.name = str(pj.name);
    p.color = str(pj.color);
    p.isAI = bool(pj.isAI);
    p.isHost = bool(pj.isHost);
    p.cash = num(pj.cash);
    p.position = num(pj.position);
    p.status = str(pj.status, 'active') as PlayerStatus;
    p.connection = str(pj.connection, 'offline') as ConnectionStatus;
    p.clearanceCards = num(pj.clearanceCards);
    p.pendingDiscount = bool(pj.pendingDiscount);
    if (pj.audit) {
      const a = new AuditState();
      a.turnsLeft = num(asObj(pj.audit).turnsLeft);
      a.doubleAttempts = num(asObj(pj.audit).doubleAttempts);
      p.audit = a;
    }
    s.players.set(id, p);
  }

  for (const [key, dv] of Object.entries(asObj(j.deeds))) {
    const dj = asObj(dv);
    const d = new Deed();
    d.tileIndex = num(dj.tileIndex);
    d.ownerId = str(dj.ownerId);
    d.buildings = num(dj.buildings);
    d.mortgaged = bool(dj.mortgaged);
    s.deeds.set(key, d);
  }

  if (Array.isArray(j.feed)) {
    for (const fv of j.feed) {
      const fj = asObj(fv);
      const f = new FeedEntry();
      f.type = str(fj.type, 'ROOM_UPDATED') as EventType;
      f.ts = num(fj.ts);
      f.actorId = str(fj.actorId);
      f.targetId = str(fj.targetId);
      f.amount = num(fj.amount);
      f.tileIndex = num(fj.tileIndex, -1);
      s.feed.push(f);
    }
  }

  if (j.pendingPurchase) {
    const o = asObj(j.pendingPurchase);
    const pp = new PendingPurchase();
    pp.tileIndex = num(o.tileIndex);
    pp.playerId = str(o.playerId);
    s.pendingPurchase = pp;
  }
  if (j.pendingRaise) {
    const o = asObj(j.pendingRaise);
    const pr = new PendingRaise();
    pr.playerId = str(o.playerId);
    pr.amount = num(o.amount);
    pr.creditorId = str(o.creditorId);
    s.pendingRaise = pr;
  }
  if (j.pendingAuction) {
    const o = asObj(j.pendingAuction);
    const a = new SealedAuction();
    a.tileIndex = num(o.tileIndex);
    a.endsAt = num(o.endsAt);
    a.eligibleIds = new ArraySchema<string>(...strArr(o.eligibleIds));
    a.submittedIds = new ArraySchema<string>(...strArr(o.submittedIds));
    s.pendingAuction = a;
  }
  if (j.pendingVote) {
    const o = asObj(j.pendingVote);
    const v = new ContinueVote();
    v.endsAt = num(o.endsAt);
    for (const [k, val] of Object.entries(asObj(o.votes))) v.votes.set(k, String(val));
    s.pendingVote = v;
  }

  // server-only fields
  s.rngSeed = str(j.rngSeed);
  s.rngCursor = num(j.rngCursor);
  const decks = asObj(j.decks);
  s.decks = { govt_notice: strArr(decks.govt_notice), govt_grant: strArr(decks.govt_grant) };
  s.turnDoubles = num(j.turnDoubles);
  s.extraTurnPending = bool(j.extraTurnPending);
  return s;
}
