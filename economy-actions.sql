-- Requires economy-v2.sql. Additive migration; no existing rows modified.
begin;
create or replace function public.mb_economy_action(p_player text,p_rev integer,p_data jsonb,p_score integer,p_id text,p_result jsonb,p_clan jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare sv public.saves%rowtype; cl public.clans%rowtype; k text; idx integer; threshold integer;
begin
  select * into sv from public.saves where id=p_player for update;
  if not found or sv.rev<>p_rev then raise exception 'stale save revision'; end if;
  if exists(select 1 from public.economy_receipts where id=p_id) then raise exception 'duplicate economy receipt'; end if;
  if (p_result->>'playerId') is distinct from p_player
    or (p_result->>'id') is distinct from p_id or p_result->>'fingerprint' is null
    or (p_data->>'_bossRev')::bigint is distinct from coalesce((sv.data->>'_bossRev')::bigint,0)+1
    or p_data->'_payCreditRev' is distinct from sv.data->'_payCreditRev'
    or p_data->'_payHeroes' is distinct from sv.data->'_payHeroes'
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
  if p_result->>'kind'='clan_create' then
    if p_clan is null or p_clan->>'id' is distinct from p_result->>'clanId'
      or (sv.data->>'gems')::bigint<100 or (p_data->>'gems')::bigint is distinct from (sv.data->>'gems')::bigint-100 then raise exception 'invalid clan creation'; end if;
    perform pg_advisory_xact_lock(27003);
    if exists(select 1 from public.clans c where c.id=p_clan->>'id' or lower(c.data->>'name')=lower(p_clan->>'name') or (not coalesce((c.data->>'system')::boolean,false) and c.data->'members' @> jsonb_build_array(jsonb_build_object('id',p_player)))) then raise exception 'clan already exists'; end if;
    if not p_clan->'members' @> jsonb_build_array(jsonb_build_object('id',p_player,'role','leader')) then raise exception 'invalid clan leader'; end if;
    insert into public.clans(id,data,updated_at) values(p_clan->>'id',p_clan,now());
  elsif p_result->>'kind'='clan_chest' then
    select * into cl from public.clans where id=p_clan->>'id' for update;
    idx:=(p_result->>'index')::integer;threshold:=case idx when 0 then 150 when 1 then 375 when 2 then 750 else null end;k:=p_player||'_'||idx;
    if not found or threshold is null or cl.data->>'bossWeek' is distinct from p_clan->>'bossWeek'
      or not cl.data->'members' @> jsonb_build_array(jsonb_build_object('id',p_player))
      or coalesce((cl.data->>'actPts')::integer,0)<threshold or cl.data->'actClaimed' ? k
      or not p_clan->'actClaimed' ? k then raise exception 'invalid clan claim'; end if;
    update public.clans set data=p_clan,updated_at=now() where id=cl.id;
  elsif p_clan is not null then raise exception 'invalid clan action';
  end if;
  update public.saves set data=p_data,score=greatest(score,p_score),rev=rev+1,updated_at=now() where id=p_player;
  insert into public.economy_receipts(id,data) values(p_id,p_result);
  return jsonb_build_object('rev',sv.rev+1,'score',greatest(sv.score,p_score));
end $$;
revoke all on function public.mb_economy_action(text,integer,jsonb,integer,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.mb_economy_action(text,integer,jsonb,integer,text,jsonb,jsonb) to service_role;
commit;
