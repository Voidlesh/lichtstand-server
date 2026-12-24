-- Verbindungen mit einer fremden KI: Code aus der App, Zahl von der Seite, Zustimmung auf dem iPhone.
-- Sperren immer in der Reihenfolge accounts, pairings, connections.

create table public.connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts on delete cascade,
  client_id uuid not null,
  -- Nennt die KI selbst und beweist nichts. Welcher Dienst es ist, sagt redirect_uri (redirects.ts).
  name text not null check (char_length(name) <= 60),
  redirect_uri text not null,
  areas text[] not null,
  write_areas text[] not null check (write_areas <@ areas),
  created_at timestamptz not null default now(),
  last_used timestamptz,
  revoked_at timestamptz,
  minute timestamptz,
  minute_calls int not null default 0,
  day date,
  day_calls int not null default 0,
  unique (user_id, client_id)
);

-- Höchstens ein Vorgang je Konto: Ein neuer Code ersetzt den alten.
create table public.pairings (
  user_id uuid primary key references public.accounts on delete cascade,
  id uuid not null unique default gen_random_uuid(),
  started_at timestamptz not null default now(),
  code_hash text not null unique,
  expires_at timestamptz not null,
  authorization_id text unique,
  client_id uuid,
  client_name text,
  redirect_uri text,
  -- Die Zahl von der Seite. Die App bekommt sie nie, der Mensch tippt sie ab.
  match int,
  poll_hash text unique,
  redirect bytea,
  state text not null default 'open'
    check (state in ('open', 'claimed', 'confirmed', 'approved', 'denied')),
  reason text
);

-- Programme, die schon einmal verbunden waren, ohne Bezug zu einem Konto. Bleibt, wenn die Verbindung gelöscht ist.
create table public.used_clients (
  client_id uuid primary key,
  changed_at timestamptz not null
);

alter table public.connections enable row level security;
alter table public.pairings enable row level security;
alter table public.used_clients enable row level security;
revoke all on public.connections, public.pairings, public.used_clients from anon, authenticated;
grant select, insert, update, delete on public.connections, public.pairings, public.used_clients to service_role;

-- Verbunden, getrennt oder mit dem Konto gelöscht. Räumt der Nachtlauf eine längst getrennte weg, zählt das nicht.
create function intern.note_client() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and old.revoked_at is not null then
    return null;
  end if;
  insert into public.used_clients values (coalesce(new.client_id, old.client_id), now())
  on conflict (client_id) do update set changed_at = excluded.changed_at;
  return null;
end
$$;
create trigger note_client after insert or delete or update of revoked_at on public.connections
for each row execute function intern.note_client();

-- Was Supabase Auth zu einem Vorgang weiß. Angaben der App oder der Seite dazu zählen nicht.
create function public.oauth_request(p_authorization text) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'client_id', c.id, 'client_name', c.client_name, 'redirect_uri', a.redirect_uri,
    'created_at', a.created_at, 'is_open', a.status::text = 'pending' and a.expires_at > now(),
    'expires_at', a.expires_at)
  from auth.oauth_authorizations a join auth.oauth_clients c on c.id = a.client_id
  where a.authorization_id = p_authorization
$$;

create function public.start_pairing(p_user uuid, p_code_hash text) returns timestamptz
language sql volatile security definer set search_path = ''
as $$
  insert into public.pairings as p (user_id, code_hash, expires_at)
  values (p_user, p_code_hash, now() + interval '10 minutes')
  on conflict (user_id) do update set
    id = gen_random_uuid(),
    -- Ein neuer Code für denselben, noch unbenutzten Versuch sperrt eine schon begonnene Verbindung nicht aus.
    started_at = case when p.state = 'open' and p.started_at > now() - interval '30 minutes'
      then p.started_at else now() end,
    code_hash = excluded.code_hash, expires_at = excluded.expires_at, state = 'open',
    authorization_id = null, client_id = null, client_name = null, redirect_uri = null,
    match = null, poll_hash = null, redirect = null, reason = null
  returning expires_at
$$;

