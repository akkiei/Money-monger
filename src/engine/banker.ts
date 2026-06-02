/**
 * engine/banker.ts
 * The single guarded primitive for every cash movement. Infinite bank.
 * Atomic: a short player payer mutates nothing and reports the shortfall.
 */
import type { PlayerId } from '../shared/types';
import type { GameState } from '../state/schema';

export const BANK = 'bank' as const;
export type Party = PlayerId | typeof BANK;

export type TransferResult = { ok: true } | { ok: false; shortfall: number };

export function isBank(party: Party): party is typeof BANK {
  return party === BANK;
}

export function bankTransfer(
  state: GameState,
  from: Party,
  to: Party,
  amount: number,
): TransferResult {
  if (amount < 0) throw new Error(`bankTransfer: negative amount ${amount}`);

  if (!isBank(from)) {
    const payer = state.players.get(from);
    if (!payer) throw new Error(`bankTransfer: unknown payer ${from}`);
    if (payer.cash < amount) return { ok: false, shortfall: amount - payer.cash };
  }
  if (!isBank(to) && !state.players.get(to)) {
    throw new Error(`bankTransfer: unknown receiver ${to}`);
  }

  if (!isBank(from)) state.players.get(from)!.cash -= amount;
  if (!isBank(to)) state.players.get(to)!.cash += amount;
  return { ok: true };
}

export function bankPay(state: GameState, to: PlayerId, amount: number): void {
  bankTransfer(state, BANK, to, amount);
}

export function bankCharge(
  state: GameState,
  from: PlayerId,
  amount: number,
): TransferResult {
  return bankTransfer(state, from, BANK, amount);
}
