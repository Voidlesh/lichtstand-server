-- Änderungen einer verbundenen KI. Der Server nimmt sie an und hält sie bereit, ausgeführt wird nur auf dem iPhone.
-- Sperren immer in der Reihenfolge accounts, connections, changes.

alter table public.connections
  -- Steigt bei jeder Änderung der Rechte. Ein Aufruf, der davor begann, legt danach nichts mehr an.
  add column rights_number int not null default 1,
  -- Je Bereich der Stand der Werte, die diese KI zuletzt gelesen hat. Daran erkennt das iPhone Konflikte.
  add column read_as_of jsonb not null default '{}';

create table public.changes (
  id uuid primary key,
  user_id uuid not null references public.accounts on delete cascade,
  connection_id uuid not null references public.connections on delete cascade,
  -- Reihenfolge der Annahme. Uhrzeiten könnten bei gleichzeitigen Aufrufen vertauscht sein.
  number bigint generated always as identity,
  action text not null,
  area text not null,
  -- Verschlüsselt (_shared/crypto.ts) und nur, bis das iPhone sich dazu meldet. Eine Rücknahme hat nur target.
  args bytea,
  -- Nur für die ersten 60 s, danach leert ihn der Nachtlauf.
  fingerprint text,
  target uuid references public.changes on delete cascade,
  base text,
  -- discarded: Das Recht wurde entzogen, bevor das iPhone sich gemeldet hat.
  state text not null default 'waiting' check (state in
    ('waiting', 'needs_confirmation', 'applied', 'rejected', 'undone', 'expired', 'discarded')),
  reason text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  check (args is null or state = 'waiting')
);
create index changes_of_user on public.changes (user_id, number);
create index changes_of_connection on public.changes (connection_id, created_at);
create index changes_by_target on public.changes (target);
alter table public.changes enable row level security;
revoke all on public.changes from anon, authenticated;
grant select, insert, update, delete on public.changes to service_role;

-- Nach 7 Tagen ist Offenes verfallen, auch wenn der Nachtlauf noch nicht da war.
create function intern.change_state(p_change public.changes, p_now timestamptz) returns text
language sql stable set search_path = ''
as $$
  select case when p_change.state in ('waiting', 'needs_confirmation')
    and p_change.created_at <= p_now - interval '7 days' then 'expired' else p_change.state end
$$;

-- Trennen, Verkleinern, Freigabe beenden, Übertragung beenden und neu Verbinden laufen alle hier durch. Deshalb hängt
-- das Verwerfen am Trigger und nicht an den einzelnen Wegen.
create function intern.renew_rights() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  new.rights_number := old.rights_number + 1;
  if new.created_at <> old.created_at then
    new.read_as_of := '{}';
  end if;
  return new;
end
$$;
create trigger renew_rights before update of areas, write_areas, revoked_at, created_at on public.connections
for each row execute function intern.renew_rights();

create function intern.discard_changes() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.revoked_at is not null then
    delete from public.changes where connection_id = new.id;
  else
    update public.changes set state = 'discarded', args = null, decided_at = now()
    where connection_id = new.id and state in ('waiting', 'needs_confirmation')
      and not area = any (new.write_areas);
  end if;
  return null;
end
$$;
create trigger discard_changes after update of areas, write_areas, revoked_at, created_at on public.connections
for each row execute function intern.discard_changes();

-- Rechte ändern, ohne p_areas trennen. Zuerst das Konto sperren, wie report_change: Sonst könnten sich beide über
-- mehrere Änderungen gegenseitig aufhalten. Deshalb darf auch service_role die Tabelle nicht direkt ändern.
create function public.change_connection(p_user uuid, p_id uuid, p_areas text[], p_write_areas text[]) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  perform from public.accounts where user_id = p_user for update;
  if p_areas is null then
    update public.connections set revoked_at = now() where id = p_id and user_id = p_user and revoked_at is null;
  else
    update public.connections set areas = p_areas, write_areas = p_write_areas
    where id = p_id and user_id = p_user and revoked_at is null;
  end if;
  return found;
end
$$;
revoke update on public.connections from service_role;

create or replace function public.connection_state(p_user uuid, p_client uuid, p_issued timestamptz) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('id', c.id, 'areas', c.areas, 'rights_number', c.rights_number,
    'write_areas', case when (intern.entitlement(c.user_id)).mcp_write then c.write_areas else '{}' end,
    'pending', (select count(*) from public.changes h
      where h.connection_id = c.id and intern.change_state(h, now()) in ('waiting', 'needs_confirmation')),
    'paused', (s.state ->> 'blocked')::boolean or not (s.state -> 'features' ->> 'mcp_read')::boolean)
  from public.connections c cross join lateral (select intern.account_state(c.user_id, now()) as state) s
  where c.user_id = p_user and c.client_id = p_client and c.revoked_at is null
    and date_trunc('second', c.created_at) <= p_issued
$$;

