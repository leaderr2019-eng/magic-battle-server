create or replace function public.yookassa_reserve_order(order_id text, order_data jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare o jsonb;
begin
 insert into public.yookassa_orders(id,data) values(order_id,order_data) on conflict(id) do nothing;
 select data into o from public.yookassa_orders where id=order_id;
 return o;
end; $$;
revoke all on function public.yookassa_reserve_order(text,jsonb) from public, anon, authenticated;
grant execute on function public.yookassa_reserve_order(text,jsonb) to service_role;
