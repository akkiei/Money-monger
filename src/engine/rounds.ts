/**
 * engine/rounds.ts
 * Round-limit, continue-vote, win conditions, tie-breaks (TECH_SPEC §7.11).
 * GameState.maxRounds === -1 means Unlimited.
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import type {
  PlayerId,
  StandingRow,
  VoteChoice,
  WinReason,
} from '../shared/types';
import { ContinueVote, type GameState } from '../state/schema';
import { buildingsOwned, propertiesOwned } from './board';
import { computeStandings } from './networth';
import { activePlayers } from './raisefunds';
import { coinFlip } from './rng';
import { fail, OK, type ActionResult } from './result';

export interface GameOverResult {
  winnerId: PlayerId | null;
  reason: WinReason;
  standings: StandingRow[];
  tiebreak?: string;
}

export function isLastStanding(state: GameState): boolean {
  return activePlayers(state).length <= 1;
}

export function atRoundLimit(state: GameState): boolean {
  return state.maxRounds >= 0 && state.round > state.maxRounds;
}

export function checkProgress(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): GameOverResult | 'vote' | null {
  if (isLastStanding(state)) return determineWinner(state, 'last_standing', config);
  if (atRoundLimit(state)) return 'vote';
  return null;
}

export function startContinueVote(state: GameState): void {
  state.phase = 'round_vote';
  state.pendingVote = new ContinueVote();
}

export function castVote(
  state: GameState,
  playerId: PlayerId,
  choice: VoteChoice,
): ActionResult {
  const v = state.pendingVote;
  if (!v) return fail('ILLEGAL_ACTION');
  if (state.players.get(playerId)?.status !== 'active') return fail('ILLEGAL_ACTION');
  v.votes.set(playerId, choice);
  return OK;
}

export function resolveVote(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): GameOverResult | null {
  const v = state.pendingVote;
  const actives = activePlayers(state);
  const continueVotes = v
    ? actives.filter((id) => v.votes.get(id) === 'continue').length
    : 0;
  const majority = continueVotes * 2 > actives.length;

  state.pendingVote = undefined;

  if (majority) {
    if (state.maxRounds >= 0) state.maxRounds += GAME_CONFIG.CONTINUE_INCREMENT_N;
    state.phase = 'playing';
    return null;
  }
  return determineWinner(state, 'net_worth_limit', config);
}

export function determineWinner(
  state: GameState,
  reason: WinReason,
  config: BoardConfig = BOARD_CONFIG,
): GameOverResult {
  const standings = computeStandings(state, config);
  state.phase = 'game_over';

  if (reason === 'last_standing') {
    return { winnerId: activePlayers(state)[0] ?? null, reason, standings };
  }

  let winnerId = standings[0]?.playerId ?? null;
  let tiebreak: string | undefined;

  if (standings.length >= 2) {
    const [a, b] = standings;
    const pa = state.players.get(a.playerId)!;
    const pb = state.players.get(b.playerId)!;
    const fullTie =
      a.netWorth === b.netWorth &&
      pa.cash === pb.cash &&
      propertiesOwned(state, a.playerId, config) === propertiesOwned(state, b.playerId, config) &&
      buildingsOwned(state, a.playerId) === buildingsOwned(state, b.playerId);
    if (fullTie) {
      winnerId = coinFlip(state) ? a.playerId : b.playerId;
      tiebreak = 'Tie broken by a coin flip.';
    }
  }

  return { winnerId, reason, standings, tiebreak };
}
