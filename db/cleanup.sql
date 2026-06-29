-- ─────────────────────────────────────────────────────────────
-- Auto-cleanup: delete every game and ALL its related data 24h after
-- the room was created. Runs every 12 hours via pg_cron, so a room lives
-- 24–36h (next sweep after it crosses the 24h mark).
--
-- HOW TO APPLY: paste into the Supabase SQL editor (per environment), AFTER
-- schema.sql. Idempotent — safe to re-run.
--
-- Cascade chain: deleting a `rooms` row removes its `room_players` and
-- `game_snapshots` (already ON DELETE CASCADE) and — after step 1 — its
-- `matches` history row too.
--
-- `profiles` are reaped by a SEPARATE job (step 4): anonymous accounts are deleted
-- 24h after signup at the `auth.users` level (which cascades to the profile row),
-- but only once no surviving room/match still references them — those FKs are
-- RESTRICT, so an in-use profile can't be deleted yet and is reaped on a later run
-- after its games are gone. Deleting `auth.users` (not `profiles` directly) avoids
-- leaving an orphaned auth row with no profile.
-- ─────────────────────────────────────────────────────────────

-- 1. Match history must die with its room (the only FK that didn't cascade).
alter table matches drop constraint if exists matches_room_id_fkey;
alter table matches
  add constraint matches_room_id_fkey
  foreign key (room_id) references rooms(id) on delete cascade;

-- 2. Deletion routine. Returns the number of rooms removed (shows in cron logs).
create or replace function public.cleanup_old_games()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted integer;
begin
  delete from rooms where created_at < now() - interval '24 hours';
  get diagnostics deleted = row_count;  -- children removed via cascade
  return deleted;
end;
$$;

-- 3. Schedule every 12 hours (00:00 and 12:00 UTC).
-- pg_cron must be enabled first: Dashboard → Database → Extensions → pg_cron
-- (the line below enables it too, where permitted).
create extension if not exists pg_cron;

-- Replace any existing job of the same name, then (re)create it.
select cron.unschedule('cleanup-old-games')
where exists (select 1 from cron.job where jobname = 'cleanup-old-games');

select cron.schedule(
  'cleanup-old-games',
  '0 */12 * * *',                       -- every 12 hours
  $$ select public.cleanup_old_games(); $$
);

-- ─────────────────────────────────────────────────────────────
-- 4. Guest profile cleanup (SEPARATE job). Delete anonymous accounts 24h after
--    signup; the profile row cascades (profiles.id → auth.users ON DELETE CASCADE).
--    Guarded by NOT EXISTS so a profile still referenced by a surviving room/match
--    (those FKs are RESTRICT) isn't deleted yet — it's reaped on a later run once
--    its games age out. Scoped to anonymous guests so future logged-in users survive.
-- ─────────────────────────────────────────────────────────────
create or replace function public.cleanup_old_profiles()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted integer;
begin
  delete from auth.users u
  where u.is_anonymous
    and u.created_at < now() - interval '24 hours'
    and not exists (select 1 from rooms        r where r.host_id   = u.id)
    and not exists (select 1 from room_players p where p.player_id = u.id)
    and not exists (select 1 from matches      m where m.winner_id = u.id);
  get diagnostics deleted = row_count;  -- profiles row removed via cascade
  return deleted;
end;
$$;

-- Separate schedule, offset 30 min after the game sweep so room/match references
-- are cleared first (lets more profiles become eligible in the same window).
select cron.unschedule('cleanup-old-profiles')
where exists (select 1 from cron.job where jobname = 'cleanup-old-profiles');

select cron.schedule(
  'cleanup-old-profiles',
  '30 */12 * * *',                      -- every 12 hours, 30 min after game sweep
  $$ select public.cleanup_old_profiles(); $$
);

-- Verify / inspect afterwards:
--   select * from cron.job where jobname in ('cleanup-old-games','cleanup-old-profiles');
--   select * from cron.job_run_details order by start_time desc limit 5;
--   select public.cleanup_old_games();      -- run once manually
--   select public.cleanup_old_profiles();   -- run once manually
