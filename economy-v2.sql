-- Additive pilot migration. No updates to existing saves, clans or purchases.
begin;
create table if not exists public.economy_receipts (
  id text primary key, data jsonb not null
);
alter table public.economy_receipts enable row level security;
revoke all on public.economy_receipts from public, anon, authenticated;
grant select,insert on public.economy_receipts to service_role;
create index if not exists economy_receipts_player on public.economy_receipts ((data->>'playerId'));
create or replace function public.mb_economy_donate(p_player text,p_rev integer,p_data jsonb,p_score integer,p_id text,p_result jsonb,p_clan jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare sv public.saves%rowtype; cl public.clans%rowtype; n integer;
begin
  select * into sv from public.saves where id=p_player for update;
  if not found or sv.rev<>p_rev then raise exception 'stale save revision'; end if;
  if exists(select 1 from public.economy_receipts where id=p_id) then raise exception 'duplicate economy receipt'; end if;
  select * into cl from public.clans where id=p_clan->>'id' for update;
  if not found or not exists(select 1 from jsonb_array_elements(cl.data->'members') m where m->>'id'=p_player) then raise exception 'economy clan missing'; end if;
  n:=(p_result->>'count')::integer;
  if n is null or n<1 or n>50 or (p_result->>'playerId') is distinct from p_player
    or (p_result->>'clanId') is distinct from cl.id
    or (p_result->>'id') is distinct from p_id
    or (sv.data->>'ore')::bigint < 20*n
    or (p_data->>'ore')::bigint is distinct from (sv.data->>'ore')::bigint-20*n
    or (p_data->>'_bossRev')::bigint is distinct from coalesce((sv.data->>'_bossRev')::bigint,0)+1
    or (p_data - 'ore' - '_bossRev') is distinct from (sv.data - 'ore' - '_bossRev') then
    raise exception 'invalid donation';
  end if;
  update public.clans set data=p_clan,updated_at=now() where id=cl.id;
  update public.saves set data=p_data,score=greatest(score,p_score),rev=rev+1,updated_at=now() where id=p_player;
  insert into public.economy_receipts(id,data) values(p_id,p_result);
  return jsonb_build_object('rev',sv.rev+1,'score',greatest(sv.score,p_score));
end $$;
revoke all on function public.mb_economy_donate(text,integer,jsonb,integer,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.mb_economy_donate(text,integer,jsonb,integer,text,jsonb,jsonb) to service_role;
commit;
