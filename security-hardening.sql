-- Review and apply only after confirming all production clients use the game API,
-- and the Render API uses service_role. Preserves service_role access.
begin;
drop policy if exists "Server full access" on public.profiles;
drop policy if exists "Server full access" on public.clans;
drop policy if exists "Server full access" on public.clan_meta;
revoke all on public.profiles,public.clans,public.clan_meta from anon,authenticated,public;
grant select,insert,update,delete on public.profiles,public.clans,public.clan_meta to service_role;
commit;
