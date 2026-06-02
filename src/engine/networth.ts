/**
 * engine/networth.ts
 * Canonical net worth (TECH_SPEC §4.15) + ranked standings with the
 * tie-break chain (§7.11). One source of truth, reused for the round-limit
 * standings and the game-over screen.
 *
 *   netWorth = cash
 *            + Σ price of unmortgaged owned tiles
 *            + Σ (buildings × district buildCost)
 *            + ½ Σ price of mortgaged owned tiles
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { GameState, PlayerId, StandingRow } from '../shared/types';
import { buildingsOwned, propertiesOwned } from './board';

export function netWorth(
  state: GameState,
  playerId: PlayerId,
  config: BoardConfig = BOARD_CONFIG,
): number {
  const player = state.players[playerId];
  if (!player) return 0;

  let total = player.cash;

  for (const deed of Object.values(state.deeds)) {
    if (deed.ownerId !== playerId) continue;
    const tile = config.tiles.find((t) => t.index === deed.tileIndex);
    if (!tile || (tile.type !== 'property' && tile.type !== 'utility')) continue;

    total += deed.mortgaged ? Math.floor(tile.price / 2) : tile.price;

    if (tile.type === 'property' && deed.buildings > 0) {
      total += deed.buildings * config.districts[tile.districtId].buildCost;
    }
  }

  return total;
}

/**
 * Ranked standings, highest net worth first. Tie-break chain (§7.11):
 * net worth → cash → properties owned → buildings owned → playerId (stable).
 * The seeded coin-flip tier is applied at win-determination, not here.
 */
export function computeStandings(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): StandingRow[] {
  const rows = Object.values(state.players).map((p) => ({
    playerId: p.id,
    name: p.name,
    netWorth: netWorth(state, p.id, config),
    status: p.status,
    cash: p.cash,
    properties: propertiesOwned(state, p.id, config),
    buildings: buildingsOwned(state, p.id),
  }));

  rows.sort((a, b) => {
    if (b.netWorth !== a.netWorth) return b.netWorth - a.netWorth;
    if (b.cash !== a.cash) return b.cash - a.cash;
    if (b.properties !== a.properties) return b.properties - a.properties;
    if (b.buildings !== a.buildings) return b.buildings - a.buildings;
    return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
  });

  return rows.map(
    (r, i): StandingRow => ({
      playerId: r.playerId,
      name: r.name,
      netWorth: r.netWorth,
      status: r.status,
      rank: i + 1,
    }),
  );
}
