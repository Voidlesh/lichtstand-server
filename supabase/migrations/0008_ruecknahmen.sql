-- Lehnt die Person dreimal ab, dieselbe Änderung zurückzunehmen, nimmt der Server keine weitere Rücknahme davon an. Sonst
-- könnte eine KI bei Mahlzeiten und Plänen immer wieder fragen. Sonst wie in 0007.
create or replace function intern.add_change(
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
    -- Nur echtes Ablehnen zählt. Scheitert das iPhone (internal), darf die KI es weiter versuchen.
    if (select count(*) from public.changes d where d.target = v_target.id
      and d.state = 'rejected' and d.reason = 'declined') >= 3 then
      return '{"code": "undo_declined"}';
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
