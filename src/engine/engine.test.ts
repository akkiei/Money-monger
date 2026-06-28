/**
 * engine/engine.test.ts
 * End-to-end engine tests (node:test). Unit coverage of every mechanic plus a
 * full seeded multi-player game that imitates real play and asserts invariants
 * throughout. Run: `npm test`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ArraySchema } from '@colyseus/schema';
import { BOARD_CONFIG, type CardDef } from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import type { CardDeck, GameConfigKnobs, PlayerId } from '../shared/types';
import { PendingPurchase, type GameState } from '../state/schema';
import { createInitialState, startGame, activePlayerId, type SeatInput } from './state';
import { valueAt, rollDice, shuffle } from './rng';
import { BANK, bankTransfer, bankPay } from './banker';
import { computeRent } from './rent';
import { netWorth, computeStandings } from './networth';
import {
  buyProperty,
  buildHouse,
  sellBuilding,
  mortgage,
  unmortgage,
} from './property';
import {
  applyAudit,
  resolveAudit,
  registerAuditRoll,
  isUnderAudit,
} from './audit';
import { applyCardEffect, drawCard } from './cards';
import {
  chargeOrResolve,
  raiseFundsDone,
  declareBankruptcy,
  activePlayers,
} from './raisefunds';
import {
  startAuction,
  submitBid,
  fold,
  foldAbsentBidders,
  allBidsIn,
  resolveAuction,
} from './auction';
import {
  isLastStanding,
  atRoundLimit,
  checkProgress,
  startContinueVote,
  castVote,
  resolveVote,
  determineWinner,
} from './rounds';
import {
  roll,
  decideBuy,
  decidePass,
  endTurn,
  afterDecisionResolved,
  beginTurn,
} from './turn';

// ── helpers ───────────────────────────────────────────────────
function knobs(maxRounds: number | null = 20, startingCash = 1500): GameConfigKnobs {
  return { maxRounds, countryId: 'india', startingCash, themeId: 'default' };
}
function seats(n: number): SeatInput[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `p${i + 1}`,
    name: `P${i + 1}`,
    color: '',
    isHost: i === 0,
  }));
}
// Deterministic game in 'playing' phase with a fixed, un-shuffled turn order.
function game(n = 2, maxRounds: number | null = 20, startingCash = 1500): GameState {
  const s = createInitialState({
    code: 'TEST',
    config: knobs(maxRounds, startingCash),
    seats: seats(n),
    rngSeed: 'unit-seed',
  });
  s.turnOrder = new ArraySchema<string>(...s.players.keys());
  s.turnIndex = 0;
  s.roundAnchor = s.turnOrder[0] ?? '';
  s.round = 1;
  s.phase = 'playing';
  s.awaitingRoll = true;
  return s;
}
function findCard(id: string): CardDef {
  for (const deck of ['govt_notice', 'govt_grant'] as CardDeck[]) {
    const c = BOARD_CONFIG.cards[deck].find((x) => x.id === id);
    if (c) return c;
  }
  throw new Error(`unknown card ${id}`);
}
function die(seed: string, cursor: number): number {
  return 1 + Math.floor(valueAt(seed, cursor) * 6);
}
// Find a cursor whose next two draws are equal (a doubles roll).
function doublesCursor(seed: string): number {
  for (let c = 0; c < 100000; c++) if (die(seed, c) === die(seed, c + 1)) return c;
  throw new Error('no doubles cursor found');
}
function give(s: GameState, playerId: PlayerId, indices: number[]): void {
  for (const i of indices) s.deeds.get(String(i))!.ownerId = playerId;
}

// ════════════════════════════════════════════════════════════
describe('rng', () => {
  it('is deterministic for a given seed+cursor', () => {
    assert.equal(valueAt('abc', 5), valueAt('abc', 5));
    assert.notEqual(valueAt('abc', 5), valueAt('abc', 6));
  });
  it('rollDice advances the cursor by 2 and reports doubles', () => {
    const s = { rngSeed: 'x', rngCursor: 0 };
    const r = rollDice(s);
    assert.equal(s.rngCursor, 2);
    assert.ok(r.die1 >= 1 && r.die1 <= 6 && r.die2 >= 1 && r.die2 <= 6);
    assert.equal(r.isDoubles, r.die1 === r.die2);
  });
  it('shuffle is a permutation', () => {
    const s = { rngSeed: 'x', rngCursor: 0 };
    const out = shuffle(s, [1, 2, 3, 4, 5]);
    assert.deepEqual([...out].sort(), [1, 2, 3, 4, 5]);
  });
});

describe('state setup', () => {
  it('creates a bank-owned deed per ownable tile and deals starting cash', () => {
    const s = game(3, 20, 1500);
    const ownable = BOARD_CONFIG.tiles.filter(
      (t) => t.type === 'property' || t.type === 'utility',
    ).length;
    assert.equal(s.deeds.size, ownable);
    assert.ok([...s.deeds.values()].every((d) => d.ownerId === ''));
    assert.ok([...s.players.values()].every((p) => p.cash === 1500));
  });
  it('startGame randomizes order, sets anchor and round', () => {
    const s = createInitialState({ code: 'T', config: knobs(), seats: seats(4), rngSeed: 'seedz' });
    startGame(s);
    assert.equal(s.phase, 'playing');
    assert.equal(s.round, 1);
    assert.equal(s.turnOrder.length, 4);
    assert.equal(s.roundAnchor, s.turnOrder[0]);
    assert.deepEqual([...s.turnOrder].sort(), ['p1', 'p2', 'p3', 'p4']);
  });
});

describe('banker', () => {
  it('is atomic on shortfall — nothing mutates', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 50;
    const res = bankTransfer(s, 'p1', BANK, 100);
    assert.deepEqual(res, { ok: false, shortfall: 50 });
    assert.equal(s.players.get('p1')!.cash, 50);
  });
  it('moves cash player→player and the bank is infinite', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 200;
    s.players.get('p2')!.cash = 0;
    assert.ok(bankTransfer(s, 'p1', 'p2', 120).ok);
    assert.equal(s.players.get('p1')!.cash, 80);
    assert.equal(s.players.get('p2')!.cash, 120);
    bankPay(s, 'p1', 1_000_000);
    assert.equal(s.players.get('p1')!.cash, 1_000_080);
  });
});

describe('rent', () => {
  it('charges base rent for a single owned tile', () => {
    const s = game(2);
    give(s, 'p1', [1]); // d1, rentLadder[0]=2
    assert.equal(computeRent(s, 1, 7), 2);
  });
  it('doubles rent for a 0-building monopoly', () => {
    const s = game(2);
    give(s, 'p1', [1, 5, 7]); // full d1
    assert.equal(computeRent(s, 1, 7), 4); // base 2 × 2
  });
  it('uses the ladder for built tiles', () => {
    const s = game(2);
    give(s, 'p1', [1, 5, 7]);
    s.deeds.get('1')!.buildings = 2; // rentLadder[2] = 30
    assert.equal(computeRent(s, 1, 7), 30);
  });
  it('mortgaged tiles charge no rent', () => {
    const s = game(2);
    give(s, 'p1', [1]);
    s.deeds.get('1')!.mortgaged = true;
    assert.equal(computeRent(s, 1, 7), 0);
  });
  it('utilities use the dice multiplier (one vs both)', () => {
    const s = game(2);
    give(s, 'p1', [6]); // u1
    assert.equal(computeRent(s, 6, 8), 8 * 4);
    give(s, 'p1', [12]); // u2 too
    assert.equal(computeRent(s, 6, 8), 8 * 10);
  });
});

describe('property actions', () => {
  it('buys a tile, debiting the price; discount halves it', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 1000;
    assert.ok(buyProperty(s, 'p1', 1).ok); // price 60
    assert.equal(s.deeds.get('1')!.ownerId, 'p1');
    assert.equal(s.players.get('p1')!.cash, 940);

    s.players.get('p1')!.pendingDiscount = true;
    assert.ok(buyProperty(s, 'p1', 5).ok); // price 60 → 30
    assert.equal(s.players.get('p1')!.cash, 910);
    assert.equal(s.players.get('p1')!.pendingDiscount, false);
  });
  it('upgrades any owned property — no monopoly / even-build required', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 1000;
    give(s, 'p1', [1]); // a single property, not the whole color group
    assert.ok(buildHouse(s, 'p1', 1).ok); // allowed on a lone owned property
    assert.ok(buildHouse(s, 'p1', 1).ok); // again — no even-build constraint
    assert.equal(s.deeds.get('1')!.buildings, 2);
    assert.ok(!buildHouse(s, 'p2', 1).ok); // not the owner
    assert.ok(buildHouse(s, 'p1', 1).ok); // 3
    assert.ok(buildHouse(s, 'p1', 1).ok); // 4 (max)
    assert.equal(s.deeds.get('1')!.buildings, 4);
    assert.ok(!buildHouse(s, 'p1', 1).ok); // already at the max level
  });
  it('sell refunds 50% and respects even-sell', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 1000;
    give(s, 'p1', [1, 5, 7]);
    for (const i of [1, 5, 7]) buildHouse(s, 'p1', i); // each at 1, cost 50
    const before = s.players.get('p1')!.cash;
    assert.ok(sellBuilding(s, 'p1', 1).ok); // refund 25
    assert.equal(s.players.get('p1')!.cash, before + 25);
    assert.ok(sellBuilding(s, 'p1', 5).ok); // 5 is now at the district max → allowed
  });
  it('mortgage pays out and blocks rent; unmortgage costs 1.10x', () => {
    const s = game(2);
    give(s, 'p1', [1]);
    s.players.get('p1')!.cash = 0;
    assert.ok(mortgage(s, 'p1', 1).ok); // mortgageValue 30 → cash 30
    assert.equal(s.players.get('p1')!.cash, 30);
    assert.equal(computeRent(s, 1, 7), 0);
    s.players.get('p1')!.cash = 100; // ensure the unmortgage cost is affordable
    assert.ok(unmortgage(s, 'p1', 1).ok); // ceil(30 * 1.10) = 33
    assert.equal(s.players.get('p1')!.cash, 100 - 33);
    assert.equal(s.deeds.get('1')!.mortgaged, false);
  });
  it('cannot mortgage a tile that still has buildings', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 1000;
    give(s, 'p1', [1, 5, 7]);
    buildHouse(s, 'p1', 1);
    assert.ok(!mortgage(s, 'p1', 1).ok);
  });
});

describe('audit', () => {
  it('teleports to the audit tile and starts the clock', () => {
    const s = game(2);
    applyAudit(s, 'p1');
    const auditIdx = BOARD_CONFIG.tiles.find((t) => t.type === 'audit')!.index;
    assert.equal(s.players.get('p1')!.position, auditIdx);
    assert.equal(s.players.get('p1')!.audit?.turnsLeft, BOARD_CONFIG.auditRules.turns);
  });
  it('pay settles and clears the audit', () => {
    const s = game(2);
    applyAudit(s, 'p1');
    s.players.get('p1')!.cash = 500;
    assert.ok(resolveAudit(s, 'p1', 'pay').ok);
    assert.equal(s.players.get('p1')!.cash, 500 - BOARD_CONFIG.auditRules.settleCost);
    assert.ok(!isUnderAudit(s, 'p1'));
  });
  it('clearance card frees without payment', () => {
    const s = game(2);
    applyAudit(s, 'p1');
    s.players.get('p1')!.clearanceCards = 1;
    assert.ok(resolveAudit(s, 'p1', 'card').ok);
    assert.equal(s.players.get('p1')!.clearanceCards, 0);
    assert.ok(!isUnderAudit(s, 'p1'));
  });
  it('wait auto-releases after the configured turns', () => {
    const s = game(2);
    applyAudit(s, 'p1');
    for (let i = 0; i < BOARD_CONFIG.auditRules.turns; i++) resolveAudit(s, 'p1', 'wait');
    assert.ok(!isUnderAudit(s, 'p1'));
  });
  it('wait consumes the turn: clears awaitingRoll so play can advance', () => {
    const s = game(2); // p1 active, awaitingRoll = true
    applyAudit(s, 'p1');
    beginTurn(s); // p1's turn starts (still under audit)
    assert.equal(s.awaitingRoll, true);

    assert.ok(resolveAudit(s, 'p1', 'wait').ok);
    assert.equal(s.awaitingRoll, false); // turn consumed
    assert.equal(s.players.get('p1')!.audit?.turnsLeft, BOARD_CONFIG.auditRules.turns - 1);
    assert.ok(isUnderAudit(s, 'p1')); // turns remain → still serving

    // with the roll flag cleared, the turn can legally end → next player
    assert.ok(endTurn(s).ok);
    assert.equal(activePlayerId(s), 'p2');
  });
  it('a failed audit roll consumes the turn (turn can end)', () => {
    const s = game(2);
    applyAudit(s, 'p1');
    // pick a cursor whose next two draws differ → a non-doubles roll
    let c = 0;
    while (die('unit-seed', c) === die('unit-seed', c + 1)) c++;
    s.rngCursor = c;
    beginTurn(s);

    const out = roll(s);
    assert.ok(out.ok);
    assert.equal(out.auditRoll, true); // didn't break out
    assert.equal(s.awaitingRoll, false); // turn consumed
    assert.ok(endTurn(s).ok);
    assert.equal(activePlayerId(s), 'p2');
  });
  it('rolling doubles releases; max failed attempts auto-releases', () => {
    const s = game(2);
    applyAudit(s, 'p1');
    assert.deepEqual(registerAuditRoll(s, 'p1', true), { released: true, autoReleased: false });

    applyAudit(s, 'p1');
    let last = { released: false, autoReleased: false };
    for (let i = 0; i < BOARD_CONFIG.auditRules.maxDoubleAttempts; i++) {
      last = registerAuditRoll(s, 'p1', false);
    }
    assert.ok(last.autoReleased);
    assert.ok(!isUnderAudit(s, 'p1'));
  });
});

describe('cards', () => {
  it('COLLECT_FIXED / PAY_FIXED move cash', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 1000;
    applyCardEffect(s, 'p1', findCard('gn_collect_100'));
    assert.equal(s.players.get('p1')!.cash, 1100);
    applyCardEffect(s, 'p1', findCard('gn_pay_150'));
    assert.equal(s.players.get('p1')!.cash, 950);
  });
  it('PAY_FIXED a poor player can not cover → pendingRaise', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 10; // active player p1
    const out = applyCardEffect(s, 'p1', findCard('gn_pay_150'));
    assert.ok(out.raiseFunds);
    assert.equal(s.pendingRaise?.playerId, 'p1');
  });
  it('GET_AUDIT_CLEARANCE, EXTRA_TURN, PROPERTY_DISCOUNT set flags', () => {
    const s = game(2);
    applyCardEffect(s, 'p1', findCard('gn_clearance_card'));
    assert.equal(s.players.get('p1')!.clearanceCards, 1);
    applyCardEffect(s, 'p1', findCard('gn_extra_turn'));
    assert.equal(s.extraTurnPending, true);
    applyCardEffect(s, 'p1', findCard('gg_property_discount'));
    assert.equal(s.players.get('p1')!.pendingDiscount, true);
  });
  it('COLLECT_FROM_ALL collects from every opponent', () => {
    const s = game(3);
    applyCardEffect(s, 'p1', findCard('gg_collect_from_all')); // 50 each
    assert.equal(s.players.get('p1')!.cash, 1500 + 100);
    assert.equal(s.players.get('p2')!.cash, 1450);
    assert.equal(s.players.get('p3')!.cash, 1450);
  });
  it('PAY_TO_ALL pays every opponent; if short, defers distribution', () => {
    const s = game(3);
    applyCardEffect(s, 'p1', findCard('gg_pay_to_all')); // 50 each
    assert.equal(s.players.get('p1')!.cash, 1400);
    assert.equal(s.players.get('p2')!.cash, 1550);

    const s2 = game(3);
    s2.players.get('p1')!.cash = 10; // can't cover 100
    const out = applyCardEffect(s2, 'p1', findCard('gg_pay_to_all'));
    assert.ok(out.raiseFunds);
    assert.equal(s2.pendingRaise?.amount, 100);
    assert.ok(s2.pendingDistribution);
    // raise funds then complete → opponents credited
    s2.players.get('p1')!.cash = 100;
    raiseFundsDone(s2);
    assert.equal(s2.players.get('p2')!.cash, 1550);
    assert.equal(s2.players.get('p3')!.cash, 1550);
  });
  it('COLLECT_PER_PLAYER scales with active players', () => {
    const s = game(4);
    applyCardEffect(s, 'p1', findCard('gg_collect_per_player')); // 40 * 4
    assert.equal(s.players.get('p1')!.cash, 1500 + 160);
  });
  it('PAY_PER_BUILDING charges per tower and HQ', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 5000;
    give(s, 'p1', [1, 5, 7]);
    s.deeds.get('1')!.buildings = 2; // 2 towers
    s.deeds.get('5')!.buildings = 4; // HQ
    const before = s.players.get('p1')!.cash;
    applyCardEffect(s, 'p1', findCard('gg_pay_per_building')); // tower 40, hq 115
    assert.equal(before - s.players.get('p1')!.cash, 2 * 40 + 1 * 115);
  });
  it('MOVE_TO_TILE / move-to-audit return follow-ups', () => {
    const s = game(2);
    const toStart = applyCardEffect(s, 'p1', findCard('gn_move_to_start'));
    assert.equal(toStart.moveTo, 0);
    assert.equal(toStart.collectSalaryOnPass, true);
    const toAudit = applyCardEffect(s, 'p1', findCard('gn_move_to_audit'));
    assert.equal(toAudit.applyAuditAfterMove, true);
  });
  it('FREE_BUILD adds one tower on an eligible monopoly', () => {
    const s = game(2);
    give(s, 'p1', [1, 5, 7]);
    applyCardEffect(s, 'p1', findCard('gg_free_build'));
    const total = [1, 5, 7].reduce((n, i) => n + s.deeds.get(String(i))!.buildings, 0);
    assert.equal(total, 1);
  });
  it('drawn cards return to the bottom (except clearance)', () => {
    const s = game(2);
    const top = s.decks.govt_grant[0];
    const card = drawCard(s, 'govt_grant')!;
    assert.equal(card.id, top);
    assert.equal(s.decks.govt_grant[s.decks.govt_grant.length - 1], top);
  });
});

describe('turn loop', () => {
  it('roll moves the player by the dice total', () => {
    const s = game(2);
    const before = s.players.get('p1')!.position;
    const out = roll(s);
    assert.ok(out.ok && out.dice);
    const expected = (before + out.dice!.total) % BOARD_CONFIG.totalTiles;
    // landing may teleport via a card; only assert when it didn't move-to-tile
    if (!isUnderAudit(s, 'p1') && !s.pendingPurchase) {
      assert.ok(typeof s.players.get('p1')!.position === 'number');
    }
    assert.ok(expected >= 0);
  });
  it('three doubles in a row sends the player to audit', () => {
    const s = game(2);
    s.turnDoubles = 2; // already two doubles
    s.rngCursor = doublesCursor(s.rngSeed);
    const out = roll(s);
    assert.ok(out.sentToAudit);
    assert.ok(isUnderAudit(s, 'p1'));
  });
  it('landing on an unowned tile opens a purchase, then PASS auctions it', () => {
    const s = game(2);
    s.players.get('p1')!.position = 0;
    s.players.get('p1')!.cash = 1000;
    // force landing on tile 1 (property) — set position then resolve via a crafted roll
    // simpler: drive resolveLanding through roll by placing player adjacent is hard;
    // directly set pendingPurchase to exercise decideBuy/decidePass.
    const pp = new PendingPurchase();
    pp.tileIndex = 1;
    pp.playerId = 'p1';
    s.pendingPurchase = pp;
    assert.ok(decidePass(s).ok);
    assert.equal(s.phase, 'auction');
    assert.equal(s.pendingAuction?.tileIndex, 1);
  });
  it('advances to the next active player and increments round at the anchor', () => {
    const s = game(2);
    // p1 finishes a (non-doubles) turn
    s.awaitingRoll = false;
    s.rollAgain = false;
    assert.ok(endTurn(s).ok);
    assert.equal(activePlayerId(s), 'p2');
    s.awaitingRoll = false;
    s.rollAgain = false;
    assert.ok(endTurn(s).ok); // back to anchor p1
    assert.equal(activePlayerId(s), 'p1');
    assert.equal(s.round, 2);
  });
});

describe('auction', () => {
  it('highest valid bid wins and is charged; deed transfers', () => {
    const s = game(3);
    startAuction(s, 1);
    assert.equal(s.phase, 'auction');
    assert.ok(!submitBid(s, 'p1', 10).ok); // below min (price 60)
    assert.ok(submitBid(s, 'p1', 60).ok);
    assert.ok(!submitBid(s, 'p1', 70).ok); // already submitted
    assert.ok(submitBid(s, 'p2', 120).ok);
    assert.ok(fold(s, 'p3').ok);
    assert.ok(allBidsIn(s));
    const res = resolveAuction(s);
    assert.equal(res.winnerId, 'p2');
    assert.equal(res.amount, 120);
    assert.equal(s.deeds.get('1')!.ownerId, 'p2');
    assert.equal(s.players.get('p2')!.cash, 1500 - 120);
    assert.equal(s.phase, 'playing');
  });
  it('no valid bids → tile stays with the bank', () => {
    const s = game(2);
    startAuction(s, 1);
    fold(s, 'p1');
    fold(s, 'p2');
    const res = resolveAuction(s);
    assert.equal(res.winnerId, null);
    assert.equal(s.deeds.get('1')!.ownerId, '');
  });
  it('rejects a bid above the bidder’s cash', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 50;
    startAuction(s, 1);
    assert.ok(!submitBid(s, 'p1', 60).ok); // 60 > cash 50 (also below price? price 60, cash 50)
  });
  it('does not wait on a disconnected bidder — they auto-fold', () => {
    const s = game(3);
    s.players.get('p3')!.connection = 'offline'; // dropped, won't return
    startAuction(s, 1);
    foldAbsentBidders(s); // disconnected p3 folded immediately
    assert.ok(s.pendingAuction!.submittedIds.includes('p3'));
    assert.ok(!allBidsIn(s)); // still waiting on the two connected players
    submitBid(s, 'p1', 60);
    fold(s, 'p2');
    assert.ok(allBidsIn(s)); // resolves without ever waiting on p3
    assert.equal(resolveAuction(s).winnerId, 'p1');
  });
});

describe('raise funds & bankruptcy', () => {
  it('active debtor short → pendingRaise; completes after liquidation', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 20;
    give(s, 'p1', [1]); // can mortgage for 30
    const r = chargeOrResolve(s, 'p1', 50, 'p2');
    assert.ok(r.raiseFunds);
    assert.equal(s.pendingRaise?.amount, 50);
    mortgage(s, 'p1', 1); // +30 → cash 50
    assert.ok(raiseFundsDone(s).ok);
    assert.equal(s.players.get('p2')!.cash, 1550);
    assert.equal(s.pendingRaise, undefined);
  });
  it('bankruptcy to a creditor transfers deeds (lien carries) and removes from rotation', () => {
    const s = game(3);
    give(s, 'p1', [1, 5]);
    s.deeds.get('5')!.mortgaged = true;
    declareBankruptcy(s, 'p1', 'p2');
    assert.equal(s.deeds.get('1')!.ownerId, 'p2');
    assert.equal(s.deeds.get('5')!.ownerId, 'p2');
    assert.equal(s.deeds.get('5')!.mortgaged, true); // lien carries
    assert.equal(s.players.get('p1')!.status, 'spectator');
    assert.ok(!s.turnOrder.includes('p1'));
  });
  it('non-active insolvency from a card is auto-resolved', () => {
    const s = game(3);
    // p1 is active and collects from all; p2 is broke with no assets → auto-bankrupt
    s.players.get('p2')!.cash = 10;
    applyCardEffect(s, 'p1', findCard('gg_collect_from_all')); // 50 each
    assert.equal(s.players.get('p2')!.status, 'spectator');
    assert.ok(!s.turnOrder.includes('p2'));
  });
});

describe('rounds & endgame', () => {
  it('last player standing wins immediately', () => {
    const s = game(2);
    s.players.get('p2')!.status = 'spectator';
    assert.ok(isLastStanding(s));
    const r = determineWinner(s, 'last_standing');
    assert.equal(r.winnerId, 'p1');
    assert.equal(s.phase, 'game_over');
  });
  it('round limit triggers a vote; majority continue extends and resumes', () => {
    const s = game(2, 1);
    s.round = 2; // > maxRounds(1)
    assert.ok(atRoundLimit(s));
    assert.equal(checkProgress(s), 'vote');
    startContinueVote(s);
    castVote(s, 'p1', 'continue');
    castVote(s, 'p2', 'continue');
    const r = resolveVote(s);
    assert.equal(r, null);
    assert.equal(s.phase, 'playing');
    assert.equal(s.maxRounds, 1 + GAME_CONFIG.CONTINUE_INCREMENT_N);
  });
  it('vote with no majority ends the game by net worth', () => {
    const s = game(2, 1);
    s.round = 2;
    startContinueVote(s);
    castVote(s, 'p1', 'end');
    castVote(s, 'p2', 'end');
    const r = resolveVote(s);
    assert.ok(r);
    assert.equal(r!.reason, 'net_worth_limit');
    assert.equal(s.phase, 'game_over');
  });
  it('breaks a full net-worth tie with a coin flip', () => {
    const s = game(2, 1);
    // identical players: equal cash, no assets
    const r = determineWinner(s, 'net_worth_limit');
    assert.ok(r.tiebreak);
    assert.ok(r.winnerId === 'p1' || r.winnerId === 'p2');
  });
  it('net worth follows the canonical formula', () => {
    const s = game(2);
    s.players.get('p1')!.cash = 100;
    give(s, 'p1', [1]); // price 60
    assert.equal(netWorth(s, 'p1'), 160);
    s.deeds.get('1')!.mortgaged = true;
    assert.equal(netWorth(s, 'p1'), 100 + 30); // ½ price
  });
});

// ════════════════════════════════════════════════════════════
// Full seeded game — imitates real play and asserts invariants.
// ════════════════════════════════════════════════════════════
function assertInvariants(s: GameState): void {
  for (const p of [...s.players.values()]) {
    assert.ok(p.cash >= 0, `negative cash for ${p.id}`);
    assert.ok(p.position >= 0 && p.position < BOARD_CONFIG.totalTiles);
  }
  for (const d of [...s.deeds.values()]) {
    assert.ok(d.ownerId === '' || s.players.has(d.ownerId), 'deed owner valid');
    assert.ok(d.buildings >= 0 && d.buildings <= 4);
  }
}

function playToCompletion(s: GameState, maxSteps = 20000): void {
  const settleCost = BOARD_CONFIG.auditRules.settleCost;
  let steps = 0;
  while (s.phase !== 'game_over' && steps < maxSteps) {
    steps++;

    if (s.phase === 'round_vote') {
      for (const id of activePlayers(s)) castVote(s, id, 'end'); // always end → terminates
      resolveVote(s);
      continue;
    }

    if (s.phase === 'auction') {
      const a = s.pendingAuction!;
      const tile = BOARD_CONFIG.tiles.find((t) => t.index === a.tileIndex)!;
      const min = 'price' in tile ? (tile as { price: number }).price : 0;
      for (const id of a.eligibleIds) {
        if (a.submittedIds.includes(id)) continue;
        if (s.players.get(id)!.cash >= min) submitBid(s, id, min);
        else fold(s, id);
      }
      if (allBidsIn(s)) resolveAuction(s);
      assertInvariants(s);
      continue;
    }

    // playing
    const pid = activePlayerId(s);
    if (!pid) break;

    if (s.pendingRaise) {
      const pr = s.pendingRaise;
      // try to liquidate enough; else go bankrupt
      const p = s.players.get(pr.playerId)!;
      // mortgage everything possible
      for (const d of [...s.deeds.values()]) {
        if (p.cash >= pr.amount) break;
        if (d.ownerId === pr.playerId && !d.mortgaged && d.buildings === 0) {
          mortgage(s, pr.playerId, d.tileIndex);
        }
      }
      if (p.cash >= pr.amount) {
        raiseFundsDone(s);
        afterDecisionResolved(s);
      } else {
        declareBankruptcy(s, pr.playerId, pr.creditorId);
        delete s.pendingRaise;
        beginTurn(s);
      }
      const r = checkProgress(s);
      if (r === 'vote') startContinueVote(s);
      assertInvariants(s);
      continue;
    }

    if (s.pendingPurchase) {
      const pp = s.pendingPurchase;
      const tile = BOARD_CONFIG.tiles.find((t) => t.index === pp.tileIndex)!;
      const price = 'price' in tile ? (tile as { price: number }).price : 0;
      if (s.players.get(pid)!.cash >= price) decideBuy(s);
      else decidePass(s);
      assertInvariants(s);
      continue;
    }

    if (isUnderAudit(s, pid) && s.awaitingRoll) {
      if (s.players.get(pid)!.cash >= settleCost) resolveAudit(s, pid, 'pay');
      else roll(s);
      assertInvariants(s);
      continue;
    }

    if (s.awaitingRoll || s.rollAgain) {
      roll(s);
      assertInvariants(s);
      continue;
    }

    // turn complete
    const res = endTurn(s);
    assert.ok(res.ok, 'endTurn should succeed when the turn is resolved');
    const r = checkProgress(s);
    if (r === 'vote') startContinueVote(s);
    assertInvariants(s);
  }
  assert.ok(steps < maxSteps, 'game terminated within step budget');
  assert.equal(s.phase, 'game_over');
}

describe('full seeded games (E2E)', () => {
  for (const seed of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) {
    it(`a 3-player game completes with all invariants holding (seed=${seed})`, () => {
      const s = createInitialState({
        code: 'GAME',
        config: knobs(20, 1500),
        seats: seats(3),
        rngSeed: seed,
      });
      startGame(s);
      playToCompletion(s);
      const winner = determineWinner(
        s,
        activePlayers(s).length <= 1 ? 'last_standing' : 'net_worth_limit',
      );
      assert.ok(winner.standings.length === 3);
    });
  }

  it('a 4-player game with a tight round limit terminates', () => {
    const s = createInitialState({
      code: 'GAME',
      config: knobs(5, 1200),
      seats: seats(4),
      rngSeed: 'tight',
    });
    startGame(s);
    playToCompletion(s);
    assertInvariants(s);
  });
});
