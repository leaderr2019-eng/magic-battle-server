-- Requires economy-v2.sql. Additive migration; no existing rows modified.
begin;
create or replace function public.mb_economy_action(p_player text,p_rev integer,p_data jsonb,p_score integer,p_id text,p_result jsonb,p_clan jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare sv public.saves%rowtype;
begin
  select * into sv from public.saves where id=p_player for update;
  if not found or sv.rev<>p_rev then raise exception 'stale save revision'; end if;
  if exists(select 1 from public.economy_receipts where id=p_id) then raise exception 'duplicate economy receipt'; end if;
  if p_clan is not null or (p_result->>'playerId') is distinct from p_player
    or (p_result->>'id') is distinct from p_id or p_result->>'fingerprint' is null
    or (p_data->>'_bossRev')::bigint is distinct from coalesce((sv.data->>'_bossRev')::bigint,0)+1
    or p_data->'_yooCreditRev' is distinct from sv.data->'_yooCreditRev'
    or p_data->'_yaCreditRev' is distinct from sv.data->'_yaCreditRev'
    or p_data->'_yooHeroes' is distinct from sv.data->'_yooHeroes'
    or p_data->'_yaHeroes' is distinct from sv.data->'_yaHeroes'
    or p_data->'paidOrders' is distinct from sv.data->'paidOrders'
    or not (p_data->'unlocked' @> sv.data->'unlocked')
    or (p_result->>'kind'<>'battle_finish' and p_data->'unlocked' is distinct from sv.data->'unlocked')
    or p_data->'ckeys' is distinct from sv.data->'ckeys'
    or (p_result->>'kind'<>'battle_finish' and (p_data->'progress' is distinct from sv.data->'progress'
    or p_data->'bosses' is distinct from sv.data->'bosses'
    or p_data->'col' is distinct from sv.data->'col')) then
    raise exception 'invalid economy action';
  end if;
  update public.saves set data=p_data,score=greatest(score,p_score),rev=rev+1,updated_at=now() where id=p_player;
  insert into public.economy_receipts(id,data) values(p_id,p_result);
  return jsonb_build_object('rev',sv.rev+1,'score',greatest(sv.score,p_score));
end $$;
revoke all on function public.mb_economy_action(text,integer,jsonb,integer,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.mb_economy_action(text,integer,jsonb,integer,text,jsonb,jsonb) to service_role;
commit;
