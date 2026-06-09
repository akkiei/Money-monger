-- ─────────────────────────────────────────────────────────────
-- Board Game — MVP database schema (Supabase / Postgres)
-- Source of truth: TECH_SPEC.md §4.2
--
-- HOW TO APPLY: paste into the Supabase SQL editor (per environment:
--   dev / staging / prod), or run via the Supabase CLI.
-- Also enable Anonymous sign-in: Dashboard → Authentication → Providers → Anonymous.
--
-- AUTH MODEL: the game server uses the SERVICE-ROLE key, which BYPASSES RLS,
-- so all game-state writes happen server-side. Clients use the ANON key and
-- only ever read their own profile + public match history (they join games
-- via Colyseus joinByCode, never reading the rooms table directly).
-- ─────────────────────────────────────────────────────────────

-- ── Identity (anonymous-first). Maps to Supabase auth.users.id. ──
create table if not exists profiles (
  id           uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default 'Player',
  avatar       text,
  is_guest     boolean not null default true,
  created_at   timestamptz not null default now()
);

-- ── Room / lobby / match container. ──
create table if not exists rooms (
  id              uuid primary key default gen_random_uuid(),
  code            text unique not null,                 -- 4-char A–Z/2–9 (no 0/O/1/I/L)
  host_id         uuid references profiles(id),
  theme_id        text not null,
  country_id      text not null,
  status          text not null default 'lobby',        -- lobby|playing|finished|abandoned
  config          jsonb not null,                       -- { maxRounds, countryId, startingCash, themeId }
  server_instance text,                                 -- which game-server owns it
  created_at      timestamptz not null default now(),
  finished_at     timestamptz
);
create index if not exists rooms_code_idx on rooms (code);

-- ── A seat in a room. reconnect_token is the secret used to reclaim a seat. ──
create table if not exists room_players (
  room_id         uuid references rooms(id) on delete cascade,
  player_id       uuid references profiles(id),
  seat            int not null,                          -- arbitrary N (no 4-cap)
  name            text not null,                         -- per-game display name (entered on join)
  color           text,                                  -- chosen in waiting room; null until picked
  is_ai           boolean not null default false,
  reconnect_token text not null,                         -- secret, server-generated
  status          text not null default 'active',        -- active|reconnecting|bankrupt|spectator|left
  primary key (room_id, player_id),
  unique (room_id, color)                                -- token color unique within a room
);

-- ── Authoritative snapshots for crash recovery + reconnection. ──
create table if not exists game_snapshots (
  room_id    uuid references rooms(id) on delete cascade,
  version    bigint not null,
  state      jsonb not null,                             -- full GameState incl. rngSeed/cursor, decks
  created_at timestamptz not null default now(),
  primary key (room_id, version)
);

-- ── Completed-match standings history (no leaderboard yet — needs login/signup). ──
create table if not exists matches (
  id            uuid primary key default gen_random_uuid(),
  room_id       uuid references rooms(id),
  theme_id      text,
  country_id    text,
  rounds_played int,
  win_reason    text,                                    -- 'last_standing' | 'net_worth_limit'
  winner_id     uuid references profiles(id),
  standings     jsonb not null,                          -- ranked [{playerId, name, netWorth, status, rank}]
  duration_seconds int,
  created_at    timestamptz not null default now()
  -- event_log + rng_seed (replay) deferred to post-MVP
);

-- ─────────────────────────────────────────────────────────────
-- Row-Level Security
-- ─────────────────────────────────────────────────────────────
alter table profiles       enable row level security;
alter table rooms          enable row level security;
alter table room_players   enable row level security;
alter table game_snapshots enable row level security;
alter table matches        enable row level security;

-- profiles: a user reads/updates/inserts only their own row.
create policy profiles_select_own on profiles for select using (auth.uid() = id);
create policy profiles_insert_own on profiles for insert with check (auth.uid() = id);
create policy profiles_update_own on profiles for update using (auth.uid() = id);

-- matches: public (authenticated) read; writes are server-only (service-role bypasses RLS).
create policy matches_select_all on matches for select using (true);

-- rooms / room_players / game_snapshots: NO client policies.
-- With RLS enabled and no policies, anon/authenticated clients are denied;
-- the service-role server key bypasses RLS for all game writes/reads.

-- ─────────────────────────────────────────────────────────────
-- Auto-create a profiles row for every new (anonymous) auth user, so
-- rooms.host_id / room_players.player_id / matches.winner_id FKs resolve.
-- ─────────────────────────────────────────────────────────────
create or replace function public.handle_new_user()
returns trigger as $$
begin
  insert into public.profiles (id, display_name, is_guest)
  values (new.id, 'Player', true)
  on conflict (id) do nothing;
  return new;
end;
$$ language plpgsql security definer;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
