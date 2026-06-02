/**
 * engine/property.ts
 * Deed-management actions: buy, build, sell building, mortgage, unmortgage
 * (TECH_SPEC §7.5–§7.6). All go through the Banker for cash. Voluntary
 * build/mortgage are restricted to the active player on their own turn by the
 * command layer; these functions enforce the rule logic itself.
 */
import {
  BOARD_CONFIG,
  type BoardConfig,
  getDistrictTiles,
} from '../config/board.config';
import { GAME_CONFIG } from '../config/config';
import type { Deed, GameState, PlayerId, TileIndex } from '../shared/types';
import { getTile, ownedTileIndices } from './board';
import { bankTransfer, BANK } from './banker';
import { fail, OK, type ActionResult } from './result';

// Building counts across a property's whole district (for the even-build rule).
function districtBuildingCounts(
  state: GameState,
  districtId: string,
  config: BoardConfig,
): number[] {
  return getDistrictTiles(config, districtId).map(
    (t) => state.deeds[String(t.index)]?.buildings ?? 0,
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

// ── BUY (on landing, unowned tile) ────────────────────────────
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
  const deed = state.deeds[String(tileIndex)];
  if (!deed || deed.ownerId !== null) return fail('ILLEGAL_ACTION');

  const player = state.players[playerId];
  if (!player) return fail('BAD_REQUEST');

  const price = player.pendingDiscount ? Math.floor(tile.price / 2) : tile.price;
  const res = bankTransfer(state, playerId, BANK, price);
  if (!res.ok) return fail('INSUFFICIENT_FUNDS');

  deed.ownerId = playerId;
  if (player.pendingDiscount) player.pendingDiscount = false;
  return OK;
}

// ── BUILD eligibility (shared by BUILD and the FREE_BUILD card) ──
// True if a tower/HQ may legally be placed on this tile (ignoring funds).
export function canBuildOn(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): boolean {
  const tile = getTile(tileIndex, config);
  if (!tile || tile.type !== 'property') return false;

  const deed = state.deeds[String(tileIndex)];
  if (!deed || deed.ownerId !== playerId) return false;
  if (deed.buildings >= 4) return false; // HQ is the cap
  if (!ownsWholeDistrict(state, playerId, tile.districtId, config)) return false;

  const districtTiles = getDistrictTiles(config, tile.districtId);
  // No building while any tile in the district is mortgaged.
  if (districtTiles.some((t) => state.deeds[String(t.index)]?.mortgaged)) {
    return false;
  }
  // Even-build: can only add to a tile that is at the district minimum.
  const counts = districtBuildingCounts(state, tile.districtId, config);
  return deed.buildings === Math.min(...counts);
}

// ── BUILD (towers / HQ) ───────────────────────────────────────
export function buildHouse(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  if (!canBuildOn(state, playerId, tileIndex, config)) return fail('ILLEGAL_ACTION');

  const tile = getTile(tileIndex, config);
  const districtId = (tile as { districtId: string }).districtId;
  const cost = config.districts[districtId].buildCost;
  const res = bankTransfer(state, playerId, BANK, cost);
  if (!res.ok) return fail('INSUFFICIENT_FUNDS');

  const deed = state.deeds[String(tileIndex)];
  deed.buildings = (deed.buildings + 1) as Deed['buildings'];
  return OK;
}

// ── SELL BUILDING ─────────────────────────────────────────────
export function sellBuilding(
  state: GameState,
  playerId: PlayerId,
  tileIndex: TileIndex,
  config: BoardConfig = BOARD_CONFIG,
): ActionResult {
  const tile = getTile(tileIndex, config);
  if (!tile || tile.type !== 'property') return fail('INVALID_TILE');

  const deed = state.deeds[String(tileIndex)];
  if (!deed || deed.ownerId !== playerId) return fail('NOT_OWNER');
  if (deed.buildings <= 0) return fail('ILLEGAL_ACTION');

  // Even-sell: can only remove from a tile at the district maximum.
  const counts = districtBuildingCounts(state, tile.districtId, config);
  if (deed.buildings !== Math.max(...counts)) return fail('ILLEGAL_ACTION');

  const district = config.districts[tile.districtId];
  const refund = Math.floor(district.buildCost * district.sellRefund);
  deed.buildings = (deed.buildings - 1) as Deed['buildings'];
  bankTransfer(state, BANK, playerId, refund);
  return OK;
}

// ── MORTGAGE ──────────────────────────────────────────────────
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
  const deed = state.deeds[String(tileIndex)];
  if (!deed || deed.ownerId !== playerId) return fail('NOT_OWNER');
  if (deed.mortgaged) return fail('ILLEGAL_ACTION');
  // Buildings must be sold before mortgaging.
  if (deed.buildings > 0) return fail('ILLEGAL_ACTION');

  deed.mortgaged = true;
  bankTransfer(state, BANK, playerId, tile.mortgageValue);
  return OK;
}

// ── UNMORTGAGE ────────────────────────────────────────────────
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
  const deed = state.deeds[String(tileIndex)];
  if (!deed || deed.ownerId !== playerId) return fail('NOT_OWNER');
  if (!deed.mortgaged) return fail('ILLEGAL_ACTION');

  const cost = Math.ceil(
    tile.mortgageValue * (1 + GAME_CONFIG.UNMORTGAGE_INTEREST_RATE),
  );
  const res = bankTransfer(state, playerId, BANK, cost);
  if (!res.ok) return fail('INSUFFICIENT_FUNDS');

  deed.mortgaged = false;
  return OK;
}
