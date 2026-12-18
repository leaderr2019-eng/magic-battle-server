-- Astoria: only Yandex Games accounts. No existing records modified.
begin;
create table if not exists public.astoria_yandex_receipts (
  token text primary key,
  player_id text not null,
  product text not null,
  delivery_rev integer not null,
  credited_at timestamptz not null default now()
);
alter table public.astoria_yandex_receipts enable row level security;
revoke all on public.astoria_yandex_receipts from public, anon, authenticated;
grant select,insert on public.astoria_yandex_receipts to service_role;
create or replace function public.astoria_yandex_ready() returns boolean
language sql stable security invoker set search_path='' as $$ select true $$;
revoke all on function public.astoria_yandex_ready() from public,anon,authenticated;
grant execute on function public.astoria_yandex_ready() to service_role;

-- Scope additional revision protection to Yandex accounts only.
create or replace function public.astoria_yandex_guard() returns trigger
language plpgsql set search_path='' as $$
begin
  if old.id !~ '^ya_[a-f0-9]{48}$' then return new; end if;
  if new.data is distinct from old.data or new.rev is distinct from old.rev then
    if new.rev <> old.rev+1 then raise exception 'stale save revision' using errcode='40001'; end if;
    if coalesce((new.data->>'_yaCreditRev')::bigint,0) < coalesce((old.data->>'_yaCreditRev')::bigint,0) then
      raise exception 'stale purchase revision' using errcode='40001';
    end if;
    if not coalesce(new.data->'unlocked','[]'::jsonb) @> coalesce(old.data->'_yaHeroes','[]'::jsonb) then
      raise exception 'stale purchase revision' using errcode='40001';
    end if;
  end if;
  return new;
end; $$;
drop trigger if exists astoria_yandex_guard on public.saves;
create trigger astoria_yandex_guard before update on public.saves for each row execute function public.astoria_yandex_guard();

-- All receipts and rewards committed within one transaction; save row locked.
create or replace function public.astoria_yandex_credit(p_player text,p_purchases jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare s public.saves%rowtype; entry jsonb; tok text; prod text; n bigint; h text; d jsonb;
  existing public.astoria_yandex_receipts%rowtype; tokens jsonb:='[]'; changed boolean:=false; inserted integer; bal bigint;
begin
  if p_player !~ '^ya_[a-f0-9]{48}$' or jsonb_typeof(p_purchases)<>'array' or jsonb_array_length(p_purchases)>500 then raise exception 'invalid request'; end if;
  select * into s from public.saves where id=p_player for update;
  if not found or s.data->>'v' is distinct from '1' then raise exception 'save missing'; end if;
  d:=s.data;
  for entry in select value from jsonb_array_elements(p_purchases) loop
    tok:=entry->>'token'; prod:=entry->>'product';
    if tok is null or length(tok)<8 or length(tok)>256 then raise exception 'invalid token'; end if;
    n:=case prod when 'gems_100' then 100 when 'gems_550' then 550 when 'gems_1200' then 1200 when 'gems_3000' then 3000 else null end;
    h:=case prod when 'hero_yarra' then 'archer' when 'hero_hryundel' then 'boar' else null end;
    if n is null and h is null then raise exception 'unknown product'; end if;
    insert into public.astoria_yandex_receipts(token,player_id,product,delivery_rev)
      values(tok,p_player,prod,s.rev+1) on conflict(token) do nothing;
    get diagnostics inserted = row_count;
    if inserted=0 then
      select * into existing from public.astoria_yandex_receipts where token=tok;
      if existing.player_id<>p_player or existing.product<>prod then raise exception 'receipt belongs to another account'; end if;
    else
      if n is not null then
        bal:=(d->>'gems')::bigint;
        if bal is null or bal<0 then raise exception 'invalid balance'; end if;
        d:=jsonb_set(d,'{gems}',to_jsonb(bal+n));
      else
        if not coalesce(d->'unlocked','[]'::jsonb) @> jsonb_build_array(h) then
          d:=jsonb_set(d,'{unlocked}',coalesce(d->'unlocked','[]'::jsonb)||jsonb_build_array(h));
        end if;
        if not coalesce(d->'_yaHeroes','[]'::jsonb) @> jsonb_build_array(h) then
          d:=jsonb_set(d,'{_yaHeroes}',coalesce(d->'_yaHeroes','[]'::jsonb)||jsonb_build_array(h));
        end if;
      end if;
      changed:=true;
    end if;
    if n is not null then tokens:=tokens||jsonb_build_array(tok); end if;
  end loop;
  if changed then
    d:=jsonb_set(d,'{_yaCreditRev}',to_jsonb(s.rev+1));
    update public.saves set data=d,rev=s.rev+1,updated_at=clock_timestamp() where id=p_player
      returning * into s;
  end if;
  return jsonb_build_object('ok',true,'changed',changed,'tokens',tokens,'rev',s.rev,'score',s.score,'data',s.data);
end; $$;
revoke all on function public.astoria_yandex_credit(text,jsonb) from public,anon,authenticated;
grant execute on function public.astoria_yandex_credit(text,jsonb) to service_role;
commit;
