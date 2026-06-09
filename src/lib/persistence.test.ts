/**
 * lib/persistence.test.ts
 * Guarded INTEGRATION test — hits the real Supabase dev DB. Not part of the
 * default `npm test` glob; run with `npm run test:db` (requires .env). Verifies
 * the persistence module against the live schema, then cleans up its row.
 *
 * Uses host_id = null to avoid the auth.users FK (anonymous-user seats are
 * covered at runtime once onAuth supplies a real user id).
 */
import 'dotenv/config';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const hasEnv = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

describe('persistence (real Supabase)', () => {
  it('creates a room, saves/loads a snapshot, sets status, cleans up', { skip: !hasEnv }, async () => {
    const { supabase } = await import('./supabase');
    const db = await import('./persistence');
    const { generateRoomCode } = await import('../shared/codes');

    const code = generateRoomCode();
    const roomId = await db.createRoomRow({
      code,
      hostId: null,
      themeId: 'default',
      countryId: 'india',
      config: { maxRounds: 20, countryId: 'india', startingCash: 1500, themeId: 'default' },
      serverInstance: 'itest',
    });
    assert.ok(roomId, 'room row created');

    try {
      await db.saveSnapshot(roomId!, 1, { hello: 'world' });
      await db.saveSnapshot(roomId!, 2, { hello: 'again' });
      const latest = await db.loadLatestSnapshot(roomId!);
      assert.equal(latest?.version, 2);
      assert.deepEqual(latest?.state, { hello: 'again' });

      await db.setRoomStatus(roomId!, 'finished', new Date().toISOString());
      const { data } = await supabase.from('rooms').select('status').eq('id', roomId!).single();
      assert.equal(data?.status, 'finished');
    } finally {
      await supabase.from('rooms').delete().eq('id', roomId!); // cascade-deletes snapshots
    }
  });
});
