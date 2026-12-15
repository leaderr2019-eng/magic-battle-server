create table if not exists public.event_attempts (
 id text primary key, data jsonb not null
);
alter table public.event_attempts enable row level security;
revoke all on public.event_attempts from anon, authenticated;
grant select, insert, update on public.event_attempts to service_role;
