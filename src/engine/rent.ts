/**
 * engine/rent.ts
 * Rent for an owned, unmortgaged tile (TECH_SPEC §7.4). 0 otherwise.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  getDistrictTiles,
} from '../config/board.config';
import type { TileIndex } from '../shared/types';
import type { GameState } from '../state/schema';
import { ownedTileIndices } from './board';

export function computeRent(
  state: GameState,
  tileIndex: TileIndex,
  diceTotal: number,
  config: BoardConfig = BOARD_CONFIG,
): number {
  const tile = config.tiles.find((t) => t.index === tileIndex);
  if (!tile) return 0;

  const deed = state.deeds.get(String(tileIndex));
  if (!deed || deed.ownerId === '' || deed.mortgaged) return 0;

  if (tile.type === 'utility') {
    const owner = deed.ownerId;
    const utilitiesOwned = config.tiles.filter(
      (t) =>
        t.type === 'utility' &&
        state.deeds.get(String(t.index))?.ownerId === owner,
    ).length;
    const mult =
      utilitiesOwned >= 2 ? config.utilityRent.ownBoth : config.utilityRent.ownOne;
    return diceTotal * mult;
  }

  if (tile.type === 'property') {
    if (deed.buildings > 0) return tile.rentLadder[deed.buildings];

    const base = tile.rentLadder[0];
    const ownerTiles = ownedTileIndices(state, deed.ownerId);
    const ownsWholeDistrict = getDistrictTiles(config, tile.districtId).every(
      (t) => ownerTiles.includes(t.index),
    );
    return ownsWholeDistrict
      ? base * config.districts[tile.districtId].monopolyRentMultiplier
      : base;
  }

  return 0;
}
