create table if not exists public.yookassa_orders (id text primary key, data jsonb not null);
alter table public.yookassa_orders enable row level security;
revoke all on public.yookassa_orders from public, anon, authenticated;
grant select, insert, update on public.yookassa_orders to service_role;
