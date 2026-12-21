-- Heroes of Astoria — Magic Battle: таблицы Supabase.
-- Выполните целиком в Supabase → SQL Editor. Скрипт безопасно запускать повторно (IF NOT EXISTS).
-- Уже существующие у вас таблицы clans / profiles / clan_meta сохраняются как есть.

create table if not exists public.profiles (
  id          text primary key,
  data        jsonb       not null default '{}'::jsonb,   -- профиль игрока (имя, сила, уровень, герои)
  updated_at  timestamptz not null default now()
);

create table if not exists public.clans (
  id          text primary key,
  data        jsonb       not null default '{}'::jsonb,   -- клан целиком (участники, заявки, босс, постройки)
  updated_at  timestamptz not null default now()
);

-- Облачные сохранения прогресса (новая таблица)
create table if not exists public.saves (
  id          text primary key,                            -- playerId
  key_hash    text        not null,                        -- sha256 секретного ключа игрока (сам ключ на сервере не хранится)
  score       integer     not null default 0,              -- «счёт прогресса» — защита от затирания сохранения менее продвинутым
  rev         integer     not null default 1,              -- номер ревизии
  data        jsonb       not null,                        -- сохранение игры
  updated_at  timestamptz not null default now()
);

-- Устаревшая таблица (читается только для миграции названий/гербов кланов)
create table if not exists public.clan_meta (
  id      text primary key,
  name    text,
  emblem  jsonb
);

create index if not exists clans_updated_idx    on public.clans    (updated_at desc);
create index if not exists profiles_updated_idx on public.profiles (updated_at desc);

-- ВАЖНО про доступ.
-- Сервер ходит в Supabase ключом service_role: он обходит RLS, политики не нужны.
-- Чтобы никто не мог читать/писать таблицы напрямую через публичный ключ anon, включаем RLS и НЕ создаём политик:
alter table public.profiles   enable row level security;
alter table public.clans      enable row level security;
alter table public.saves      enable row level security;
alter table public.clan_meta  enable row level security;

-- Исправление ошибки «null value in column "data" of relation "saves"» (сброс привязки писал строку без data)
alter table public.saves alter column data set default '{}'::jsonb;

-- Заказы VK Play (платежи). Сервер ходит service_role-ключом, политики не нужны.
create table if not exists public.orders (
  id          text primary key,                            -- orderId
  data        jsonb       not null default '{}'::jsonb,    -- заказ: игрок, товар, статус, tid платежа
  updated_at  timestamptz not null default now()
);
alter table public.orders enable row level security;

create table if not exists public.event_attempts (
 id text primary key, data jsonb not null
);
alter table public.event_attempts enable row level security;
revoke all on public.event_attempts from anon, authenticated;
grant select, insert, update on public.event_attempts to service_role;


-- Server-owned moderation registry. Never expose to browser clients.
create table if not exists public.player_bans (
  id text primary key, reason text not null, banned_at timestamptz not null default now()
);
alter table public.player_bans enable row level security;
revoke all on public.player_bans from anon, authenticated, public;
grant select,insert,update,delete on public.player_bans to service_role;
