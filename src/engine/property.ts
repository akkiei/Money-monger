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
import { getTile } from './board';
import { bankTransfer, BANK } from './banker';
import { fail, OK, type ActionResult } from './result';
import { emit } from './emit';

function districtBuildingCounts(
  state: GameState,
  districtId: string,
  config: BoardConfig,
): number[] {
  return getDistrictTiles(config, districtId).map(
    (t) => state.deeds.get(String(t.index))?.buildings ?? 0,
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
// MVP rule (host decision): a player may upgrade ANY property they own — no
// whole-color-group or even-building requirement — as long as it's unmortgaged
// and below the max level. The UI offers this on a later visit, never on the
// turn it was bought.
export function canBuildOn(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  _config: BoardConfig = BOARD_CONFIG,
): boolean {
  const tile = getTile(tileIndex, _config);
  if (!tile || tile.type !== 'property') return false;

  const deed = state.deeds.get(String(tileIndex));
  if (!deed || deed.ownerId !== playerId) return false;
  if (deed.mortgaged) return false;
  return deed.buildings < 4;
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

  const deed = state.deeds.get(String(tileIndex))!;
  deed.buildings += 1;
  emit(state, 'BUILD_CHANGED', { playerId, tileIndex, buildings: deed.buildings });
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
  emit(state, 'BUILD_CHANGED', { playerId, tileIndex, buildings: deed.buildings });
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
  emit(state, 'MORTGAGE_CHANGED', { playerId, tileIndex, mortgaged: true });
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
  emit(state, 'MORTGAGE_CHANGED', { playerId, tileIndex, mortgaged: false });
  return OK;
}
