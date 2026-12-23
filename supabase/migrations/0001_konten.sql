-- Konten: Rechte, Einladungscodes, Stufen. Ohne gültigen Code entsteht kein Konto.

-- Neues ist zuerst für niemanden erreichbar. Der Entzug bei PUBLIC wirkt nur ohne "in schema".
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;

-- Nicht über die Schnittstelle freigegeben (config.toml, api.schemas).
create schema intern;
grant usage on schema intern to supabase_auth_admin;

create function intern.berlin_day(p_now timestamptz) returns date
language sql immutable set search_path = ''
as $$ select (p_now at time zone 'Europe/Berlin')::date $$;

create table public.tiers (
  id text primary key,
  weekly_microusd bigint not null check (weekly_microusd >= 0),
  photos_per_day int not null check (photos_per_day >= 0),
  models text[] not null,
  sync boolean not null,
  mcp_read boolean not null,
  mcp_write boolean not null
);

create table public.invites (
  code_hash text primary key,
  tier text not null references public.tiers,
  uses_left int not null check (uses_left >= 0),
  expires_at timestamptz not null
);

create table public.accounts (
  user_id uuid primary key references auth.users on delete cascade,
  tier text not null references public.tiers,
  anthropic_profile text,
  blocked boolean not null default false,
  last_seen date not null default intern.berlin_day(now()),
  created_at timestamptz not null default now()
);

alter table public.tiers enable row level security;
alter table public.invites enable row level security;
alter table public.accounts enable row level security;
revoke all on public.tiers, public.invites, public.accounts from anon, authenticated;
grant select, insert, update, delete on public.tiers, public.invites, public.accounts to service_role;

insert into public.tiers (id, weekly_microusd, photos_per_day, models, sync, mcp_read, mcp_write)
values ('alle', 1500000, 30, '{standard,thorough}', true, true, true);

-- Gleiche Regel wie in scripts/einladung.ts: ohne Strich, Großbuchstaben, SHA-256 als Hex.
create function intern.invite_hash(p_code text) returns text
language sql immutable set search_path = ''
as $$ select encode(sha256(convert_to(upper(replace(p_code, '-', '')), 'UTF8')), 'hex') $$;

-- Hook "Before User Created": prüft nur und ändert nichts. Abgezogen wird im Trigger.
create function intern.check_invite(event jsonb) returns jsonb
language plpgsql security definer set search_path = ''
as $$
begin
  if exists (
    select from public.invites
    where code_hash = intern.invite_hash(event -> 'user' -> 'user_metadata' ->> 'invite')
      and uses_left > 0 and expires_at > now()
  ) then
    return '{}';
  end if;
  return '{"error": {"http_code": 403, "message": "invite_invalid"}}';
end
$$;

-- Zweite Sperre: wirft ohne gültigen Code, dann wird das Anlegen ganz zurückgerollt.
-- Das eine update entscheidet auch, wer bei gleichzeitiger Anmeldung die letzte Nutzung bekommt.
create function intern.create_account() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_tier text;
begin
  update public.invites set uses_left = uses_left - 1
  where code_hash = intern.invite_hash(new.raw_user_meta_data ->> 'invite')
    and uses_left > 0 and expires_at > now()
  returning tier into v_tier;
  if v_tier is null then
    raise exception 'invite_invalid';
  end if;
  insert into public.accounts (user_id, tier) values (new.id, v_tier);
  -- Auf null statt entfernt: Supabase Auth mischt die neue Zeile in seine alten Metadaten, ein
  -- fehlender Schlüssel bliebe dort stehen, und der Code käme in die Antwort und ins erste Token.
  update auth.users set raw_user_meta_data = raw_user_meta_data || '{"invite": null}' where id = new.id;
  return null;
end
$$;

grant execute on function intern.check_invite(jsonb), intern.create_account() to supabase_auth_admin;

create trigger create_account after insert on auth.users
for each row execute function intern.create_account();

-- Einzige Stelle, die sagt, welcher Umfang zu einem Konto gehört.
create function intern.entitlement(p_user uuid) returns public.tiers
language sql stable security definer set search_path = ''
as $$
  select t from public.accounts a join public.tiers t on t.id = a.tier where a.user_id = p_user
$$;
