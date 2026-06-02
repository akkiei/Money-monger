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
import { GAME_CONFIG } from '../config/config';
import { generateRoomCode, isValidRoomCode } from '../shared/codes';
import type { Command, CommandPayloads, ErrorCode } from '../shared/types';
import { GameState } from '../state/schema';
import {
  activePlayerId,
  createInitialState,
  createPlayer,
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
import { allBidsIn, fold, resolveAuction, submitBid } from '../engine/auction';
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
}

export class GameRoom extends Room<GameState> {
  private seen = new Map<string, Set<string>>(); // sessionId → handled requestIds
  private playerOf = new Map<string, string>(); // sessionId → playerId
  private tokens = new Map<string, string>(); // playerId → secret reconnect token

  onCreate(options: JoinOptions = {}): void {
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

  onJoin(client: Client, options: JoinOptions = {}): void {
    const playerId = options.playerId ?? client.sessionId;
    const existing = this.state.players.get(playerId);

    // ── Rejoin: an existing seat (app reopen / new socket) ──
    if (existing) {
      // Once the game has started, the secret token is required to reclaim a seat.
      if (this.state.phase !== 'lobby' && options.reconnectToken !== this.tokens.get(playerId)) {
        throw new Error('BAD_TOKEN');
      }
      this.playerOf.set(client.sessionId, playerId);
      if (!this.seen.has(client.sessionId)) this.seen.set(client.sessionId, new Set());
      existing.connection = 'online';
      client.send('JOINED', {
        playerId,
        code: this.state.code,
        reconnectToken: this.tokens.get(playerId),
      });
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'online' });
      return;
    }

    // ── New seat: lobby only ──
    if (this.state.phase !== 'lobby') throw new Error('ALREADY_STARTED');

    const isHost = this.state.players.size === 0;
    this.state.players.set(
      playerId,
      createPlayer(
        { id: playerId, name: options.name ?? 'Player', color: '', isHost },
        this.state.startingCash,
      ),
    );
    this.playerOf.set(client.sessionId, playerId);
    this.seen.set(client.sessionId, new Set());

    // Issue the secret per-game reconnect token; the client persists it as part
    // of the active-game pointer { code, playerId, reconnectToken }.
    const token = randomUUID();
    this.tokens.set(playerId, token);
    client.send('JOINED', { playerId, code: this.state.code, reconnectToken: token });
    this.broadcast('PLAYER_JOINED', { playerId, name: options.name ?? 'Player' });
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

    // Finished or a deliberate leave: just mark offline (seat persists for records).
    if (this.state.phase === 'game_over' || consented) {
      p.connection = 'offline';
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'offline' });
      return;
    }

    // Unexpected drop mid-game: hold the seat through a grace window.
    p.connection = 'reconnecting';
    this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'reconnecting' });
    try {
      await this.allowReconnection(client, GAME_CONFIG.DISCONNECT_GRACE_S);
      this.playerOf.set(client.sessionId, playerId);
      p.connection = 'online';
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'online' });
    } catch {
      p.connection = 'offline'; // AI takeover lands in a later chunk
      this.broadcast('PLAYER_PRESENCE', { playerId, connection: 'offline' });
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
    });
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
        return;
      }

      case 'BUY':
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, decideBuy(s), cmd.requestId);
      case 'PASS':
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, decidePass(s), cmd.requestId);

      case 'BID': {
        const r = submitBid(s, pid, pl<'BID'>().amount);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('AUCTION_BID', { playerId: pid });
        this.maybeResolveAuction();
        return;
      }
      case 'FOLD': {
        const r = fold(s, pid);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('AUCTION_BID', { playerId: pid });
        this.maybeResolveAuction();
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

      case 'RESOLVE_AUDIT':
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        return this.report(client, resolveAudit(s, pid, pl<'RESOLVE_AUDIT'>().choice), cmd.requestId);

      case 'END_TURN': {
        if (!this.isActive(pid)) return this.err(client, 'NOT_YOUR_TURN', cmd.requestId);
        const r = endTurn(s);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('TURN_CHANGED', { playerId: activePlayerId(s), turnEndsAt: s.turnEndsAt });
        this.afterTurnBoundary();
        return;
      }

      case 'VOTE_CONTINUE': {
        const r = castVote(s, pid, pl<'VOTE_CONTINUE'>().choice);
        if (!r.ok) return this.err(client, r.error, cmd.requestId);
        this.broadcast('VOTE_UPDATED', {
          votes: Object.fromEntries(s.pendingVote?.votes ?? []),
        });
        if (s.pendingVote && activePlayers(s).every((id) => s.pendingVote!.votes.has(id))) {
          this.resolveVoteAndContinue();
        }
        return;
      }

      default:
        return this.err(client, 'BAD_REQUEST', cmd.requestId);
    }
  }

  private maybeResolveAuction(): void {
    if (!allBidsIn(this.state)) return;
    this.broadcast('AUCTION_WON', resolveAuction(this.state));
  }

  // After a turn ends or a bankruptcy: last-standing / round-limit check.
  private afterTurnBoundary(): void {
    const progress = checkProgress(this.state);
    if (progress === 'vote') {
      startContinueVote(this.state);
      this.broadcast('VOTE_STARTED', { endsAt: this.state.pendingVote?.endsAt ?? 0 });
    } else if (progress) {
      this.broadcast('GAME_OVER', progress);
    }
  }

  private resolveVoteAndContinue(): void {
    const result = resolveVote(this.state);
    this.broadcast('VOTE_RESULT', { outcome: result ? 'end' : 'continue' });
    if (result) this.broadcast('GAME_OVER', result);
  }

  private report(client: Client, r: ActionResult, requestId?: string): void {
    if (!r.ok) this.err(client, r.error, requestId);
  }

  private err(client: Client, code: ErrorCode, requestId?: string): void {
    client.send('ERROR', { code, requestId });
  }
}
