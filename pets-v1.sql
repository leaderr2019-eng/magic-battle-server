-- Additive, safe to re-run. Apply before deploying 2.7.0. No existing save is rewritten.
begin;
create table if not exists public.pet_receipts (id text primary key, data jsonb not null);
alter table public.pet_receipts enable row level security;
revoke all on public.pet_receipts from public, anon, authenticated;
grant select,insert on public.pet_receipts to service_role;
create index if not exists pet_receipts_player on public.pet_receipts ((data->>'playerId'));

create or replace function public.mb_pet_commit(p_player text,p_rev integer,p_data jsonb,p_id text,p_receipt jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare sv public.saves%rowtype;
begin
  select * into sv from public.saves where id=p_player for update;
  if not found or sv.rev<>p_rev then raise exception 'stale save revision'; end if;
  if exists(select 1 from public.pet_receipts where id=p_id) then raise exception 'duplicate pet receipt'; end if;
  if coalesce((p_data->>'_petRev')::bigint,0)<>coalesce((sv.data->>'_petRev')::bigint,0)+1
    or p_data->'_pets' is null or p_receipt->>'playerId' is distinct from p_player
  then raise exception 'invalid pet revision'; end if;
  insert into public.pet_receipts(id,data) values(p_id,p_receipt);
  update public.saves set data=p_data,rev=rev+1,updated_at=now() where id=p_player;
  return jsonb_build_object('rev',sv.rev+1,'score',sv.score);
end $$;
revoke all on function public.mb_pet_commit(text,integer,jsonb,text,jsonb) from public, anon, authenticated;
grant execute on function public.mb_pet_commit(text,integer,jsonb,text,jsonb) to service_role;

-- A delayed regular save/payment cannot overwrite a committed pet state.
create or replace function public.mb_pet_save_guard() returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  if old.data ? '_petRev' then
    if coalesce((new.data->>'_petRev')::bigint,-1)<(old.data->>'_petRev')::bigint
      or (new.rev<=old.rev and new.data is distinct from old.data)
      or ((new.data->>'_petRev')::bigint=(old.data->>'_petRev')::bigint and new.data->'_pets' is distinct from old.data->'_pets')
    then raise exception 'stale save revision'; end if;
  end if;
  return new;
end $$;
drop trigger if exists mb_pet_save_guard on public.saves;
create trigger mb_pet_save_guard before update on public.saves for each row execute function public.mb_pet_save_guard();
commit;