create function public.note_read(p_connection uuid, p_area text, p_as_of text) returns void
language sql volatile security definer set search_path = ''
as $$
  update public.connections set read_as_of = read_as_of || jsonb_build_object(p_area, p_as_of)
  where id = p_connection and p_area = any (write_areas)
$$;

-- Nimmt eine Änderung an oder sagt, warum nicht (code). Dieselbe innerhalb von 60 s ergibt die vorhandene (repeated),
-- außer sie wurde abgelehnt oder zurückgenommen. p_replaces: Sie setzt einen Wert. Dann zählt nur die neueste im
-- Bereich, sonst ginge bei „4, 5, doch 4“ die letzte verloren.
-- p_undo: Anfang der Kennung einer eigenen Änderung, dann fehlen Bereich, Argumente und Fingerabdruck.
create function intern.add_change(
  p_connection uuid, p_rights int, p_id uuid, p_action text, p_area text, p_args bytea, p_fingerprint text,
  p_undo text, p_now timestamptz, p_replaces boolean default false
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_connection public.connections;
  v_target public.changes;
  v_known public.changes;
  v_area text := p_area;
  v_day date := intern.berlin_day(p_now);
begin
  perform from public.accounts
  where user_id = (select user_id from public.connections where id = p_connection) for update;
  select * into v_connection from public.connections where id = p_connection for update;
  if not found or v_connection.revoked_at is not null then
    return '{"code": "disconnected"}';
  end if;
  if v_connection.rights_number <> p_rights then
    return '{"code": "rights_changed"}';
  end if;

  if p_undo is not null then
    begin
      select * into strict v_target from public.changes
      where connection_id = p_connection and starts_with(id::text, lower(p_undo));
    exception
      when no_data_found then return '{"code": "not_found"}';
      when too_many_rows then return '{"code": "ambiguous"}';
    end;
    v_area := v_target.area;
  end if;
  if v_area is null or not v_area = any (v_connection.write_areas) then
    return '{"code": "not_allowed"}';
  end if;

  if p_undo is null then
    select * into v_known from public.changes h
    where connection_id = p_connection and action = p_action and fingerprint = p_fingerprint
      and created_at > p_now - interval '60 seconds'
      and (state = 'discarded' or (state in ('waiting', 'needs_confirmation', 'applied')
        and not exists (select from public.changes u where u.target = h.id
          and intern.change_state(u, p_now) in ('waiting', 'needs_confirmation', 'applied'))
        and not (p_replaces and exists (select from public.changes n
          where n.connection_id = p_connection and n.area = v_area and n.number > h.number))))
    order by number desc limit 1;
  else
    select * into v_known from public.changes h
    where target = v_target.id and intern.change_state(h, p_now) in ('waiting', 'needs_confirmation', 'applied')
    order by number desc limit 1;
  end if;
  if found then
    return jsonb_build_object('id', v_known.id, 'state', intern.change_state(v_known, p_now),
      'reason', v_known.reason, 'repeated', true);
  end if;

  if p_undo is not null then
    if v_target.target is not null then
      return '{"code": "is_undo"}';
    end if;
    -- Auch Unbestätigtes: Das iPhone entfernt dann die Karte und meldet die Rücknahme als applied.
    if intern.change_state(v_target, p_now) not in ('waiting', 'needs_confirmation', 'applied') then
      return jsonb_build_object('code', 'cannot_undo_' || intern.change_state(v_target, p_now));
    end if;
  end if;

  -- Rücknahmen zählen nicht: Wer sich vertan hat, soll gerade dann aufräumen können. Je Änderung gibt es nur eine.
  if p_undo is null and (select count(*) from public.changes where connection_id = p_connection
    and target is null and intern.berlin_day(created_at) = v_day) >= 100 then
    return jsonb_build_object('code', 'too_many', 'wait',
      ceil(extract(epoch from (v_day + 1)::timestamp at time zone 'Europe/Berlin' - p_now)));
  end if;
  if p_undo is null and (select count(*) from public.changes h where connection_id = p_connection
    and target is null and intern.change_state(h, p_now) in ('waiting', 'needs_confirmation')) >= 50 then
    return '{"code": "too_many_open"}';
  end if;

  insert into public.changes (id, user_id, connection_id, action, area, args, fingerprint, target, base, created_at)
  values (p_id, v_connection.user_id, p_connection, p_action, v_area, p_args, p_fingerprint, v_target.id,
    case when p_undo is null then v_connection.read_as_of ->> v_area end, p_now);
  return jsonb_build_object('id', p_id, 'state', 'waiting', 'reason', null, 'repeated', false);
end
$$;

create function public.add_change(
  p_connection uuid, p_rights int, p_id uuid, p_action text, p_area text, p_args bytea, p_fingerprint text,
  p_undo text, p_replaces boolean
) returns jsonb
language sql volatile security definer set search_path = ''
as $$
  select intern.add_change(p_connection, p_rights, p_id, p_action, p_area, p_args, p_fingerprint, p_undo, now(),
    p_replaces)
$$;

-- Für die KI: zuerst Offenes, dann das Neueste. Ohne Inhalte.
create function public.own_changes(p_connection uuid) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(c) - 'number' order by c.is_open desc, c.number desc), '[]') from (
    select h.id, h.action, h.target, s.state, h.reason, h.created_at, h.number,
      s.state in ('waiting', 'needs_confirmation') as is_open
    from public.changes h cross join lateral (select intern.change_state(h, now()) as state) s
    where h.connection_id = p_connection
    order by is_open desc, h.number desc limit 100
  ) c
