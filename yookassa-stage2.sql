-- Atomic verification ledger. Does not grant currency or modify saves.
create or replace function public.yookassa_record_verified(order_id text, payment_id text, payment_status text, refund_data jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare o jsonb; refunds jsonb;
begin
  select data into o from public.yookassa_orders where id=order_id for update;
  if not found then return jsonb_build_object('ok',true,'ignored',true); end if;
  if o->>'paymentId' is not null and o->>'paymentId' <> payment_id then raise exception 'payment mismatch'; end if;
  if payment_status not in ('paid_verified','canceled','pending') then raise exception 'invalid status'; end if;
  if o->>'status' in ('paid_verified','canceled','delivered') then payment_status := o->>'status'; end if;
  refunds := coalesce(o->'refunds','{}'::jsonb);
  if refund_data is not null then refunds := refunds || jsonb_build_object(refund_data->>'id',refund_data); end if;
  o := o || jsonb_build_object('paymentId',payment_id,'status',payment_status,'refunds',refunds,'checkedAt',floor(extract(epoch from clock_timestamp())*1000));
  update public.yookassa_orders set data=o where id=order_id;
  return jsonb_build_object('ok',true,'status',payment_status);
end; $$;
revoke all on function public.yookassa_record_verified(text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.yookassa_record_verified(text,text,text,jsonb) to service_role;
