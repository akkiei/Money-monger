/**
 * engine/property.ts
 * Deed-management actions: buy, build, sell, mortgage, unmortgage
 * (TECH_SPEC §7.5–§7.6). All cash goes through the Banker.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  getDistrictTiles,
} from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import type { PlayerId, TileIndex } from '../shared/types';
import type { GameState } from '../state/schema';
import { getTile, ownedTileIndices } from './board';
import { bankTransfer, BANK } from './banker';
import { fail, OK, type ActionResult } from './result';

function districtBuildingCounts(
  state: GameState,
  districtId: string,
  config: BoardConfig,
): number[] {
  return getDistrictTiles(config, districtId).map(
    (t) => state.deeds.get(String(t.index))?.buildings ?? 0,
  );
}

function ownsWholeDistrict(
  state: GameState,
  playerId: PlayerId,
  districtId: string,
  config: BoardConfig,
): boolean {
  const owned = ownedTileIndices(state, playerId);
  return getDistrictTiles(config, districtId).every((t) =>
    owned.includes(t.index),
  );
}

export function buyProperty(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const tile = getTile(tileIndex, config);
  if (!tile || (tile.type !== 'property' && tile.type !== 'utility')) {
    return fail('INVALID_TILE');
  }
  const deed = state.deeds.get(String(tileIndex));
  if (!deed || deed.ownerId !== '') return fail('ILLEGAL_ACTION');

  const player = state.players.get(playerId);
  if (!player) return fail('BAD_REQUEST');

  const price = player.pendingDiscount ? Math.floor(tile.price / 2) : tile.price;
  if (!bankTransfer(state, playerId, BANK, price).ok) return fail('INSUFFICIENT_FUNDS');

  deed.ownerId = playerId;
  if (player.pendingDiscount) player.pendingDiscount = false;
  return OK;
}

// Eligibility shared by BUILD and the FREE_BUILD card (ignores funds).
export function canBuildOn(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): boolean {
  const tile = getTile(tileIndex, config);
  if (!tile || tile.type !== 'property') return false;

  const deed = state.deeds.get(String(tileIndex));
  if (!deed || deed.ownerId !== playerId) return false;
  if (deed.buildings >= 4) return false;
  if (!ownsWholeDistrict(state, playerId, tile.districtId, config)) return false;

  const districtTiles = getDistrictTiles(config, tile.districtId);
  if (districtTiles.some((t) => state.deeds.get(String(t.index))?.mortgaged)) {
    return false;
  }
  const counts = districtBuildingCounts(state, tile.districtId, config);
  return deed.buildings === Math.min(...counts);
}

export function buildHouse(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  if (!canBuildOn(state, playerId, tileIndex, config)) return fail('ILLEGAL_ACTION');

  const tile = getTile(tileIndex, config) as { districtId: string };
  const cost = config.districts[tile.districtId].buildCost;
  if (!bankTransfer(state, playerId, BANK, cost).ok) return fail('INSUFFICIENT_FUNDS');

  state.deeds.get(String(tileIndex))!.buildings += 1;
  return OK;
}

export function sellBuilding(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const tile = getTile(tileIndex, config);
  if (!tile || tile.type !== 'property') return fail('INVALID_TILE');

  const deed = state.deeds.get(String(tileIndex));
  if (!deed || deed.ownerId !== playerId) return fail('NOT_OWNER');
  if (deed.buildings <= 0) return fail('ILLEGAL_ACTION');

  const counts = districtBuildingCounts(state, tile.districtId, config);
  if (deed.buildings !== Math.max(...counts)) return fail('ILLEGAL_ACTION');

  const district = config.districts[tile.districtId];
  deed.buildings -= 1;
  bankTransfer(state, BANK, playerId, Math.floor(district.buildCost * district.sellRefund));
  return OK;
}

export function mortgage(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const tile = getTile(tileIndex, config);
  if (!tile || (tile.type !== 'property' && tile.type !== 'utility')) {
    return fail('INVALID_TILE');
  }
  const deed = state.deeds.get(String(tileIndex));
  if (!deed || deed.ownerId !== playerId) return fail('NOT_OWNER');
  if (deed.mortgaged || deed.buildings > 0) return fail('ILLEGAL_ACTION');

  deed.mortgaged = true;
  bankTransfer(state, BANK, playerId, tile.mortgageValue);
  return OK;
}

export function unmortgage(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const tile = getTile(tileIndex, config);
  if (!tile || (tile.type !== 'property' && tile.type !== 'utility')) {
    return fail('INVALID_TILE');
  }
  const deed = state.deeds.get(String(tileIndex));
  if (!deed || deed.ownerId !== playerId) return fail('NOT_OWNER');
  if (!deed.mortgaged) return fail('ILLEGAL_ACTION');

  const cost = Math.ceil(tile.mortgageValue * (1 + GAME_CONFIG.UNMORTGAGE_INTEREST_RATE));
  if (!bankTransfer(state, playerId, BANK, cost).ok) return fail('INSUFFICIENT_FUNDS');

  deed.mortgaged = false;
  return OK;
}
