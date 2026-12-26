-- Isolated Telegram outbox; no changes to balances, progress or payment delivery.
begin;
create table if not exists public.astoria_purchase_notifications (
  id text primary key,
  platform text not null,
  player_id text not null,
  product text not null,
  amount text,
  currency text,
  created_at timestamptz not null default now(),
  next_attempt timestamptz not null default now(),
  attempts integer not null default 0,
  lease text,
  sent_at timestamptz,
  last_error text
);
alter table public.astoria_purchase_notifications enable row level security;
revoke all on public.astoria_purchase_notifications from public, anon, authenticated;
grant select,insert,update on public.astoria_purchase_notifications to service_role;
create index if not exists astoria_notify_pending_idx on public.astoria_purchase_notifications(next_attempt) where sent_at is null;
create or replace function public.astoria_notify_enqueue(p_id text,p_platform text,p_player text,p_product text,p_amount text,p_currency text)
returns boolean language sql security invoker set search_path='' as $$
  insert into public.astoria_purchase_notifications(id,platform,player_id,product,amount,currency)
  values(p_id,p_platform,p_player,p_product,p_amount,p_currency)
  on conflict(id) do nothing returning true
$$;
create or replace function public.astoria_notify_claim(p_lease text)
returns setof public.astoria_purchase_notifications language sql security invoker set search_path='' as $$
  with picked as (
    select id from public.astoria_purchase_notifications
    where sent_at is null and next_attempt <= clock_timestamp()
    order by next_attempt,created_at limit 1 for update skip locked
  )
  update public.astoria_purchase_notifications n
  set lease=p_lease,attempts=n.attempts+1,next_attempt=clock_timestamp()+interval '2 minutes'
  from picked where n.id=picked.id returning n.*
$$;
create or replace function public.astoria_notify_finish(p_id text,p_lease text,p_ok boolean,p_delay integer,p_error text)
returns void language sql security invoker set search_path='' as $$
  update public.astoria_purchase_notifications
  set sent_at=case when p_ok then clock_timestamp() else null end,
      next_attempt=clock_timestamp()+make_interval(secs=>greatest(5,least(p_delay,86400))),
      lease=null,last_error=case when p_ok then null else left(p_error,200) end
  where id=p_id and lease=p_lease and sent_at is null
$$;
revoke all on function public.astoria_notify_enqueue(text,text,text,text,text,text),public.astoria_notify_claim(text),public.astoria_notify_finish(text,text,boolean,integer,text) from public,anon,authenticated;
grant execute on function public.astoria_notify_enqueue(text,text,text,text,text,text),public.astoria_notify_claim(text),public.astoria_notify_finish(text,text,boolean,integer,text) to service_role;

-- VK and Yandex records are already written through verified server handlers.
-- Capture only new paid orders or new receipts, never a historical backfill.
create or replace function public.astoria_notify_vk() returns trigger
language plpgsql security invoker set search_path='' as $$
declare d jsonb:=new.data; kind text;
begin
  if d->>'status' not in ('paid','delivered') or coalesce(d->>'test','false')<>'false'
    or coalesce(d->>'tid','')='' or coalesce(d->>'playerId','')='' then return new; end if;
  if TG_OP='UPDATE' then
    if old.data->>'status' in ('paid','delivered','refunded','cancelled','canceled') then return new; end if;
  end if;
  kind:=case when d->>'currency'='VOTES' then 'vk_games' else 'vk_play' end;
  perform public.astoria_notify_enqueue(kind||':'||new.id,kind,d->>'playerId',d->>'product',
    coalesce(d->>'paidSum',d->>'amount'),case when kind='vk_games' then 'VOTES' else 'RUB' end);
  return new;
exception when others then
  raise warning 'Astoria notification queue: VK (%).',sqlstate;
  return new;
end $$;
create or replace function public.astoria_notify_yandex() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  perform public.astoria_notify_enqueue('yandex:'||new.token,'yandex',new.player_id,new.product,null,null);
  return new;
exception when others then
  raise warning 'Astoria notification queue: Yandex (%).',sqlstate;
  return new;
end $$;
revoke all on function public.astoria_notify_vk(),public.astoria_notify_yandex() from public,anon,authenticated;
grant execute on function public.astoria_notify_vk(),public.astoria_notify_yandex() to service_role;
drop trigger if exists astoria_notify_vk on public.orders;
create trigger astoria_notify_vk after insert or update on public.orders for each row execute function public.astoria_notify_vk();
drop trigger if exists astoria_notify_yandex on public.astoria_yandex_receipts;
create trigger astoria_notify_yandex after insert on public.astoria_yandex_receipts for each row execute function public.astoria_notify_yandex();
commit;
