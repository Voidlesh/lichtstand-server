-- Profile bei Anthropic, deren Konto gelöscht ist, egal auf welchem Weg. Sie bleiben hier, bis Anthropic das Löschen
-- bestätigt hat. Ohne Bezug zum Konto.
create table public.deleted_profiles (
  profile text primary key,
  tried_at timestamptz
);
alter table public.deleted_profiles enable row level security;
revoke all on public.deleted_profiles from anon, authenticated;
grant select, insert, update, delete on public.deleted_profiles to service_role;

create function intern.note_profile() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.deleted_profiles (profile) values (old.anthropic_profile) on conflict do nothing;
  return null;
end
$$;
create trigger note_profile after delete on public.accounts
for each row when (old.anthropic_profile is not null) execute function intern.note_profile();

-- Die nächsten zum Löschen. Ein gescheiterter Versuch wartet eine Stunde, zwei Aufrufe bekommen nie dasselbe.
create function public.profiles_to_delete() returns text[]
language sql volatile security definer set search_path = ''
as $$
  with chosen as (
    select profile from public.deleted_profiles
    where tried_at is null or tried_at < now() - interval '1 hour'
    order by tried_at nulls first limit 5 for update skip locked
  ), tried as (
    update public.deleted_profiles d set tried_at = now() from chosen where d.profile = chosen.profile
    returning d.profile
  )
  select coalesce(array_agg(profile), '{}') from tried
$$;
grant execute on function public.profiles_to_delete() to service_role;
