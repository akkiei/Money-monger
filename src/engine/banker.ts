/**
 * engine/banker.ts
 * The single guarded primitive for every cash movement. The bank has
 * infinite cash. A transfer is ATOMIC: if a player payer can't cover the
 * amount, NOTHING mutates and the caller is told the shortfall (so it can
 * trigger the raise-funds flow). Never produces negative balances.
 */
import type { GameState, PlayerId } from '../shared/types';

export const BANK = 'bank' as const;
export type Party = PlayerId | typeof BANK;

export type TransferResult =
  | { ok: true }
  | { ok: false; shortfall: number };

export function isBank(party: Party): party is typeof BANK {
  return party === BANK;
}

/**
 * Move `amount` from `from` to `to`. Either party may be the BANK.
 * Returns { ok:false, shortfall } WITHOUT mutating if a player payer is short.
 */
export function bankTransfer(
  state: GameState,
  from: Party,
  to: Party,
  amount: number,
): TransferResult {
  if (amount < 0) throw new Error(`bankTransfer: negative amount ${amount}`);

  if (!isBank(from)) {
    const payer = state.players[from];
    if (!payer) throw new Error(`bankTransfer: unknown payer ${from}`);
    if (payer.cash < amount) return { ok: false, shortfall: amount - payer.cash };
  }
  if (!isBank(to) && !state.players[to]) {
    throw new Error(`bankTransfer: unknown receiver ${to}`);
  }

  // Atomic apply (both sides already validated).
  if (!isBank(from)) state.players[from].cash -= amount;
  if (!isBank(to)) state.players[to].cash += amount;
  return { ok: true };
}

// Convenience: bank pays a player (always succeeds — infinite bank).
export function bankPay(state: GameState, to: PlayerId, amount: number): void {
  bankTransfer(state, BANK, to, amount);
}

// Convenience: player pays the bank (may report a shortfall).
export function bankCharge(
  state: GameState,
  from: PlayerId,
  amount: number,
): TransferResult {
  return bankTransfer(state, from, BANK, amount);
}
