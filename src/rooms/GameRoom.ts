/**
 * rooms/GameRoom.ts
 * The authoritative Colyseus room — the single-writer command loop
 * (TECH_SPEC §6, Phase 2). Colyseus serializes onMessage per room, so commands
 * are processed serially. Each handler: dedupe → guard → call the engine →
 * broadcast the ephemeral events that schema delta-sync can't convey.
 *
 * State changes (cash, deeds, positions, phase, pending*) reach clients
 * automatically via @colyseus/schema deltas — we only broadcast dice/move/
 * auction-reveal for animation. DB snapshots + turn/auction timers land in
 * Phase 3 alongside the lobby + reconnection work.
 */
import { randomUUID } from 'crypto';
import { Client, Room } from 'colyseus';
import { BOARD_CONFIG } from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import { supabase } from '../lib/supabase';
import * as db from '../lib/persistence';
import { generateRoomCode, isValidRoomCode } from '../shared/codes';
import type { Command, CommandPayloads, ErrorCode } from '../shared/types';
import { GameState } from '../state/schema';
import {
  activePlayerId,
  createInitialState,
  createPlayer,
  hydrateState,
  pickColor,
  PLAYER_COLORS,
  startGame,
} from '../engine/state';
import {
  afterDecisionResolved,
  beginTurn,
  decideBuy,
  decidePass,
  endTurn,
  roll,
} from '../engine/turn';
import { buildHouse, mortgage, sellBuilding, unmortgage } from '../engine/property';
import { resolveAudit } from '../engine/audit';
import { allBidsIn, fold, foldAbsentBidders, resolveAuction, submitBid } from '../engine/auction';
import {
  activePlayers,
  declareBankruptcyCommand,
  raiseFundsDone,
} from '../engine/raisefunds';
import {
  castVote,
  checkProgress,
  resolveVote,
  startContinueVote,
} from '../engine/rounds';
import type { ActionResult } from '../engine/result';

interface JoinOptions {
  playerId?: string;
  name?: string;
  isHost?: boolean;
  reconnectToken?: string;
  code?: string;
  countryId?: string;
  startingCash?: number;
  themeId?: string;
  maxRounds?: number | null;
  seed?: string;
  token?: string; // Supabase access token (verified in onAuth)
  persist?: boolean; // default true; tests pass false to stay DB-free
  // timer overrides (ms) — tests use small values to exercise auto-play fast
  turnTimeoutMs?: number;
  auctionMs?: number;
  voteMs?: number;
  autoMs?: number;
  graceS?: number; // reconnection grace (seconds); tests shrink it
}

export class GameRoom extends Room<GameState> {
  private seen = new Map<string, Set<string>>(); // sessionId → handled requestIds
  private playerOf = new Map<string, string>(); // sessionId → playerId
  private liveSession = new Map<string, string>(); // playerId → current live sessionId
  private tokens = new Map<string, string>(); // playerId → secret reconnect token
  private timer?: ReturnType<typeof setTimeout>;
  private turnTimeoutMs = GAME_CONFIG.TURN_TIMEOUT_S * 1000;
  private auctionMs = BOARD_CONFIG.auctionConfig.bidTimerSeconds * 1000;
  private voteMs = GAME_CONFIG.VOTE_DURATION_S * 1000;
  private autoMs = 250; // fast auto-play for offline/AI seats
  private graceS: number = GAME_CONFIG.DISCONNECT_GRACE_S;
  private persist = true;
  private dbRoomId: string | null = null;
  private roomRowReady?: Promise<string | null>;
  private startedAtMs = 0;
  private snapVersion = 0;

  async onAuth(_client: Client, options: JoinOptions): Promise<unknown> {
    if (options?.token) {
      const { data, error } = await supabase.auth.getUser(options.token);
      if (error || !data.user) throw new Error('AUTHENTICATION');
      return { playerId: data.user.id };
    }
    return true;
  }

