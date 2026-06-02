/**
 * engine/board.ts
 * Lookups over the static board definition (BOARD_CONFIG) + helpers that read
 * ownership from GameState. The board itself never mutates.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  type BoardTile,
  type PropertyTile,
  type UtilityTile,
} from '../config/board.config';
import type { PlayerId, TileIndex } from '../shared/types';
import type { Deed, GameState } from '../state/schema';

export type OwnableTile = PropertyTile | UtilityTile;

export function getTile(
  index: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): BoardTile | undefined {
  return config.tiles.find((t) => t.index === index);
}

export function isOwnable(tile: BoardTile): tile is OwnableTile {
  return tile.type === 'property' || tile.type === 'utility';
}

// Tile index of the audit corner (go_to_audit / 3-doubles destination).
export function auditTileIndex(config: BoardConfig = BOARD_CONFIG): TileIndex {
  const t = config.tiles.find((tile) => tile.type === 'audit');
  return t ? t.index : 0;
}

export function ownedDeeds(state: GameState, playerId: PlayerId): Deed[] {
  return Array.from(state.deeds.values()).filter((d) => d.ownerId === playerId);
}

export function ownedTileIndices(
  state: GameState,
  playerId: PlayerId,
): TileIndex[] {
  return ownedDeeds(state, playerId).map((d) => d.tileIndex);
}

export function propertiesOwned(
  state: GameState,
  playerId: PlayerId,
  config: BoardConfig = BOARD_CONFIG,
): number {
  return ownedTileIndices(state, playerId).filter(
    (i) => getTile(i, config)?.type === 'property',
  ).length;
}

export function buildingsOwned(state: GameState, playerId: PlayerId): number {
  return ownedDeeds(state, playerId).reduce((sum, d) => sum + d.buildings, 0);
}
