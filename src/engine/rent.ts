/**
 * engine/rent.ts
 * Rent calculation (TECH_SPEC §7.4). Returns 0 for unowned / self-owned-irrelevant
 * cases handled by the caller; here we only compute the charge for an owned,
 * unmortgaged tile.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  getDistrictTiles,
} from '../config/board.config';
import type { GameState, TileIndex } from '../shared/types';
import { ownedTileIndices } from './board';

/**
 * Rent owed for landing on `tileIndex`, given the dice total (utilities only).
 * 0 if the tile is unowned, mortgaged, or not a rentable tile.
 */
export function computeRent(
  state: GameState,
  tileIndex: TileIndex,
  diceTotal: number,
  config: BoardConfig = BOARD_CONFIG,
): number {
  const tile = config.tiles.find((t) => t.index === tileIndex);
  if (!tile) return 0;

  const deed = state.deeds[String(tileIndex)];
  if (!deed || deed.ownerId === null || deed.mortgaged) return 0;

  if (tile.type === 'utility') {
    const owner = deed.ownerId;
    const utilitiesOwned = config.tiles.filter(
      (t) => t.type === 'utility' && state.deeds[String(t.index)]?.ownerId === owner,
    ).length;
    const mult =
      utilitiesOwned >= 2 ? config.utilityRent.ownBoth : config.utilityRent.ownOne;
    return diceTotal * mult;
  }

  if (tile.type === 'property') {
    // With buildings, rent comes straight from the ladder (index = building count).
    if (deed.buildings > 0) return tile.rentLadder[deed.buildings];

    // 0 buildings: base rent, doubled if the owner holds the whole district.
    const base = tile.rentLadder[0];
    const ownerTiles = ownedTileIndices(state, deed.ownerId);
    const districtTiles = getDistrictTiles(config, tile.districtId);
    const ownsWholeDistrict = districtTiles.every((t) =>
      ownerTiles.includes(t.index),
    );
    return ownsWholeDistrict
      ? base * config.districts[tile.districtId].monopolyRentMultiplier
      : base;
  }

  return 0;
}