  async onCreate(options: JoinOptions = {}): Promise<void> {
    this.persist = options.persist !== false;
    if (options.turnTimeoutMs !== undefined) this.turnTimeoutMs = options.turnTimeoutMs;
    if (options.auctionMs !== undefined) this.auctionMs = options.auctionMs;
    if (options.voteMs !== undefined) this.voteMs = options.voteMs;
    if (options.autoMs !== undefined) this.autoMs = options.autoMs;
    if (options.graceS !== undefined) this.graceS = options.graceS;

    // Resume-after-restart: if this room is being created for a code that still
    // has an in-progress game persisted, rehydrate from the latest snapshot
    // instead of starting a fresh lobby.
    if (this.persist && options.code && isValidRoomCode(options.code)) {
      const resumed = await this.tryRehydrate(options.code);
      if (resumed) {
        this.registerHandlers();
        console.log(`[GameRoom] resumed — code ${this.state.code} (phase ${this.state.phase})`);
        return;
      }
    }

    this.setState(
      createInitialState({
        code:
          options.code && isValidRoomCode(options.code)
            ? options.code
            : generateRoomCode(),
        config: {
          maxRounds: options.maxRounds ?? GAME_CONFIG.DEFAULT_MAX_ROUNDS,
          countryId: options.countryId ?? 'india',
          startingCash: options.startingCash ?? GAME_CONFIG.STARTING_CASH,
          themeId: options.themeId ?? 'default',
        },
        seats: [],
        rngSeed: options.seed ?? this.roomId,
      }),
    );
    this.registerHandlers();
    console.log(`[GameRoom] created — code ${this.state.code}`);
  }

  // Look up a still-'playing' room with this code and rehydrate its latest
  // snapshot. Returns false (→ fresh lobby) when there's nothing to resume.
  private async tryRehydrate(code: string): Promise<boolean> {
    const room = await db.findResumableRoom(code);
    if (!room) return false;
    const snap = await db.loadLatestSnapshot(room.id);
    if (!snap?.state) return false;

    const state = hydrateState(snap.state);
    // Only resume an active game; never a lobby or a finished one.
    if (state.phase === 'lobby' || state.phase === 'game_over') return false;

    // Everyone is disconnected from this fresh room instance until they rejoin;
    // timers arm on the first onJoin (active human → full timeout; else AI plays).
    for (const p of state.players.values()) p.connection = 'offline';

    this.setState(state);
    this.dbRoomId = room.id;
    this.roomRowReady = Promise.resolve(room.id); // don't insert a duplicate rooms row
    this.snapVersion = snap.version;
    this.startedAtMs = Date.now(); // duration measured from resume (best-effort)
    this.tokens = await db.loadSeatTokens(room.id); // restore reconnect-token auth
    return true;
  }

