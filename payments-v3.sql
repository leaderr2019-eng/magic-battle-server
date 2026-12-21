-- Additive migration. Does NOT credit historical orders or alter existing saves.
begin;
create table if not exists public.payment_v3_receipts (
  provider text not null, receipt_id text not null, player_id text not null,
  product text not null, nonce text, delivery_rev integer not null,
  credited_at timestamptz not null default now(), primary key(provider,receipt_id)
);
alter table public.payment_v3_receipts enable row level security;
revoke all on public.payment_v3_receipts from public,anon,authenticated;
grant select,insert on public.payment_v3_receipts to service_role;
-- A provider may issue two genuinely paid receipts with the same developerPayload.
-- Deduplicate by purchase ID, not nonce, so neither payment is lost.
create or replace function public.mb_payment_v3_credit(p_player text,p_provider text,p_id text,p_product text,p_nonce text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare s public.saves%rowtype; o jsonb; d jsonb; r public.payment_v3_receipts%rowtype; n integer; h text; prod text;
begin
  if p_provider not in ('vk','pikabu') or p_id is null or length(p_id)>256 then raise exception 'invalid receipt'; end if;
  select * into s from public.saves where id=p_player for update;
  if not found or s.data->>'v' is distinct from '1' then raise exception 'save missing'; end if;
  select * into r from public.payment_v3_receipts where provider=p_provider and receipt_id=p_id;
  if found then
    if r.player_id<>p_player or (p_provider='pikabu' and (r.product<>p_product or r.nonce is distinct from p_nonce)) then raise exception 'receipt mismatch'; end if;
    return jsonb_build_object('ok',true,'duplicate',true,'rev',s.rev,'score',s.score,'data',s.data);
  end if;
  if p_provider='vk' then
    select data into o from public.orders where id=p_id for update;
    if not found or o->>'playerId' is distinct from p_player or o->>'status' is distinct from 'paid' or o->>'deliveryMode' is distinct from 'server_v3' then raise exception 'order not eligible'; end if;
    prod:=o->>'product';
  else
    if p_nonce is null or length(p_nonce)<>36 then raise exception 'invalid receipt'; end if;
    prod:=p_product;
  end if;
  n:=case prod when 'gems_100' then 100 when 'gems_550' then 550 when 'gems_1200' then 1200 when 'gems_3000' then 3000 else null end;
  h:=case prod when 'hero_archer' then 'archer' when 'hero_boar' then 'boar' else null end;
  if n is null and h is null then raise exception 'unknown product'; end if;
  d:=s.data;
  if n is not null then
    if (d->>'gems')::bigint is null or (d->>'gems')::bigint<0 or (d->>'gems')::bigint+n>1000000000 then raise exception 'invalid balance'; end if;
    d:=jsonb_set(d,'{gems}',to_jsonb((d->>'gems')::bigint+n));
  else
    if not coalesce(d->'unlocked','[]'::jsonb) @> jsonb_build_array(h) then d:=jsonb_set(d,'{unlocked}',coalesce(d->'unlocked','[]'::jsonb)||jsonb_build_array(h)); end if;
    if not coalesce(d->'_payHeroes','[]'::jsonb) @> jsonb_build_array(h) then d:=jsonb_set(d,'{_payHeroes}',coalesce(d->'_payHeroes','[]'::jsonb)||jsonb_build_array(h)); end if;
  end if;
  d:=jsonb_set(d,'{_payCreditRev}',to_jsonb(s.rev+1));
  insert into public.payment_v3_receipts(provider,receipt_id,player_id,product,nonce,delivery_rev) values(p_provider,p_id,p_player,prod,p_nonce,s.rev+1);
  update public.saves set data=d,rev=s.rev+1,updated_at=clock_timestamp() where id=p_player returning * into s;
  if p_provider='vk' then update public.orders set data=o||jsonb_build_object('status','delivered','deliveryRev',s.rev,'ackAt',floor(extract(epoch from clock_timestamp())*1000)),updated_at=clock_timestamp() where id=p_id; end if;
  return jsonb_build_object('ok',true,'duplicate',false,'rev',s.rev,'score',s.score,'data',s.data);
end $$;
revoke all on function public.mb_payment_v3_credit(text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.mb_payment_v3_credit(text,text,text,text,text) to service_role;
create or replace function public.mb_payment_v3_guard() returns trigger language plpgsql set search_path='' as $$
begin
  if old.data ? '_payCreditRev' and (new.data is distinct from old.data or new.rev is distinct from old.rev) then
    if new.rev<>old.rev+1 or coalesce((new.data->>'_payCreditRev')::bigint,-1)<(old.data->>'_payCreditRev')::bigint
      or not coalesce(new.data->'unlocked','[]'::jsonb) @> coalesce(old.data->'_payHeroes','[]'::jsonb)
      or not coalesce(new.data->'_payHeroes','[]'::jsonb) @> coalesce(old.data->'_payHeroes','[]'::jsonb) then
      raise exception 'stale purchase revision' using errcode='40001';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists mb_payment_v3_guard on public.saves;
create trigger mb_payment_v3_guard before update on public.saves for each row execute function public.mb_payment_v3_guard();
commit;
