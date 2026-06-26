/**
 * engine/hydrate.test.ts
 * Snapshot rehydration round-trip (resume-after-restart, TECH_SPEC §9 Phase 2).
 * Serialize a live mid-game state the same way GameRoom.serializeState does,
 * then hydrateState() it back and assert the schema instance matches.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { GameConfigKnobs } from '../shared/types';
import { GameState, PendingPurchase, PendingRaise } from '../state/schema';
import { createInitialState, startGame, hydrateState, type SeatInput } from './state';

const KNOBS: GameConfigKnobs = {
  maxRounds: 20,
  countryId: 'india',
  startingCash: 1500,
  themeId: 'default',
};

const SEATS: SeatInput[] = [
  { id: 'p1', name: 'Alice', color: 'red', isHost: true },
  { id: 'p2', name: 'Bob', color: 'blue' },
  { id: 'p3', name: 'Cara', color: 'green' },
];

// Mirror of GameRoom.serializeState (private): synced fields via toJSON +
// server-only fields. Kept in sync with that method.
function serialize(state: GameState): unknown {
  const s = state as unknown as { toJSON?: () => object };
  const base = typeof s.toJSON === 'function' ? s.toJSON() : {};
  return {
    ...base,
    rngSeed: state.rngSeed,
    rngCursor: state.rngCursor,
    decks: state.decks,
    turnDoubles: state.turnDoubles,
    awaitingRoll: state.awaitingRoll,
    rollAgain: state.rollAgain,
    extraTurnPending: state.extraTurnPending,
  };
}

function midGameState(): GameState {
  const s = createInitialState({ code: 'AB12', config: KNOBS, seats: SEATS, rngSeed: 'seed-1' });
  startGame(s);
  // simulate some play: move/charge a player, own + build a deed, mortgage one
  const alice = s.players.get('p1')!;
  alice.cash = 1180;
  alice.position = 5;
  alice.clearanceCards = 1;
  const bob = s.players.get('p2')!;
  bob.cash = 1650;
  bob.position = 12;
  const d1 = s.deeds.get('1')!;
  d1.ownerId = 'p1';
  d1.buildings = 2;
  const d3 = s.deeds.get('3')!;
  d3.ownerId = 'p2';
  d3.mortgaged = true;
  s.rngCursor = 7;
  s.turnDoubles = 1;
  s.decks.govt_notice = s.decks.govt_notice.slice(1); // a card was drawn
  return s;
}

describe('hydrateState (snapshot rehydration)', () => {
  it('round-trips identity, config, phase and turn fields', () => {
    const s = midGameState();
    const r = hydrateState(serialize(s));
    assert.equal(r.code, 'AB12');
    assert.equal(r.countryId, 'india');
    assert.equal(r.startingCash, 1500);
    assert.equal(r.maxRounds, 20);
    assert.equal(r.phase, 'playing');
    assert.equal(r.round, s.round);
    assert.equal(r.turnIndex, s.turnIndex);
    assert.equal(r.roundAnchor, s.roundAnchor);
    assert.deepEqual([...r.turnOrder], [...s.turnOrder]);
    assert.equal(r.awaitingRoll, s.awaitingRoll);
  });

  it('round-trips players (cash, position, flags)', () => {
    const s = midGameState();
    const r = hydrateState(serialize(s));
    assert.equal(r.players.size, 3);
    const a = r.players.get('p1')!;
    assert.equal(a.name, 'Alice');
    assert.equal(a.color, 'red');
    assert.equal(a.isHost, true);
    assert.equal(a.cash, 1180);
    assert.equal(a.position, 5);
    assert.equal(a.clearanceCards, 1);
    assert.equal(r.players.get('p2')!.cash, 1650);
  });

  it('round-trips deeds (ownership, buildings, mortgage)', () => {
    const s = midGameState();
    const r = hydrateState(serialize(s));
    assert.equal(r.deeds.get('1')!.ownerId, 'p1');
    assert.equal(r.deeds.get('1')!.buildings, 2);
    assert.equal(r.deeds.get('3')!.ownerId, 'p2');
    assert.equal(r.deeds.get('3')!.mortgaged, true);
    // unowned deed stays bank-owned
    assert.equal(r.deeds.get('5')!.ownerId, '');
  });

  it('round-trips server-only fields (rng, decks, flags)', () => {
    const s = midGameState();
    const r = hydrateState(serialize(s));
    assert.equal(r.rngSeed, 'seed-1');
    assert.equal(r.rngCursor, 7);
    assert.equal(r.turnDoubles, 1);
    assert.deepEqual(r.decks.govt_notice, s.decks.govt_notice);
    assert.deepEqual(r.decks.govt_grant, s.decks.govt_grant);
  });

  it('round-trips pending sub-states (purchase, raise)', () => {
    const s = midGameState();
    const pp = new PendingPurchase();
    pp.tileIndex = 9;
    pp.playerId = 'p3';
    s.pendingPurchase = pp;
    const pr = new PendingRaise();
    pr.playerId = 'p2';
    pr.amount = 340;
    pr.creditorId = 'p1';
    s.pendingRaise = pr;

    const r = hydrateState(serialize(s));
    assert.equal(r.pendingPurchase?.tileIndex, 9);
    assert.equal(r.pendingPurchase?.playerId, 'p3');
    assert.equal(r.pendingRaise?.amount, 340);
    assert.equal(r.pendingRaise?.creditorId, 'p1');
  });

  it('tolerates an empty/garbage snapshot without throwing', () => {
    const r = hydrateState(undefined);
    assert.ok(r instanceof GameState);
    assert.equal(r.phase, 'lobby');
    assert.equal(r.players.size, 0);
  });
});
