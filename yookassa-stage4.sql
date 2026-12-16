-- Manual receipt tracking; does not issue fiscal receipts or modify balances.
create or replace function public.yookassa_mark_receipt(order_id text, receipt_ref text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare o jsonb;
begin
 select data into o from public.yookassa_orders where id=order_id for update;
 if not found then raise exception 'order not found'; end if;
 if o->>'status' not in ('paid_verified','delivered') then raise exception 'not paid'; end if;
 if receipt_ref is null or length(trim(receipt_ref)) not between 1 and 300 then raise exception 'invalid receipt reference'; end if;
 if o ? 'receipt' then
   if o->'receipt'->>'ref' <> receipt_ref then raise exception 'receipt already recorded'; end if;
   return jsonb_build_object('ok',true);
 end if;
 update public.yookassa_orders set data=o || jsonb_build_object('receipt',jsonb_build_object('ref',receipt_ref,'markedAt',floor(extract(epoch from clock_timestamp())*1000))) where id=order_id;
 return jsonb_build_object('ok',true);
end; $$;
revoke all on function public.yookassa_mark_receipt(text,text) from public, anon, authenticated;
grant execute on function public.yookassa_mark_receipt(text,text) to service_role;
