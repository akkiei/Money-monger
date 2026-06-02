/**
 * engine/networth.ts
 * Canonical net worth (TECH_SPEC §4.15) + ranked standings with the tie-break
 * chain (§7.11).
 *   netWorth = cash + Σ price(unmortgaged) + Σ buildings×buildCost + ½ Σ price(mortgaged)
 */
import { BOARD_CONFIG, type BoardConfig } from '../config/board.config';
import type { PlayerId, StandingRow } from '../shared/types';
import type { GameState } from '../state/schema';
import { buildingsOwned, propertiesOwned } from './board';

export function netWorth(
  state: GameState,
  playerId: PlayerId,
  config: BoardConfig = BOARD_CONFIG,
): number {
  const player = state.players.get(playerId);
  if (!player) return 0;

  let total = player.cash;
  for (const deed of state.deeds.values()) {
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

export function computeStandings(
  state: GameState,
  config: BoardConfig = BOARD_CONFIG,
): StandingRow[] {
  const rows = Array.from(state.players.values()).map((p) => ({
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
