/**
 * engine/rng.ts
 * Deterministic seeded PRNG. The server is the only source of randomness;
 * all dice, shuffles, and tie-breaks derive from (rngSeed, rngCursor) so a
 * match can be replayed exactly. Client dice animation is cosmetic.
 *
 * `valueAt` gives O(1) random access for a given cursor (no need to replay
 * the whole sequence), which keeps snapshot/rehydrate cheap.
 */

// FNV-1a hash of the seed string → uint32.
export function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Deterministic float in [0, 1) for a given (seed, cursor). SplitMix-style mix.
export function valueAt(seed: string, cursor: number): number {
  let t = (hashSeed(seed) + Math.imul(cursor, 0x9e3779b9)) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// Minimal RNG cursor carrier — GameState satisfies this.
export interface RngCursor {
  rngSeed: string;
  rngCursor: number;
}

// Draw the next float in [0, 1), advancing the cursor.
export function nextFloat(state: RngCursor): number {
  const v = valueAt(state.rngSeed, state.rngCursor);
  state.rngCursor += 1;
  return v;
}

// Integer in [min, max] inclusive.
export function nextInt(state: RngCursor, min: number, max: number): number {
  return min + Math.floor(nextFloat(state) * (max - min + 1));
}

export function rollDie(state: RngCursor): number {
  return nextInt(state, 1, 6);
}

export interface DiceRoll {
  die1: number;
  die2: number;
  total: number;
  isDoubles: boolean;
}

export function rollDice(state: RngCursor): DiceRoll {
  const die1 = rollDie(state);
  const die2 = rollDie(state);
  return { die1, die2, total: die1 + die2, isDoubles: die1 === die2 };
}

// Fisher–Yates shuffle into a new array, advancing the cursor deterministically.
export function shuffle<T>(state: RngCursor, arr: readonly T[]): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = nextInt(state, 0, i);
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

// Seeded coin flip (true/false) — used for final standings tie-breaks.
export function coinFlip(state: RngCursor): boolean {
  return nextFloat(state) < 0.5;
}
