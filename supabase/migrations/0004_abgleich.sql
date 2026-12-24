-- Abgleich: Kopie der freigegebenen Bereiche, nur verschlüsselt (_shared/crypto.ts). Ohne Freigabe liegt hier nichts.
create table public.areas (
  user_id uuid not null references public.accounts on delete cascade,
  area text not null,
  as_of timestamptz not null,
  schema int not null,
  payload bytea not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, area)
);
alter table public.areas enable row level security;
revoke all on public.areas from anon, authenticated;
grant select, insert, update, delete on public.areas to service_role;

-- Wann zuletzt eine Freigabe beendet wurde. Ein Hochladen, das davor begann, darf nichts mehr hinschreiben.
alter table public.accounts add column sharing_stopped_at timestamptz;

-- Zeit der Datenbank, sonst entschieden verschieden gehende Uhren.
create function public.start_upload() returns timestamptz
language sql volatile security definer set search_path = ''
as $$ select clock_timestamp() $$;

-- Falsch, wenn seit p_started eine Freigabe endete oder es das Konto nicht mehr gibt.
create function public.save_area(
  p_user uuid, p_area text, p_started timestamptz, p_schema int, p_as_of timestamptz, p_payload bytea
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_stopped timestamptz;
begin
  -- Dieselbe Sperre wie stop_sharing: Eines von beiden kommt immer ganz zuerst.
  select sharing_stopped_at into v_stopped from public.accounts where user_id = p_user for update;
  if not found or v_stopped >= p_started then
    return false;
  end if;
  insert into public.areas (user_id, area, schema, as_of, payload, updated_at)
  values (p_user, p_area, p_schema, p_as_of, p_payload, now())
  on conflict (user_id, area) do update set
    schema = excluded.schema, as_of = excluded.as_of, payload = excluded.payload, updated_at = excluded.updated_at;
  return true;
end
$$;
grant execute on function public.start_upload(),
  public.save_area(uuid, text, timestamptz, int, timestamptz, bytea) to service_role;
