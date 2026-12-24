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

-- Freigabe-Nummer je Bereich. Jedes Beenden erhöht sie, ein Hochladen gilt nur mit der aktuellen. So ist egal, wie
-- lange eine Anfrage unterwegs war. sharing_all zählt für alle Bereiche, auch für solche, die erst später dazukommen.
alter table public.accounts
  add column sharing_all int not null default 1,
  add column sharing_areas jsonb not null default '{}';

create function intern.sharing_number(p_account public.accounts, p_area text) returns int
language sql immutable set search_path = ''
as $$ select p_account.sharing_all + coalesce((p_account.sharing_areas ->> p_area)::int, 0) $$;

create function public.sharing_numbers(p_user uuid, p_areas text[]) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_object_agg(n.area, intern.sharing_number(a, n.area))
  from public.accounts a cross join unnest(p_areas) as n (area)
  where a.user_id = p_user
$$;

-- Falsch, wenn die Freigabe seitdem endete oder es das Konto nicht mehr gibt.
create function public.save_area(
  p_user uuid, p_area text, p_sharing int, p_schema int, p_as_of timestamptz, p_payload bytea
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_account public.accounts;
begin
  -- Dieselbe Sperre wie stop_sharing: Eines von beiden kommt immer ganz zuerst.
  select * into v_account from public.accounts where user_id = p_user for update;
  if not found or intern.sharing_number(v_account, p_area) <> p_sharing then
    return false;
  end if;
  insert into public.areas (user_id, area, schema, as_of, payload, updated_at)
  values (p_user, p_area, p_schema, p_as_of, p_payload, now())
  on conflict (user_id, area) do update set
    schema = excluded.schema, as_of = excluded.as_of, payload = excluded.payload, updated_at = excluded.updated_at;
  return true;
end
$$;
grant execute on function public.sharing_numbers(uuid, text[]),
  public.save_area(uuid, text, int, int, timestamptz, bytea) to service_role;
