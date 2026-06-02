/**
 * engine/rounds.ts
 * Round-limit, continue-vote, win conditions, and tie-breaks
 * (TECH_SPEC §7.11). Round counting itself happens in turn.advanceTurn; this
 * module decides what to do at a round boundary and how the game ends.
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import type {
  GameState,
  PlayerId,
  StandingRow,
  VoteChoice,
  WinReason,
} from '../shared/types';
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
  const max = state.config.maxRounds;
  return max !== null && state.round > max;
}

/**
 * Call after a turn ends (or after a bankruptcy). Returns:
 *   • a GameOverResult if the game ends now (last player standing),
 *   • 'vote' if the round limit triggers a continue-vote,
 *   • null to keep playing.
 */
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
  state.pendingVote = { endsAt: 0, votes: {} };
}

export function castVote(
  state: GameState,
  playerId: PlayerId,
  choice: VoteChoice,
): ActionResult {
  const v = state.pendingVote;
  if (!v) return fail('ILLEGAL_ACTION');
  if (state.players[playerId]?.status !== 'active') return fail('ILLEGAL_ACTION');
  v.votes[playerId] = choice;
  return OK;
}

/**
 * Resolve the continue-vote. Majority 'continue' wins; ties, no-votes, and
 * disconnects count as End (the game always terminates). Continue → extend the
 * round limit and resume; otherwise game over by net worth.
 */
export function resolveVote(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): GameOverResult | null {
  const v = state.pendingVote;
  const actives = activePlayers(state);
  const continueVotes = v
    ? actives.filter((id) => v.votes[id] === 'continue').length
    : 0;
  const majority = continueVotes * 2 > actives.length;

  delete state.pendingVote;

  if (majority) {
    if (state.config.maxRounds !== null) {
      state.config.maxRounds += GAME_CONFIG.CONTINUE_INCREMENT_N;
    }
    state.phase = 'playing';
    return null;
  }
  return determineWinner(state, 'net_worth_limit', config);
}

/**
 * Decide the winner and finalize the game.
 *  • last_standing → the sole remaining active player.
 *  • net_worth_limit → top of the standings; a full tie at the top
 *    (net worth, cash, properties, buildings all equal) is broken by a
 *    seeded coin flip.
 */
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
    const pa = state.players[a.playerId];
    const pb = state.players[b.playerId];
    const fullTie =
      a.netWorth === b.netWorth &&
      pa.cash === pb.cash &&
      propertiesOwned(state, a.playerId, config) ===
        propertiesOwned(state, b.playerId, config) &&
      buildingsOwned(state, a.playerId) === buildingsOwned(state, b.playerId);
    if (fullTie) {
      winnerId = coinFlip(state) ? a.playerId : b.playerId;
      tiebreak = 'Tie broken by a coin flip.';
    }
  }

  return { winnerId, reason, standings, tiebreak };
}