-- Ein Code gilt für ein Einlösen. Wirft nie, sonst würde das Sperren des Vorgangs zurückgerollt.
create function public.claim_pairing(
  p_code_hash text, p_authorization text, p_address_allowed boolean, p_number int, p_poll_hash text
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_pairing public.pairings;
  v_request jsonb;
  v_state jsonb;
  v_reason text;
begin
  if not intern.is_on('mcp') then
    return 'mcp_off';
  end if;
  select * into v_pairing from public.pairings where code_hash = p_code_hash for update;
  if not found then
    return 'code_wrong';
  end if;
  v_state := intern.account_state(v_pairing.user_id, now());
  if (v_state ->> 'blocked')::boolean or not (v_state -> 'features' ->> 'mcp_read')::boolean then
    return 'mcp_off';
  end if;

  if v_pairing.state <> 'open' then
    -- Wer von beiden der Richtige ist, weiß hier niemand: beide raus. Steht die Verbindung schon, bleibt sie.
    update public.pairings set state = 'denied', reason = 'used_twice'
    where id = v_pairing.id and state in ('claimed', 'confirmed');
    return 'used_twice';
  end if;
  if v_pairing.expires_at <= now() then
    return 'code_expired';
  end if;

  v_request := public.oauth_request(p_authorization);
  if v_request is null or not (v_request ->> 'is_open')::boolean
    or exists (select from public.pairings where authorization_id = p_authorization) then
    return 'request_expired';
  end if;
  v_reason := case
    when not p_address_allowed then 'address_not_allowed'
    when (v_request ->> 'created_at')::timestamptz < v_pairing.started_at then 'started_before'
  end;
  if v_reason is not null then
    update public.pairings set state = 'denied', reason = v_reason where id = v_pairing.id;
    return v_reason;
  end if;

  update public.pairings set
    state = 'claimed', authorization_id = p_authorization, match = p_number, poll_hash = p_poll_hash,
    client_id = (v_request ->> 'client_id')::uuid,
    client_name = left(coalesce(v_request ->> 'client_name', ''), 60),
    redirect_uri = v_request ->> 'redirect_uri', expires_at = (v_request ->> 'expires_at')::timestamptz
  where id = v_pairing.id;
  return 'claimed';
exception when unique_violation then
  -- Zwei Konten lösen denselben Vorgang gleichzeitig ein: Der zweite kommt zu spät.
  return 'request_expired';
end
$$;

-- Ein Versuch. Erst die richtige Zahl gibt die Kennung heraus, mit der die App bei Supabase zustimmt.
create function public.confirm_pairing(p_user uuid, p_number int) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_pairing public.pairings;
begin
  select * into v_pairing from public.pairings where user_id = p_user for update;
  if v_pairing.reason is not null then
    return jsonb_build_object('code', v_pairing.reason);
  end if;
  if v_pairing.state is distinct from 'claimed' then
    return '{"code": "not_ready"}';
  end if;
  if v_pairing.expires_at <= now() then
    return '{"code": "request_expired"}';
  end if;
  if v_pairing.match is distinct from p_number then
    update public.pairings set state = 'denied', reason = 'wrong_number' where id = v_pairing.id;
    return '{"code": "wrong_number"}';
  end if;
  update public.pairings set state = 'confirmed' where id = v_pairing.id;
  return jsonb_build_object('authorization_id', v_pairing.authorization_id);
end
$$;

-- Legt die Verbindung an und hält die Adresse 60 s für die Seite bereit. Falsch, wenn der Vorgang nicht (mehr) passt.
create function public.approve_pairing(
  p_pairing uuid, p_areas text[], p_write_areas text[], p_redirect bytea
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_pairing public.pairings;
begin
  -- Zuerst das Konto, wie beim Löschen. Sonst könnten sich beide gegenseitig aufhalten.
  perform from public.accounts
  where user_id = (select user_id from public.pairings where id = p_pairing) for key share;
  update public.pairings set state = 'approved', redirect = p_redirect, expires_at = now() + interval '60 seconds'
  where id = p_pairing and state = 'confirmed' and expires_at > now()
  returning * into v_pairing;
  if not found then
    return false;
  end if;
  -- Neues created_at: Token von früher gelten nicht wieder.
  insert into public.connections (user_id, client_id, name, redirect_uri, areas, write_areas)
  values (v_pairing.user_id, v_pairing.client_id, v_pairing.client_name, v_pairing.redirect_uri,
    p_areas, p_write_areas)
  on conflict (user_id, client_id) do update set
    name = excluded.name, redirect_uri = excluded.redirect_uri, areas = excluded.areas,
    write_areas = excluded.write_areas, created_at = now(), last_used = null, revoked_at = null;
  return true;
end
$$;

-- Bis zum Ablauf bekommt dasselbe Fenster die Adresse auch mehrmals: Eine Antwort kann verloren gehen.
create function public.poll_pairing(p_poll_hash text) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_pairing public.pairings;
begin
  select * into v_pairing from public.pairings where poll_hash = p_poll_hash for update;
  if not found or (v_pairing.state <> 'denied' and v_pairing.expires_at <= now()) then
    update public.pairings set redirect = null where poll_hash = p_poll_hash;
    return '{"state": "expired"}';
  end if;
  if v_pairing.state = 'approved' then
    return jsonb_build_object('state', 'approved', 'user', v_pairing.user_id, 'id', v_pairing.id,
      'redirect', v_pairing.redirect);
  end if;
  return jsonb_build_object('state', v_pairing.state, 'reason', v_pairing.reason);
end
$$;

-- Freigabe eines Bereichs beendet. Ohne Bereich: Übertragung beendet, alles löschen und alle Verbindungen trennen.
create function public.stop_sharing(p_user uuid, p_area text default null) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  -- Dieselbe Sperre wie save_area. Mit der neuen Nummer gilt kein Hochladen von vorher mehr.
  perform from public.accounts where user_id = p_user for update;
  if p_area is null then
    update public.accounts set sharing_all = sharing_all + 1 where user_id = p_user;
  else
    update public.accounts
    set sharing_areas = sharing_areas || jsonb_build_object(p_area, coalesce((sharing_areas ->> p_area)::int, 0) + 1)
    where user_id = p_user;
  end if;
  delete from public.areas where user_id = p_user and (p_area is null or area = p_area);
  if p_area is null then
    delete from public.pairings where user_id = p_user;
    update public.connections set revoked_at = now() where user_id = p_user and revoked_at is null;
  else
    update public.connections
    set areas = array_remove(areas, p_area), write_areas = array_remove(write_areas, p_area)
    where user_id = p_user and p_area = any (areas);
  end if;
end
$$;

-- Null: Das Token gehört zu keiner gültigen Verbindung. Token tragen ganze Sekunden.
create function public.connection_state(p_user uuid, p_client uuid, p_issued timestamptz) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('id', c.id, 'areas', c.areas,
    'paused', (s.state ->> 'blocked')::boolean or not (s.state -> 'features' ->> 'mcp_read')::boolean)
  from public.connections c cross join lateral (select intern.account_state(c.user_id, now()) as state) s
  where c.user_id = p_user and c.client_id = p_client and c.revoked_at is null
    and date_trunc('second', c.created_at) <= p_issued
$$;

-- Zählt einen Aufruf und nennt die Wartezeit in Sekunden, 0 heißt erlaubt. Null: inzwischen getrennt.
create function intern.count_call(p_connection uuid, p_now timestamptz) returns int
language plpgsql security definer set search_path = ''
as $$
declare
  v_connection public.connections;
  v_minute timestamptz := date_trunc('minute', p_now);
  v_day date := intern.berlin_day(p_now);
begin
  select * into v_connection from public.connections where id = p_connection and revoked_at is null for update;
  if not found then
    return null;
  end if;
  if v_connection.day = v_day and v_connection.day_calls >= 1000 then
    return ceil(extract(epoch from (v_day + 1)::timestamp at time zone 'Europe/Berlin' - p_now));
  end if;
  if v_connection.minute = v_minute and v_connection.minute_calls >= 60 then
    return ceil(extract(epoch from v_minute + interval '1 minute' - p_now));
  end if;
  update public.connections set last_used = p_now, minute = v_minute, day = v_day,
    minute_calls = case when minute = v_minute then minute_calls else 0 end + 1,
    day_calls = case when day = v_day then day_calls else 0 end + 1
  where id = p_connection;
  return 0;
end
$$;

create function public.count_call(p_connection uuid) returns int
language sql volatile security definer set search_path = ''
as $$ select intern.count_call(p_connection, now()) $$;

-- Angemeldete Programme, die nie verbunden waren (90 Tage) oder seit 180 Tagen nirgends mehr sind. So lange, weil
-- ChatGPT seine Anmeldung weiterbenutzt.
create function public.unused_clients() returns uuid[]
language sql stable security definer set search_path = ''
as $$
  select array(
    select c.id from auth.oauth_clients c
    where c.deleted_at is null and c.registration_type::text = 'dynamic' and c.created_at < now() - interval '90 days'
      and not exists (select from public.connections where client_id = c.id and revoked_at is null)
      and not exists (select from public.used_clients
        where client_id = c.id and changed_at > now() - interval '180 days')
      and not exists (select from public.pairings where client_id = c.id)
    order by c.created_at limit 20)
$$;

grant execute on function public.oauth_request(text), public.start_pairing(uuid, text),
  public.claim_pairing(text, text, boolean, int, text), public.confirm_pairing(uuid, int),
  public.approve_pairing(uuid, text[], text[], bytea), public.poll_pairing(text),
  public.stop_sharing(uuid, text), public.connection_state(uuid, uuid, timestamptz),
  public.count_call(uuid), public.unused_clients() to service_role;

-- Hook "Custom Access Token". Das Token einer KI gilt nur für unseren MCP-Server und nur mit Verbindung: Ohne sie
-- gibt es keines, auch nicht durch Erneuern. Eine Anmeldung von vor dem Trennen lebt nach neuem Verbinden nicht
-- wieder auf (5 s Spielraum für verschieden gehende Uhren). Token der App bleiben unverändert.
create function intern.set_audience(event jsonb) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_client text := coalesce(event -> 'claims' ->> 'client_id', event ->> 'client_id');
  v_url text;
begin
  if v_client is null then
    return event;
  end if;
  select value into v_url from public.switches where key = 'mcp_url';
  if v_url is null or not exists (
    select from public.connections c join auth.sessions s on s.user_id = c.user_id
    where c.user_id = (event ->> 'user_id')::uuid and c.client_id::text = v_client and c.revoked_at is null
      and s.id::text = event -> 'claims' ->> 'session_id' and s.created_at > c.created_at - interval '5 seconds'
  ) then
    return '{"error": {"http_code": 403, "message": "not_connected"}}';
  end if;
  return jsonb_set(event, '{claims,aud}', to_jsonb(v_url));
end
$$;
grant execute on function intern.set_audience(jsonb) to supabase_auth_admin;

create or replace function intern.nightly(p_now timestamptz) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  begin
    delete from auth.users u using public.accounts a
    where a.user_id = u.id and a.last_seen < intern.berlin_day(p_now) - 180;
  exception when others then
    raise warning 'nachtlauf accounts %', sqlstate;
  end;
  begin
    delete from public.requests where day < intern.berlin_day(p_now) - 90;
  exception when others then
    raise warning 'nachtlauf requests %', sqlstate;
  end;
  begin
    -- Supabase Auth notiert hier jede Anmeldung und Löschung mit der vollen Kennung des Kontos.
    delete from auth.audit_log_entries where created_at < p_now - interval '7 days';
  exception when others then
    raise warning 'nachtlauf audit_log %', sqlstate;
  end;
  begin
    delete from public.areas where updated_at < p_now - interval '30 days';
  exception when others then
    raise warning 'nachtlauf areas %', sqlstate;
  end;
  begin
    delete from public.pairings where expires_at < p_now - interval '1 hour';
  exception when others then
    raise warning 'nachtlauf pairings %', sqlstate;
  end;
  begin
    delete from public.connections where revoked_at < p_now - interval '30 days';
    delete from public.used_clients u
    where not exists (select from auth.oauth_clients where id = u.client_id and deleted_at is null);
  exception when others then
    raise warning 'nachtlauf connections %', sqlstate;
  end;
end
$$;
