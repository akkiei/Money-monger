/**
 * rooms/GameRoom.test.ts
 * WS smoke test (Phase 2 acceptance): boots the real Colyseus server via
 * @colyseus/testing, connects scripted clients, and verifies the wiring —
 * lobby → start, out-of-turn rejection, and two clients playing a full game to
 * game_over. Game-logic correctness is covered exhaustively in engine.test.ts;
 * this proves the command routing / guards / state-sync layer.
 *
 * Wire format: a command message is { requestId, payload } for its type.
 * We read the authoritative SERVER state (room.state) to drive decisions, so we
 * only need each sent message processed — waitForNextMessage handles that.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { boot, type ColyseusTestServer } from '@colyseus/testing';
import { BOARD_CONFIG } from '../config/board.config';
import { activePlayerId } from '../engine/state';
import type { GameState } from '../state/schema';
import { GameRoom } from './GameRoom';

let colyseus: ColyseusTestServer;

before(async () => {
  colyseus = await boot({
    initializeGameServer: (gameServer) => {
      gameServer.define('game_room', GameRoom).filterBy(['code']);
    },
  });
});
after(async () => {
  await colyseus.shutdown();
});
beforeEach(async () => {
  await colyseus.cleanup();
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = (room: { waitForNextPatch(): Promise<void> }) =>
  Promise.race([room.waitForNextPatch(), delay(150)]);

function priceOf(tileIndex: number): number {
  const t = BOARD_CONFIG.tiles.find((x) => x.index === tileIndex);
  return t && (t.type === 'property' || t.type === 'utility') ? t.price : 0;
}

describe('GameRoom (WS)', () => {
  it('lobby: clients join, guest cannot start, host can', async () => {
    const room = await colyseus.createRoom<GameState>('game_room', { seed: 'lobby-1', persist: false });
    const c1 = await colyseus.connectTo(room, { playerId: 'p1', name: 'P1' });
    const c2 = await colyseus.connectTo(room, { playerId: 'p2', name: 'P2' });
    await settle(room);
    assert.equal(room.state.players.size, 2);
    assert.equal(room.state.players.get('p1')!.isHost, true);

    c2.send('START_GAME', { requestId: 'g1' }); // guest
    const err = await c2.waitForMessage('ERROR');
    assert.equal(err.code, 'NOT_HOST');
    assert.equal(room.state.phase as string, 'lobby');

    c1.send('START_GAME', { requestId: 'h1' }); // host
    await settle(room);
    assert.equal(room.state.phase as string, 'playing');
    assert.equal(room.state.turnOrder.length, 2);
  });

  it('rejects an out-of-turn ROLL', async () => {
    const room = await colyseus.createRoom<GameState>('game_room', { seed: 'guard-1', persist: false });
    const c1 = await colyseus.connectTo(room, { playerId: 'p1', name: 'P1' });
    const c2 = await colyseus.connectTo(room, { playerId: 'p2', name: 'P2' });
    await settle(room);
    c1.send('START_GAME', { requestId: 's1' });
    await settle(room);
    assert.equal(room.state.phase as string, 'playing');

    const idle = activePlayerId(room.state) === 'p1' ? c2 : c1;
    idle.send('ROLL', { requestId: 'x1' });
    const err = await idle.waitForMessage('ERROR');
    assert.equal(err.code, 'NOT_YOUR_TURN');
  });

  it('two clients play a full game to game_over', async () => {
    const room = await colyseus.createRoom<GameState>('game_room', {
      seed: 'full-1',
      maxRounds: 5,
      persist: false,
    });
    const c1 = await colyseus.connectTo(room, { playerId: 'p1', name: 'P1' });
    const c2 = await colyseus.connectTo(room, { playerId: 'p2', name: 'P2' });
    const client: Record<string, typeof c1> = { p1: c1, p2: c2 };
    await settle(room);

    let rc = 0;
    const send = (pid: string, type: string, payload: object = {}) =>
      client[pid].send(type, { requestId: `r${rc++}`, payload });
    const next = () => room.waitForNextMessage();

    c1.send('START_GAME', { requestId: 'start' });
    await settle(room);
    assert.equal(room.state.phase as string, 'playing');

    let steps = 0;
    while (room.state.phase !== 'game_over' && steps < 4000) {
      steps++;
      const st = room.state;

      // exactly one command per iteration → each await resolves on its processing
      if (st.phase === 'round_vote') {
        const pid = ['p1', 'p2'].find(
          (id) => st.players.get(id)?.status === 'active' && !st.pendingVote!.votes.has(id),
        );
        if (pid) send(pid, 'VOTE_CONTINUE', { choice: 'end' });
        await next();
        continue;
      }

      if (st.phase === 'auction') {
        const a = st.pendingAuction!;
        const pid = [...a.eligibleIds].find((id) => !a.submittedIds.includes(id!));
        if (pid) {
          const min = priceOf(a.tileIndex);
          if (st.players.get(pid)!.cash >= min) send(pid, 'BID', { amount: min });
          else send(pid, 'FOLD');
        }
        await next();
        continue;
      }

      const pid = activePlayerId(st);
      if (!pid) break;

      if (st.pendingRaise) {
        const pr = st.pendingRaise;
        if (st.players.get(pr.playerId)!.cash >= pr.amount) {
          send(pr.playerId, 'RAISE_FUNDS_DONE');
        } else {
          const d = [...st.deeds.values()].find(
            (x) => x.ownerId === pr.playerId && !x.mortgaged && x.buildings === 0,
          );
          if (d) send(pr.playerId, 'MORTGAGE', { tileIndex: d.tileIndex });
          else send(pr.playerId, 'DECLARE_BANKRUPTCY');
        }
        await next();
        continue;
      }

      if (st.pendingPurchase) {
        const price = priceOf(st.pendingPurchase.tileIndex);
        if (st.players.get(pid)!.cash >= price) send(pid, 'BUY');
        else send(pid, 'PASS');
        await next();
        continue;
      }

      const player = st.players.get(pid)!;
      if (player.audit && st.awaitingRoll) {
        if (player.cash >= BOARD_CONFIG.auditRules.settleCost) send(pid, 'RESOLVE_AUDIT', { choice: 'pay' });
        else send(pid, 'ROLL');
        await next();
        continue;
      }

      if (st.awaitingRoll || st.rollAgain) send(pid, 'ROLL');
      else send(pid, 'END_TURN');
      await next();
    }

    assert.ok(steps < 4000, 'game terminated within step budget');
    assert.equal(room.state.phase as string, 'game_over');
    for (const p of room.state.players.values()) assert.ok(p.cash >= 0);
  });

  it('filterBy routes a guest to the host room by code and issues a token', async () => {
    const host = await colyseus.sdk.create('game_room', { code: 'WXYZ', playerId: 'p1', name: 'P1', persist: false });
    const joined = await host.waitForMessage('JOINED');
    assert.equal(joined.code, 'WXYZ');
    assert.ok(typeof joined.reconnectToken === 'string' && joined.reconnectToken.length > 0);

    const guest = await colyseus.sdk.join('game_room', { code: 'WXYZ', playerId: 'p2', name: 'P2' });
    assert.equal(guest.roomId, host.roomId); // routed to the same room by code

    // an unknown code matches no room
    await assert.rejects(() => colyseus.sdk.join('game_room', { code: 'QRST' }));

    await guest.leave();
    await host.leave();
  });

  it('a dropped player rejoins with their token; a wrong token is rejected', async () => {
    const host = await colyseus.sdk.create('game_room', { code: 'RJON', playerId: 'p1', name: 'P1', persist: false });
    await host.waitForMessage('JOINED');
    const guest = await colyseus.sdk.join('game_room', { code: 'RJON', playerId: 'p2', name: 'P2' });
    const token2 = (await guest.waitForMessage('JOINED')).reconnectToken;

    host.send('START_GAME', { requestId: 's' });
    await delay(100);
    const server = colyseus.getRoomById(host.roomId) as { state: GameState };
    assert.equal(server.state.phase as string, 'playing');

    await guest.leave(); // deliberate drop → seat held, connection offline
    await delay(50);
    assert.equal(server.state.players.has('p2'), true);

    // wrong token cannot reclaim the seat
    await assert.rejects(() =>
      colyseus.sdk.join('game_room', { code: 'RJON', playerId: 'p2', reconnectToken: 'nope' }),
    );

    // the correct token rejoins and goes back online
    const rejoined = await colyseus.sdk.join('game_room', {
      code: 'RJON',
      playerId: 'p2',
      reconnectToken: token2,
    });
    assert.equal((await rejoined.waitForMessage('JOINED')).playerId, 'p2');
    await delay(50);
    assert.equal(server.state.players.get('p2')!.connection, 'online');

    await rejoined.leave();
    await host.leave();
  });

  it('a reconnected player is not knocked offline when the old grace window expires', async () => {
    // Mirrors a mid-game reload: an unconsented drop holds the seat via
    // allowReconnection; the app rejoins on a NEW socket. The stale grace
    // expiry must NOT flip the (already reconnected) player to offline/AI.
    const host = await colyseus.sdk.create('game_room', {
      code: 'GRAC', playerId: 'p1', name: 'P1', persist: false, graceS: 0.3,
    });
    await host.waitForMessage('JOINED');
    const guest = await colyseus.sdk.join('game_room', { code: 'GRAC', playerId: 'p2', name: 'P2' });
    const token2 = (await guest.waitForMessage('JOINED')).reconnectToken;
    host.send('START_GAME', { requestId: 's' });
    await delay(100);
    const server = colyseus.getRoomById(host.roomId) as { state: GameState };
    assert.equal(server.state.phase as string, 'playing');

    // unconsented drop → seat held for graceS, marked reconnecting
    await guest.leave(false);
    await delay(30);
    assert.equal(server.state.players.get('p2')!.connection, 'reconnecting');

    // reconnect promptly on a new socket with the token → back online
    const rejoined = await colyseus.sdk.join('game_room', { code: 'GRAC', playerId: 'p2', reconnectToken: token2 });
    await rejoined.waitForMessage('JOINED');
    await delay(20);
    assert.equal(server.state.players.get('p2')!.connection, 'online');

    // let the OLD grace window lapse — must stay online (not AI takeover)
    await delay(400);
    assert.equal(server.state.players.get('p2')!.connection, 'online');
    assert.equal(server.state.players.get('p2')!.isAI, false);

    await rejoined.leave();
    await host.leave();
  });

  it('auto-plays to game_over via timers when no one acts', async () => {
    const room = await colyseus.createRoom<GameState>('game_room', {
      seed: 'auto-1',
      maxRounds: 4,
      turnTimeoutMs: 5,
      auctionMs: 5,
      voteMs: 5,
      autoMs: 5,
      persist: false,
    });
    const c1 = await colyseus.connectTo(room, { playerId: 'p1', name: 'P1' });
    await colyseus.connectTo(room, { playerId: 'p2', name: 'P2' });
    await settle(room);

    c1.send('START_GAME', { requestId: 'start' });
    // send nothing else — server timers must drive the whole game
    let waited = 0;
    while (room.state.phase !== 'game_over' && waited < 8000) {
      await delay(100);
      waited += 100;
    }
    assert.equal(room.state.phase as string, 'game_over');
    for (const p of room.state.players.values()) assert.ok(p.cash >= 0);
  });
});
