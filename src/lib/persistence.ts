/**
 * lib/persistence.ts
 * Best-effort Supabase persistence (service-role). Every function swallows its
 * own errors (logs with a module prefix) and returns null/false on failure —
 * persistence must NEVER break the live game. The GameRoom calls these
 * fire-and-forget; gameplay correctness lives entirely in the in-memory state.
 */
import { supabase } from './supabase';
import type { GameConfigKnobs, StandingRow } from '../shared/types';

const TAG = 'persistence:';

export interface RoomRowInput {
  code: string;
  hostId: string | null;
  themeId: string;
  countryId: string;
  config: GameConfigKnobs;
  serverInstance: string;
}

// Ensure a profiles row exists for a player (rooms.host_id / room_players.player_id
// FK into profiles). The on_auth_user_created trigger normally handles this, but
// users created before it — or any gap — would break the FK. Service-role upsert
// with DO NOTHING never clobbers an existing profile.
export async function ensureProfile(id: string, name: string): Promise<void> {
  try {
    const { error } = await supabase
      .from('profiles')
      .upsert({ id, display_name: name || 'Player', is_guest: true }, { onConflict: 'id', ignoreDuplicates: true });
    if (error) throw error;
  } catch (err) {
    console.error(TAG, 'ensureProfile failed', getMessage(err));
  }
}

// Insert a rooms row; returns the new room id (uuid) or null on failure.
export async function createRoomRow(input: RoomRowInput): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('rooms')
      .insert({
        code: input.code,
        host_id: input.hostId,
        theme_id: input.themeId,
        country_id: input.countryId,
        status: 'lobby',
        config: input.config,
        server_instance: input.serverInstance,
      })
      .select('id')
      .single();
    if (error) throw error;
    return data.id as string;
  } catch (err) {
    console.error(TAG, 'createRoomRow failed', getMessage(err));
    return null;
  }
}

export interface SeatRowInput {
  roomId: string;
  playerId: string;
  seat: number;
  name: string;
  color: string | null;
  isAI: boolean;
  reconnectToken: string;
  status: string;
}

export async function upsertSeat(input: SeatRowInput): Promise<boolean> {
  try {
    const { error } = await supabase.from('room_players').upsert({
      room_id: input.roomId,
      player_id: input.playerId,
      seat: input.seat,
      name: input.name,
      color: input.color,
      is_ai: input.isAI,
      reconnect_token: input.reconnectToken,
      status: input.status,
    });
    if (error) throw error;
    return true;
  } catch (err) {
    console.error(TAG, 'upsertSeat failed', getMessage(err));
    return false;
  }
}

export async function setRoomStatus(
  roomId: string,
  status: 'lobby' | 'playing' | 'finished' | 'abandoned',
  finishedAt?: string,
): Promise<void> {
  try {
    const patch: Record<string, unknown> = { status };
    if (finishedAt) patch.finished_at = finishedAt;
    const { error } = await supabase.from('rooms').update(patch).eq('id', roomId);
    if (error) throw error;
  } catch (err) {
    console.error(TAG, 'setRoomStatus failed', getMessage(err));
  }
}

export async function saveSnapshot(
  roomId: string,
  version: number,
  state: unknown,
): Promise<void> {
  try {
    const { error } = await supabase
      .from('game_snapshots')
      .upsert({ room_id: roomId, version, state });
    if (error) throw error;
  } catch (err) {
    console.error(TAG, 'saveSnapshot failed', getMessage(err));
  }
}

export async function loadLatestSnapshot(
  roomId: string,
): Promise<{ version: number; state: unknown } | null> {
  try {
    const { data, error } = await supabase
      .from('game_snapshots')
      .select('version, state')
      .eq('room_id', roomId)
      .order('version', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data ? { version: data.version as number, state: data.state } : null;
  } catch (err) {
    console.error(TAG, 'loadLatestSnapshot failed', getMessage(err));
    return null;
  }
}

// Find a still-'playing' room with this code (for resume-after-restart). Codes
// are reused across finished games, so we filter on the active status.
export async function findResumableRoom(
  code: string,
): Promise<{ id: string; status: string } | null> {
  try {
    const { data, error } = await supabase
      .from('rooms')
      .select('id, status')
      .eq('code', code)
      .eq('status', 'playing')
      .limit(1);
    if (error) throw error;
    const row = data?.[0];
    return row ? { id: row.id as string, status: row.status as string } : null;
  } catch (err) {
    console.error(TAG, 'findResumableRoom failed', getMessage(err));
    return null;
  }
}

// Load playerId → reconnectToken for every seat in a room. Needed after a
// restart so rejoining players can be re-authenticated against their seat.
export async function loadSeatTokens(roomId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const { data, error } = await supabase
      .from('room_players')
      .select('player_id, reconnect_token')
      .eq('room_id', roomId);
    if (error) throw error;
    for (const row of data ?? []) {
      if (row.player_id && row.reconnect_token) {
        out.set(row.player_id as string, row.reconnect_token as string);
      }
    }
  } catch (err) {
    console.error(TAG, 'loadSeatTokens failed', getMessage(err));
  }
  return out;
}

export interface MatchRowInput {
  roomId: string;
  themeId: string;
  countryId: string;
  roundsPlayed: number;
  winReason: string;
  winnerId: string | null;
  standings: StandingRow[];
  durationSeconds: number;
}

export async function writeMatch(input: MatchRowInput): Promise<void> {
  try {
    const { error } = await supabase.from('matches').insert({
      room_id: input.roomId,
      theme_id: input.themeId,
      country_id: input.countryId,
      rounds_played: input.roundsPlayed,
      win_reason: input.winReason,
      winner_id: input.winnerId,
      standings: input.standings,
      duration_seconds: input.durationSeconds,
    });
    if (error) throw error;
  } catch (err) {
    console.error(TAG, 'writeMatch failed', getMessage(err));
  }
}

function getMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') return JSON.stringify(err);
  return String(err);
}
