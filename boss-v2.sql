-- Additive migration. Run once before server deploy. No edits to existing gameplay rows.
begin;
create table if not exists public.combat_audit (id text primary key,data jsonb not null);
alter table public.combat_audit enable row level security;
revoke all on public.combat_audit from public,anon,authenticated;
grant select,insert,update on public.combat_audit to service_role;
create table if not exists public.boss_active (
  id text primary key, data jsonb not null
);
create table if not exists public.boss_receipts (
  id text primary key, data jsonb not null
);
alter table public.boss_active enable row level security;
alter table public.boss_receipts enable row level security;
revoke all on public.boss_active, public.boss_receipts from public, anon, authenticated;
grant select,insert,update,delete on public.boss_active, public.boss_receipts to service_role;
create index if not exists boss_receipts_player on public.boss_receipts ((data->>'playerId'));
create index if not exists boss_receipts_ts on public.boss_receipts (((data->>'ts')::bigint));

create or replace function public.mb_boss_commit(p_player text,p_rev integer,p_data jsonb,p_score integer,p_mode text,p_id text,p_session jsonb,p_result jsonb,p_clan jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare sv public.saves%rowtype; a jsonb; receipt jsonb;
begin
  select * into sv from public.saves where id=p_player for update;
  if not found or sv.rev<>p_rev then raise exception 'stale save revision'; end if;
  select data into receipt from public.boss_receipts where id=p_id;
  if found then raise exception 'duplicate boss receipt'; end if;
  select data into a from public.boss_active where id=p_player for update;
  if p_mode='start' then
    if a is not null and (a->>'expiresAt')::bigint > (p_session->>'startedAt')::bigint and a->>'week'=p_session->>'week' then raise exception 'boss active'; end if;
    insert into public.boss_active(id,data) values(p_player,p_session) on conflict(id) do update set data=excluded.data;
  elsif p_mode='finish' then
    if a is null or a->>'id'<>p_id then raise exception 'boss session missing'; end if;
    if p_clan is not null then
      update public.clans set data=p_clan,updated_at=now() where id=p_clan->>'id';
      if not found then raise exception 'boss clan missing'; end if;
    end if;
    insert into public.boss_receipts(id,data) values(p_id,p_result);
    delete from public.boss_active where id=p_player;
  elsif p_mode in ('buy','claim') then
    insert into public.boss_receipts(id,data) values(p_id,p_result);
  else raise exception 'invalid boss operation';
  end if;
  update public.saves set data=p_data,score=greatest(score,p_score),rev=rev+1,updated_at=now() where id=p_player;
  return jsonb_build_object('rev',sv.rev+1,'score',greatest(sv.score,p_score));
end $$;
revoke all on function public.mb_boss_commit(text,integer,jsonb,integer,text,text,jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.mb_boss_commit(text,integer,jsonb,integer,text,text,jsonb,jsonb,jsonb) to service_role;

-- Protect committed keys/rewards against delayed writes from another device or payment.
create or replace function public.mb_boss_save_guard() returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  if old.data ? '_bossRev' then
    if coalesce((new.data->>'_bossRev')::bigint,-1)<(old.data->>'_bossRev')::bigint
      or (new.rev<=old.rev and new.data is distinct from old.data)
      or ((new.data->>'_bossRev')::bigint=(old.data->>'_bossRev')::bigint and new.data->'ckeys' is distinct from old.data->'ckeys') then
      raise exception 'stale save revision';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists mb_boss_save_guard on public.saves;
create trigger mb_boss_save_guard before update on public.saves for each row execute function public.mb_boss_save_guard();
commit;
