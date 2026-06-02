/**
 * engine/board.ts
 * Lookups over the static board definition (BOARD_CONFIG) + small helpers
 * that read ownership from GameState. The board itself never mutates.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  type BoardTile,
  type PropertyTile,
  type UtilityTile,
} from '../config/board.config';
import type { GameState, PlayerId, TileIndex } from '../shared/types';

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

// Tile index of the audit corner (where go_to_audit / 3-doubles sends a player).
export function auditTileIndex(config: BoardConfig = BOARD_CONFIG): TileIndex {
  const t = config.tiles.find((tile) => tile.type === 'audit');
  return t ? t.index : 0;
}

// Indices of every tile a player owns (property + utility).
export function ownedTileIndices(
  state: GameState,
  playerId: PlayerId,
): TileIndex[] {
  return Object.values(state.deeds)
    .filter((d) => d.ownerId === playerId)
    .map((d) => d.tileIndex);
}

export function ownedDeeds(state: GameState, playerId: PlayerId) {
  return Object.values(state.deeds).filter((d) => d.ownerId === playerId);
}

// How many properties a player owns (excludes utilities).
export function propertiesOwned(
  state: GameState,
  playerId: PlayerId,
  config: BoardConfig = BOARD_CONFIG,
): number {
  return ownedTileIndices(state, playerId).filter((i) => {
    const t = getTile(i, config);
    return t?.type === 'property';
  }).length;
}

// Total buildings (towers + HQ) a player owns across all properties.
export function buildingsOwned(state: GameState, playerId: PlayerId): number {
  return ownedDeeds(state, playerId).reduce((sum, d) => sum + d.buildings, 0);
}