  onJoin(client: Client, options: JoinOptions = {}): void {
    const authed = (client.auth as { playerId?: string } | undefined)?.playerId;
    let playerId = authed ?? options.playerId ?? client.sessionId;

    // Reconnect by secret token: if the caller presents a saved seat's token and
    // it matches, trust it to resolve the seat — even when the anonymous identity
    // (authed uid) drifted across a reload, or after a restart+rehydrate. The
    // token IS the ownership credential, so this is the authoritative match.
    if (
      options.playerId &&
      options.reconnectToken &&
      this.tokens.get(options.playerId) === options.reconnectToken
    ) {
      playerId = options.playerId;
    }

    const existing = this.state.players.get(playerId);

    // ── Rejoin: an existing seat (app reopen / new socket) ──
    if (existing) {
      // Once the game has started, the secret token is required to reclaim a seat.
      if (this.state.phase !== 'lobby' && options.reconnectToken !== this.tokens.get(playerId)) {
        throw new Error('BAD_TOKEN');
      }
      this.playerOf.set(client.sessionId, playerId);
      this.liveSession.set(playerId, client.sessionId); // this socket now owns the seat
      if (!this.seen.has(client.sessionId)) this.seen.set(client.sessionId, new Set());
      existing.connection = 'online';
      existing.isAI = false; // a returning human reclaims the seat from AI
      client.send('JOINED', {
        playerId,
        code: this.state.code,
        reconnectToken: this.tokens.get(playerId),
      });
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'online' });
      this.scheduleTimers();
      return;
    }

    // ── New seat: lobby only ──
    if (this.state.phase !== 'lobby') throw new Error('ALREADY_STARTED');
    // Cap seats at the palette size so every player gets a unique color.
    if (this.state.players.size >= PLAYER_COLORS.length) throw new Error('ROOM_FULL');

    // Names must be unique within a game (case-insensitive, trimmed) so players
    // stay distinguishable on the board and in the activity feed. Only new seats
    // are checked — a rejoin keeps its original name.
    const name = (options.name ?? 'Player').trim() || 'Player';
    const nameTaken = [...this.state.players.values()].some(
      (p) => p.name.trim().toLowerCase() === name.toLowerCase(),
    );
    if (nameTaken) throw new Error('NAME_TAKEN');

    const isHost = this.state.players.size === 0;
    const color = pickColor([...this.state.players.values()].map((p) => p.color));
    this.state.players.set(
      playerId,
      createPlayer({ id: playerId, name, color, isHost }, this.state.startingCash),
    );
    this.playerOf.set(client.sessionId, playerId);
    this.liveSession.set(playerId, client.sessionId);
    this.seen.set(client.sessionId, new Set());

    // Issue the secret per-game reconnect token; the client persists it as part
    // of the active-game pointer { code, playerId, reconnectToken }.
    const token = randomUUID();
    this.tokens.set(playerId, token);
    client.send('JOINED', { playerId, code: this.state.code, reconnectToken: token });
    this.broadcast('PLAYER_JOINED', { playerId, name });

    if (this.persist) {
      const seat = this.state.players.size;
      void this.persistSeat(playerId, name, seat, token);
    }
  }

  async onLeave(client: Client, consented: boolean): Promise<void> {
    const playerId = this.playerOf.get(client.sessionId);
    if (!playerId) return;
    this.playerOf.delete(client.sessionId);
    const p = this.state.players.get(playerId);
    if (!p) return;

    // Lobby: free the seat; migrate host if needed.
    if (this.state.phase === 'lobby') {
      this.state.players.delete(playerId);
      this.tokens.delete(playerId);
      if (p.isHost) {
        const next = this.state.players.values().next().value;
        if (next) next.isHost = true;
      }
      this.broadcast('PLAYER_LEFT', { playerId });
      return;
    }

    // Finished or a deliberate leave: mark offline (seat persists for records).
    if (this.state.phase === 'game_over' || consented) {
      p.connection = 'offline';
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'offline' });
      this.settleAbsent(); // nothing waits on them (turn auto-plays, auction/vote settle)
      return;
    }

    // Unexpected drop mid-game: hold the seat through a grace window. The game
    // still doesn't wait on them — turn auto-plays and any pending auction/vote
    // settles immediately; the seat is just kept reclaimable until grace ends.
    p.connection = 'reconnecting';
    this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'reconnecting' });
    this.settleAbsent();
    try {
      await this.allowReconnection(client, this.graceS);
      // Colyseus-native reconnect of THIS socket (rare; the app rejoins via a
      // fresh join). Only adopt it if a newer socket hasn't already taken over.
      if (this.liveSession.get(playerId) !== client.sessionId) return;
      this.playerOf.set(client.sessionId, playerId);
      p.connection = 'online';
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'online' });
      this.scheduleTimers(); // back online → restore the full turn timer
    } catch {
      // Grace expired. If the player already reconnected via a new socket (the
      // app's resume path), this stale expiry must NOT knock them offline.
      if (this.liveSession.get(playerId) !== client.sessionId) return;
      p.connection = 'offline';
      p.isAI = true;
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'offline' });
      this.settleAbsent();
    }
  }

  // ── command dispatch ────────────────────────────────────────
  private registerHandlers(): void {
    this.onMessage('*', (client, type, message) => {
      const cmd = { type, ...(message as object) } as Command;
      const sid = client.sessionId;
      const pid = this.playerOf.get(sid);
      if (!pid) return this.err(client, 'BAD_REQUEST', cmd.requestId);

      const handled = this.seen.get(sid)!;
      if (cmd.requestId && handled.has(cmd.requestId)) return; // idempotency
      if (cmd.requestId) handled.add(cmd.requestId);

      this.dispatch(client, pid, cmd);
      this.flushEvents();
      this.scheduleTimers();
    });
  }

  // Broadcast (and clear) the events the engine queued during a command.
  private flushEvents(): void {
    const q = this.state.pendingEvents;
    for (const e of q) this.broadcast(e.type, e.payload);
    q.length = 0;
  }

  private isActive(pid: string): boolean {
    return activePlayerId(this.state) === pid;
  }

  private dispatch(client: Client, pid: string, cmd: Command): void {
    const s = this.state;
    const pl = <T extends Command['type']>() => cmd.payload as CommandPayloads[T];

    switch (cmd.type) {
      case 'SET_CONFIG': {
        if (s.phase !== 'lobby' || !s.players.get(pid)?.isHost) {
          return this.err(client, 'NOT_HOST', cmd.requestId);
        }
        const c = pl<'SET_CONFIG'>();
        s.maxRounds = c.maxRounds ?? -1;
        s.countryId = c.countryId;
        s.startingCash = c.startingCash;
        s.themeId = c.themeId;
        for (const player of s.players.values()) player.cash = c.startingCash;
        return;
      }

      case 'SET_COLOR': {
        if (s.phase !== 'lobby') return this.err(client, 'ILLEGAL_ACTION', cmd.requestId);
        const { color } = pl<'SET_COLOR'>();
        const taken = [...s.players.values()].some((p) => p.id !== pid && p.color === color);
        if (taken) return this.err(client, 'COLOR_TAKEN', cmd.requestId);
        s.players.get(pid)!.color = color;
        return;
      }

      case 'START_GAME': {
        if (!s.players.get(pid)?.isHost) return this.err(client, 'NOT_HOST', cmd.requestId);
        if (s.players.size < GAME_CONFIG.MIN_PLAYERS_TO_START) {
          return this.err(client, 'TOO_FEW_PLAYERS', cmd.requestId);
        }
        startGame(s);
        this.broadcast('GAME_STARTED', { turnOrder: [...s.turnOrder] });
        this.startedAtMs = Date.now();
        if (this.persist && this.dbRoomId) void db.setRoomStatus(this.dbRoomId, 'playing');
        this.snapshot();
        return;
      }

      case 'ROLL': {
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        const out = roll(s);
        if (!out.ok) return this.err(client, out.error!, cmd.requestId);
        this.broadcast('ROLL_RESULT', { playerId: pid, ...out.dice });
        if (out.path) {
          this.broadcast('MOVE', { playerId: pid, path: out.path, passedStart: out.passedStart });
        }
        // A rolled-under-audit attempt that didn't free the player (no move)
        // consumes the turn → pass play on.
        if (out.auditRoll) this.advanceTurnNow();
        return;
      }

      case 'BUY':
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, decideBuy(s), cmd.requestId);
      case 'PASS': {
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        const r = decidePass(s);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.settleAuction(); // drop absent bidders right away
        return;
      }

      case 'BID': {
        const r = submitBid(s, pid, pl<'BID'>().amount);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('AUCTION_BID', { playerId: pid });
        this.settleAuction();
        return;
      }
      case 'FOLD': {
        const r = fold(s, pid);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('AUCTION_BID', { playerId: pid });
        this.settleAuction();
        return;
      }

      case 'BUILD':
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, buildHouse(s, pid, pl<'BUILD'>().tileIndex), cmd.requestId);
      case 'SELL_BUILDING':
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, sellBuilding(s, pid, pl<'SELL_BUILDING'>().tileIndex), cmd.requestId);
      case 'MORTGAGE':
        if (!this.isActive(pid) && !s.pendingRaise) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, mortgage(s, pid, pl<'MORTGAGE'>().tileIndex), cmd.requestId);
      case 'UNMORTGAGE':
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, unmortgage(s, pid, pl<'UNMORTGAGE'>().tileIndex), cmd.requestId);

      case 'RAISE_FUNDS_DONE': {
        const r = raiseFundsDone(s);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        afterDecisionResolved(s);
        return;
      }
      case 'DECLARE_BANKRUPTCY': {
        const r = declareBankruptcyCommand(s);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('BANKRUPTCY', { playerId: pid, creditorId: null });
        beginTurn(s);
        this.afterTurnBoundary();
        return;
      }

      case 'RESOLVE_AUDIT': {
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        const choice = pl<'RESOLVE_AUDIT'>().choice;
        const r = resolveAudit(s, pid, choice);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        // Waiting it out consumes the turn → pass play on. Pay/card free the
        // player, who then rolls and moves on this same turn.
        if (choice === 'wait') this.advanceTurnNow();
        return;
      }

      case 'END_TURN': {
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        if (!this.advanceTurnNow()) return this.err(client, 'ILLEGAL_ACTION', cmd.requestId);
        return;
      }

      case 'VOTE_CONTINUE': {
        const r = castVote(s, pid, pl<'VOTE_CONTINUE'>().choice);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('VOTE_UPDATED', {
          votes: Object.fromEntries(s.pendingVote?.votes ?? []),
        });
        this.settleVote();
        return;
      }

      default:
        return this.err(client, 'BAD_REQUEST', cmd.requestId);
    }
  }

  // End the active player's turn and announce it. Returns false (no broadcast)
  // when the turn can't legally end yet (awaiting roll / pending decision).
  private advanceTurnNow(): boolean {
    if (!endTurn(this.state).ok) return false;
    this.broadcast('TURN_CHANGED', { playerId: activePlayerId(this.state), turnEndsAt: this.state.turnEndsAt });
    this.afterTurnBoundary();
    return true;
  }

  private maybeResolveAuction(): void {
    if (!allBidsIn(this.state)) return;
    this.broadcast('AUCTION_WON', resolveAuction(this.state));
  }

  // Auction never waits on dropped players: fold the disconnected, then resolve
  // once every remaining (connected) bidder is in.
  private settleAuction(): void {
    if (!this.state.pendingAuction) return;
    foldAbsentBidders(this.state);
    this.maybeResolveAuction();
  }

  // Continue-vote resolves as soon as every CONNECTED active player has voted —
  // absent players don't block (resolveVote counts a missing vote as 'end').
  private settleVote(): void {
    const s = this.state;
    if (!s.pendingVote) return;
    const present = activePlayers(s).filter((id) => s.players.get(id)?.connection === 'online');
    if (present.every((id) => s.pendingVote!.votes.has(id))) this.resolveVoteAndContinue();
  }

  // A player became unreachable (drop / grace expiry): make sure nothing is left
  // waiting on them — settle any pending auction/vote and re-arm turn timers.
  private settleAbsent(): void {
    this.settleAuction();
    this.settleVote();
    this.flushEvents();
    this.scheduleTimers();
  }

  // After a turn ends or a bankruptcy: last-standing / round-limit check.
  private afterTurnBoundary(): void {
    const progress = checkProgress(this.state);
    if (progress === 'vote') {
      startContinueVote(this.state);
      this.broadcast('VOTE_STARTED', { endsAt: this.state.pendingVote?.endsAt ?? 0 });
      this.settleVote(); // resolve at once if no connected players remain to vote
    } else if (progress) {
      this.broadcast('GAME_OVER', progress);
      this.finalize(progress.reason, progress.winnerId, progress.standings);
    } else {
      this.snapshot();
    }
  }

  private resolveVoteAndContinue(): void {
    const result = resolveVote(this.state);
    this.broadcast('VOTE_RESULT', { outcome: result ? 'end' : 'continue' });
    if (result) {
      this.broadcast('GAME_OVER', result);
      this.finalize(result.reason, result.winnerId, result.standings);
    }
  }

  // ── persistence (best-effort; never blocks gameplay) ────────
  private ensureRoomRow(hostId: string): Promise<string | null> {
    if (!this.roomRowReady) {
      this.roomRowReady = db
        .createRoomRow({
          code: this.state.code,
          hostId,
          themeId: this.state.themeId,
          countryId: this.state.countryId,
          config: {
            maxRounds: this.state.maxRounds < 0 ? null : this.state.maxRounds,
            countryId: this.state.countryId,
            startingCash: this.state.startingCash,
            themeId: this.state.themeId,
          },
          serverInstance: this.roomId,
        })
        .then((id) => {
          this.dbRoomId = id;
          return id;
        });
    }
    return this.roomRowReady;
  }

  private async persistSeat(
    playerId: string,
    name: string,
    seat: number,
    token: string,
  ): Promise<void> {
    await db.ensureProfile(playerId, name); // satisfy rooms.host_id / room_players.player_id FKs
    const rid = await this.ensureRoomRow(playerId); // host id captured on first call
    if (!rid) return;
    await db.upsertSeat({
      roomId: rid,
      playerId,
      seat,
      name,
      color: null,
      isAI: false,
      reconnectToken: token,
      status: 'active',
    });
  }

  // Snapshot incl. server-only fields (synced fields via toJSON).
  private serializeState(): unknown {
    const s = this.state as unknown as { toJSON?: () => object };
    const base = typeof s.toJSON === 'function' ? s.toJSON() : {};
    return {
      ...base,
      rngSeed: this.state.rngSeed,
      rngCursor: this.state.rngCursor,
      decks: this.state.decks,
      turnDoubles: this.state.turnDoubles,
      awaitingRoll: this.state.awaitingRoll,
      rollAgain: this.state.rollAgain,
      extraTurnPending: this.state.extraTurnPending,
    };
  }

  private snapshot(): void {
    if (!this.persist || !this.dbRoomId) return;
    void db.saveSnapshot(this.dbRoomId, ++this.snapVersion, this.serializeState());
  }

  private finalize(
    reason: string,
    winnerId: string | null,
    standings: import('../shared/types').StandingRow[],
  ): void {
    if (!this.persist || !this.dbRoomId) return;
    void db.setRoomStatus(this.dbRoomId, 'finished', new Date().toISOString());
    void db.writeMatch({
      roomId: this.dbRoomId,
      themeId: this.state.themeId,
      countryId: this.state.countryId,
      roundsPlayed: this.state.round,
      winReason: reason,
      winnerId,
      standings,
      durationSeconds: this.startedAtMs ? Math.floor((Date.now() - this.startedAtMs) / 1000) : 0,
    });
    this.snapshot();
  }

  private report(client: Client, r: ActionResult, requestId?: string): void {
    if (!r.ok) this.err(client, r.error, requestId);
  }

  private err(client: Client, code: ErrorCode, requestId?: string): void {
    client.send('ERROR', { code, requestId });
  }

  // ── timers & auto-play ──────────────────────────────────────
  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  // (Re)arm the timer for the current phase. Offline/AI active players auto-play
  // quickly (autoMs); online humans get the full turn timeout.
  private scheduleTimers(): void {
    this.clearTimer();
    const s = this.state;
    if (s.phase === 'playing') {
      const active = s.players.get(activePlayerId(s));
      const ms = active && (active.connection !== 'online' || active.isAI) ? this.autoMs : this.turnTimeoutMs;
      s.turnEndsAt = Date.now() + ms;
      this.timer = setTimeout(() => this.autoPlayStep(), ms);
    } else if (s.phase === 'auction' && s.pendingAuction) {
      s.pendingAuction.endsAt = Date.now() + this.auctionMs;
      this.timer = setTimeout(() => this.resolveAuctionTimeout(), this.auctionMs);
    } else if (s.phase === 'round_vote' && s.pendingVote) {
      s.pendingVote.endsAt = Date.now() + this.voteMs;
      this.timer = setTimeout(() => this.resolveVoteTimeout(), this.voteMs);
    }
  }

  // One safe-default action for the active player (turn timeout / AI / offline).
  private autoPlayStep(): void {
    const s = this.state;
    if (s.phase !== 'playing') return this.scheduleTimers();
    const pid = activePlayerId(s);
    const p = s.players.get(pid);
    if (!p) return this.scheduleTimers();

    // An online, non-AI seat reaching here means the human ran out of time —
    // tell clients so they can show "AI took <name>'s turn".
    if (p.connection === 'online' && !p.isAI) {
      this.broadcast('AUTO_PLAY', { playerId: pid });
    }

    if (s.pendingRaise) {
      const pr = s.pendingRaise;
      if (s.players.get(pr.playerId)!.cash >= pr.amount) {
        raiseFundsDone(s);
        afterDecisionResolved(s);
      } else {
        const d = [...s.deeds.values()].find(
          (x) => x.ownerId === pr.playerId && !x.mortgaged && x.buildings === 0,
        );
        if (d) mortgage(s, pr.playerId, d.tileIndex);
        else {
          declareBankruptcyCommand(s);
          this.broadcast('BANKRUPTCY', { playerId: pr.playerId, creditorId: null });
          beginTurn(s);
          this.afterTurnBoundary();
        }
      }
    } else if (s.pendingPurchase) {
      decidePass(s); // safe default: pass → auction
    } else if (p.audit && s.awaitingRoll) {
      resolveAudit(s, pid, 'wait'); // sit out → consumes the turn
      this.advanceTurnNow();
    } else if (s.awaitingRoll || s.rollAgain) {
      const out = roll(s);
      if (out.ok) {
        this.broadcast('ROLL_RESULT', { playerId: pid, ...out.dice });
        if (out.path) this.broadcast('MOVE', { playerId: pid, path: out.path, passedStart: out.passedStart });
        if (out.auditRoll) this.advanceTurnNow(); // failed/served audit roll consumes the turn
      }
    } else {
      this.advanceTurnNow();
    }
    this.flushEvents();
    this.scheduleTimers();
  }

  private resolveAuctionTimeout(): void {
    const s = this.state;
    if (s.phase !== 'auction' || !s.pendingAuction) return;
    for (const id of [...s.pendingAuction.eligibleIds]) {
      if (id && !s.pendingAuction.submittedIds.includes(id)) fold(s, id);
    }
    this.broadcast('AUCTION_WON', resolveAuction(s));
    this.scheduleTimers();
  }

  private resolveVoteTimeout(): void {
    if (this.state.phase !== 'round_vote') return;
    this.resolveVoteAndContinue();
    this.scheduleTimers();
  }

  onDispose(): void {
    this.clearTimer();
  }
}
