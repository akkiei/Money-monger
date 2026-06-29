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
-- `matches` history row too. `profiles` (shared identity → auth.users) are
-- intentionally left untouched; orphaned anonymous users are a separate concern.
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

-- Verify / inspect afterwards:
--   select * from cron.job where jobname = 'cleanup-old-games';
--   select * from cron.job_run_details order by start_time desc limit 5;
--   select public.cleanup_old_games();   -- run once manually