$$;

-- Für das iPhone, älteste zuerst. Abholen ändert nichts, bis zur Meldung kommt jede wieder. Ob das Recht noch besteht,
-- wird auch hier geprüft.
create function public.waiting_changes(p_user uuid) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(c) - 'number' order by c.number), '[]') from (
    select h.id, h.connection_id, h.action, h.args, h.target, h.base, h.created_at, h.number
    from public.changes h join public.connections k on k.id = h.connection_id
    where h.user_id = p_user and h.state = 'waiting' and intern.change_state(h, now()) = 'waiting'
      and k.revoked_at is null and h.area = any (k.write_areas)
    order by h.number limit 50
  ) c
$$;

-- Was das iPhone meldet: 'ok', 'not_found' oder 'closed'. Zustände laufen nur vorwärts. Verworfenes und Verfallenes
-- wartet nie wieder, aber hatte das iPhone es vorher schon ausgeführt, gilt seine Meldung.
create function public.report_change(p_user uuid, p_id uuid, p_state text, p_reason text) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_change public.changes;
  v_state text;
begin
  perform from public.accounts where user_id = p_user for update;
  select * into v_change from public.changes where id = p_id and user_id = p_user for update;
  if not found then
    return 'not_found';
  end if;
  v_state := intern.change_state(v_change, now());
  if v_state = p_state then
    return 'ok';
  end if;
  if not (case p_state
    when 'needs_confirmation' then v_state = 'waiting'
    when 'applied' then v_state in ('waiting', 'needs_confirmation', 'discarded', 'expired')
    when 'rejected' then v_state in ('waiting', 'needs_confirmation', 'discarded', 'expired')
    when 'undone' then v_state <> 'rejected' and v_change.target is null
    else false
  end) then
    return 'closed';
  end if;
  update public.changes set state = p_state, reason = p_reason, args = null, decided_at = now() where id = p_id;
  if p_state = 'applied' and v_change.target is not null then
    update public.changes set state = 'undone', reason = null, args = null, decided_at = now()
    where id = v_change.target and state <> 'rejected';
  end if;
  return 'ok';
end
$$;

grant execute on function public.note_read(uuid, text, text),
  public.change_connection(uuid, uuid, text[], text[]),
  public.add_change(uuid, int, uuid, text, text, bytea, text, text, boolean), public.own_changes(uuid),
  public.waiting_changes(uuid), public.report_change(uuid, uuid, text, text) to service_role;

-- Das biologische Alter nennt auch Alkohol und Rauchen aus dem Journal. Endet dessen Freigabe, gilt der vorhandene
-- Stand als überholt, bis das iPhone ihn neu überträgt (_shared/areas.ts).
alter table public.areas add column journal_ended boolean not null default false;

create function intern.note_journal_end() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  update public.areas set journal_ended = true where user_id = new.user_id and area = 'body';
  return null;
end
$$;
create trigger note_journal_end after update of sharing_areas on public.accounts
for each row when (old.sharing_areas -> 'journal' is distinct from new.sharing_areas -> 'journal')
execute function intern.note_journal_end();

create function intern.renew_area() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  new.journal_ended := false;
  return new;
end
$$;
create trigger renew_area before update of payload on public.areas
for each row execute function intern.renew_area();

create or replace function intern.nightly(p_now timestamptz) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_users uuid[];
begin
  begin
    delete from auth.users u using public.accounts a
    where a.user_id = u.id and a.last_seen < intern.berlin_day(p_now) - 180;
  exception when others then
    raise warning 'nachtlauf accounts %', sqlstate;
  end;
  begin
    -- Vor den übrigen Schritten, denn auch hier kommt das Konto zuerst. Ist eines gerade beschäftigt, ist es morgen dran.
    select array_agg(user_id) into v_users from (
      select user_id from public.accounts a
      where exists (select from public.changes where user_id = a.user_id) for update skip locked
    ) locked;
    -- Eine alte Änderung bleibt, solange eine jüngere Rücknahme auf sie zeigt, sonst verschwände die mit.
    delete from public.changes h where user_id = any (v_users) and created_at < p_now - interval '30 days'
      and not exists (select from public.changes u
        where u.target = h.id and u.created_at >= p_now - interval '30 days');
    update public.changes set state = 'expired', args = null, decided_at = p_now
    where user_id = any (v_users) and state in ('waiting', 'needs_confirmation')
      and created_at <= p_now - interval '7 days';
    update public.changes set fingerprint = null
    where user_id = any (v_users) and fingerprint is not null and created_at < p_now - interval '60 seconds';
  exception when others then
    raise warning 'nachtlauf changes %', sqlstate;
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
