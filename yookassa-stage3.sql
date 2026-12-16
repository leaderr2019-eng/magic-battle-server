-- Apply before deploying Stage 3. No existing balances are modified by migration.
begin;
create or replace function public.yookassa_guard_save() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.data is distinct from old.data or new.rev is distinct from old.rev then
    if new.rev <> old.rev + 1 then raise exception 'stale save revision' using errcode='40001'; end if;
    if old.data ? '_yooCreditRev' and (not (new.data ? '_yooCreditRev') or (new.data->>'_yooCreditRev')::bigint < (old.data->>'_yooCreditRev')::bigint) then
      raise exception 'stale purchase revision' using errcode='40001';
    end if;
  end if;
  return new;
end; $$;
drop trigger if exists yookassa_guard_save on public.saves;
create trigger yookassa_guard_save before update on public.saves for each row execute function public.yookassa_guard_save();
create or replace function public.yookassa_deliver(order_id text) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare o jsonb; s public.saves%rowtype; n bigint; balance bigint;
begin
  select data into o from public.yookassa_orders where id=order_id for update;
  if not found then return jsonb_build_object('ok',true,'ignored',true); end if;
  if o->>'status' = 'delivered' then return jsonb_build_object('ok',true,'status','delivered'); end if;
  if o->>'status' <> 'paid_verified' or coalesce(o->'refunds','{}'::jsonb) <> '{}'::jsonb then return jsonb_build_object('ok',true,'status',o->>'status'); end if;
  n := (o->>'gems')::bigint;
  if n is null or n not in (100,550,1200,3000) then raise exception 'invalid gems'; end if;
  select * into s from public.saves where id=o->>'playerId' for update;
  if not found then raise exception 'save missing'; end if;
  balance := (s.data->>'gems')::bigint;
  if balance is null or balance < 0 then raise exception 'invalid balance'; end if;
  update public.saves set data=jsonb_set(jsonb_set(s.data,'{gems}',to_jsonb(balance+n)),'{_yooCreditRev}',to_jsonb(s.rev+1)), rev=s.rev+1, updated_at=clock_timestamp() where id=s.id;
  update public.yookassa_orders set data=o || jsonb_build_object('status','delivered','deliveredAt',floor(extract(epoch from clock_timestamp())*1000),'deliveryRev',s.rev+1) where id=order_id;
  return jsonb_build_object('ok',true,'status','delivered');
end; $$;
revoke all on function public.yookassa_deliver(text) from public, anon, authenticated;
grant execute on function public.yookassa_deliver(text) to service_role;
commit;
