-- Konten mit „Mit Apple anmelden“: Sie entstehen ohne Einladungscode, dafür ohne KI. Ein Code hebt sie später auf seine
-- Stufe. Anonym geht weiter nur mit Code.

-- Welche Stufe die bessere ist. Ohne Vorgabe, damit jede neue Stufe sich einordnen muss.
alter table public.tiers add column rank int not null default 1;
alter table public.tiers alter column rank drop default;
insert into public.tiers (id, rank, weekly_microusd, photos_per_day, models, sync, mcp_read, mcp_write)
values ('ohne_ki', 0, 0, 0, '{}', true, true, true);

-- So viele Konten ohne Code entstehen höchstens an einem Tag (Berlin). 0 heißt keine.
insert into public.switches (key, value) values ('daily_new_accounts', '100') on conflict (key) do nothing;

-- Welcher Code bei welchem Konto schon gezählt hat.
create table public.redemptions (
  user_id uuid not null references public.accounts on delete cascade,
  code_hash text not null,
  primary key (user_id, code_hash)
);
alter table public.redemptions enable row level security;
revoke all on public.redemptions from anon, authenticated;
grant select, insert, update, delete on public.redemptions to service_role;

alter table public.accounts
  add column wrong_codes int not null default 0,
  add column wrong_codes_day date;

-- `app_metadata` schreibt nur Supabase Auth, nachdem es das Token von Apple geprüft hat. `user_metadata` kann jeder
-- selbst füllen und ist nie ein Beleg.
create function intern.is_apple(p_app_metadata jsonb, p_is_anonymous boolean) returns boolean
language sql immutable set search_path = ''
as $$ select coalesce(p_app_metadata ->> 'provider' = 'apple' and not p_is_anonymous, false) $$;

create function intern.may_open_account() returns boolean
language sql stable set search_path = ''
as $$
  select count(*) < intern.cap('daily_new_accounts') from public.accounts
  where tier = 'ohne_ki' and intern.berlin_day(created_at) = intern.berlin_day(now())
$$;

create or replace function intern.check_invite(event jsonb) returns jsonb
language plpgsql security definer set search_path = ''
as $$
begin
  if intern.is_apple(event -> 'user' -> 'app_metadata', (event -> 'user' ->> 'is_anonymous')::boolean) then
    if intern.may_open_account() then
      return '{}';
    end if;
    return '{"error": {"http_code": 429, "message": "signups_full"}}';
  end if;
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

-- Zweite Sperre, auch ohne Hook: wirft, dann wird das Anlegen ganz zurückgerollt.
create or replace function intern.create_account() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_hash text := intern.invite_hash(new.raw_user_meta_data ->> 'invite');
  v_tier text;
begin
  if intern.is_apple(new.raw_app_meta_data, new.is_anonymous) then
    -- Nacheinander, sonst zählen gleichzeitige Anmeldungen einander nicht mit.
    perform pg_advisory_xact_lock(hashtext('daily_new_accounts'));
    if not intern.may_open_account() then
      raise exception 'signups_full';
    end if;
    insert into public.accounts (user_id, tier) values (new.id, 'ohne_ki');
    return null;
  end if;
  update public.invites set uses_left = uses_left - 1
  where code_hash = v_hash and uses_left > 0 and expires_at > now()
  returning tier into v_tier;
  if v_tier is null then
    raise exception 'invite_invalid';
  end if;
  insert into public.accounts (user_id, tier) values (new.id, v_tier);
  insert into public.redemptions (user_id, code_hash) values (new.id, v_hash);
  -- Auf null statt entfernt: Supabase Auth mischt die neue Zeile in seine alten Metadaten, ein
  -- fehlender Schlüssel bliebe dort stehen, und der Code käme in die Antwort und ins erste Token.
  update auth.users set raw_user_meta_data = '{"invite": null}' where id = new.id;
  return null;
end
$$;

-- Von Apple bleibt nur die Kennung (`sub`). Eine gespeicherte E-Mail wäre auch gefährlich: Supabase Auth hängt eine neue
-- Anmeldung von selbst an ein vorhandenes Konto mit derselben Adresse. Der Code bleibt nur bis create_account stehen.
create function intern.strip_user() returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.email := null;
  new.email_change := '';
  new.phone := null;
  new.phone_change := '';
  new.raw_user_meta_data := jsonb_build_object('invite',
    case when tg_op = 'INSERT' then new.raw_user_meta_data -> 'invite' end);
  return new;
end
$$;

create function intern.strip_identity() returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.identity_data := jsonb_build_object('sub', new.provider_id);
  if tg_op = 'INSERT' and new.provider = 'apple' and exists (
    select from auth.identities where user_id = new.user_id and provider = 'apple'
  ) then
    raise exception 'apple_already_linked';
  end if;
  return new;
end
$$;
grant execute on function intern.strip_user(), intern.strip_identity() to supabase_auth_admin;

create trigger strip_user before insert or update on auth.users
for each row execute function intern.strip_user();
create trigger strip_identity before insert or update on auth.identities
for each row execute function intern.strip_identity();

-- Die Kennungen bei Apple, zum Widerrufen beim Löschen.
create function public.apple_ids(p_user uuid) returns text[]
language sql stable security definer set search_path = ''
as $$
  select coalesce(array_agg(provider_id), '{}') from auth.identities where user_id = p_user and provider = 'apple'
$$;

create function intern.redeem_invite(p_user uuid, p_code_hash text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_day date := intern.berlin_day(p_now);
  v_account public.accounts;
  v_tier public.tiers;
  v_new public.tiers;
begin
  -- Wirft nie, sonst würde das Zählen der Fehlversuche zurückgerollt. Die Sperre des Kontos reiht dessen Versuche
  -- aneinander, das eine update auf invites entscheidet zwischen verschiedenen Konten.
  select * into v_account from public.accounts where user_id = p_user for update;
  if not found then
    return '{"ok": false, "code": "unauthorized"}';
  end if;
  if v_account.blocked then
    return '{"ok": false, "code": "blocked"}';
  end if;
  v_tier := intern.entitlement(p_user);

  -- Die Antwort ging verloren und die App fragt noch einmal. Eine von Hand gesenkte Stufe kommt so nicht zurück.
  -- Konten aus der Zeit vor dieser Migration haben in redemptions keine Zeile, dort hilft nur, den Code zu sperren.
  if v_tier.weekly_microusd > 0 and exists (
    select from public.redemptions where user_id = p_user and code_hash = p_code_hash
  ) then
    return '{"ok": true}';
  end if;

  if v_account.wrong_codes_day is distinct from v_day then
    v_account.wrong_codes := 0;
  end if;
  if v_account.wrong_codes >= 10 then
    return jsonb_build_object('ok', false, 'code', 'too_many_attempts', 'resets_at',
      to_char((v_day + 1)::timestamp at time zone 'Europe/Berlin' at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
  end if;

  select t.* into v_new from public.invites i join public.tiers t on t.id = i.tier
  where i.code_hash = p_code_hash and i.uses_left > 0 and i.expires_at > p_now
    and not exists (select from public.redemptions where user_id = p_user and code_hash = p_code_hash);
  if found and v_new.rank <= v_tier.rank then
    return '{"ok": false, "code": "invite_not_needed"}';
  end if;
  if found then
    update public.invites set uses_left = uses_left - 1 where code_hash = p_code_hash and uses_left > 0;
  end if;
  if not found then
    update public.accounts set wrong_codes = v_account.wrong_codes + 1, wrong_codes_day = v_day where user_id = p_user;
    return '{"ok": false, "code": "invite_invalid"}';
  end if;
  insert into public.redemptions (user_id, code_hash) values (p_user, p_code_hash);
  update public.accounts set tier = v_new.id where user_id = p_user;
  return '{"ok": true}';
end
$$;

create function public.redeem_invite(p_user uuid, p_code_hash text) returns jsonb
language sql volatile security definer set search_path = ''
as $$ select intern.redeem_invite(p_user, p_code_hash, now()) $$;

grant execute on function public.apple_ids(uuid), public.redeem_invite(uuid, text) to service_role;

-- Neu: `needs_invite` und `apple`. `ai` gilt nur noch mit einer Stufe, die KI enthält.
create or replace function intern.account_state(p_user uuid, p_now timestamptz) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'blocked', a.blocked,
    'needs_invite', t.weekly_microusd = 0,
    'apple', exists (select from auth.identities where user_id = a.user_id and provider = 'apple'),
    'features', jsonb_build_object(
      'ai', t.weekly_microusd > 0 and intern.is_on('ai'),
      'sync', t.sync and intern.is_on('sync'),
      'mcp_read', t.mcp_read and intern.is_on('mcp'),
      'mcp_write', t.mcp_write and intern.is_on('mcp')),
    'models', to_jsonb(t.models),
    'quota', jsonb_build_object(
      'used', case when t.weekly_microusd = 0 then 1
        else least(1, trunc(intern.week_used(p_user, d.day)::numeric / t.weekly_microusd, 4)) end,
      'resets_at', intern.resets_at(d.day)),
    'photos_left', greatest(0, t.photos_per_day - intern.photos_used(p_user, d.day)))
  from public.accounts a
  cross join lateral intern.entitlement(a.user_id) t
  cross join (select intern.berlin_day(p_now) as day) d
  where a.user_id = p_user
$$;

-- Wie in 0009, neu ist `invite_required`: Ohne Code ist kein Kontingent leer, es gibt keines.
create or replace function intern.begin_request(p_user uuid, p_kind text, p_model text, p_images int, p_now timestamptz)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_day date := intern.berlin_day(p_now);
  v_blocked boolean;
  v_tier public.tiers;
  v_reserved bigint;
  v_choice text;
  v_id uuid;
  v_today bigint;
  v_month bigint;
begin
  select blocked into v_blocked from public.accounts where user_id = p_user for update;
  if not found then
    return '{"ok": false, "code": "unauthorized"}';
  end if;

  -- Worker gestorben: Die Reservierung bleibt als Kosten stehen.
  update public.requests set state = 'expired'
  where user_id = p_user and state = 'open' and at < p_now - interval '3 minutes';

  if p_images is null or p_images < 0 then
    return '{"ok": false, "code": "invalid_request"}';
  end if;
  if not intern.is_on('ai') then
    return '{"ok": false, "code": "ai_off"}';
  end if;
  if v_blocked then
    return '{"ok": false, "code": "blocked"}';
  end if;
  v_tier := intern.entitlement(p_user);
  if v_tier.weekly_microusd = 0 then
    return '{"ok": false, "code": "invite_required"}';
  end if;
  if p_kind = 'research' and not intern.is_on('research') then
    return '{"ok": false, "code": "research_off"}';
  end if;

  select r.microusd, p.choice into v_reserved, v_choice
  from intern.reservations r join intern.prices p using (model)
  where r.kind = p_kind and r.model = p_model;
  if not found or (p_kind = 'chat' and not coalesce(v_choice = any (v_tier.models), false)) then
    return '{"ok": false, "code": "model_not_allowed"}';
  end if;

  if (select count(*) from public.requests where user_id = p_user and state = 'open') >= 2 then
    return '{"ok": false, "code": "busy"}';
  end if;
  if p_images > 0 and intern.photos_used(p_user, v_day)::bigint + p_images > v_tier.photos_per_day then
    return '{"ok": false, "code": "photo_limit"}';
  end if;
  if intern.week_used(p_user, v_day) >= v_tier.weekly_microusd then
    return jsonb_build_object('ok', false, 'code', 'quota_used', 'resets_at', intern.resets_at(v_day));
  end if;

  -- Ab hier nacheinander, auch bei verschiedenen Konten: Die Tageszeile ist die gemeinsame Sperre.
  insert into public.spend (day) values (v_day) on conflict do nothing;
  select microusd into v_today from public.spend where day = v_day for update;
  select sum(microusd) into v_month from public.spend
  where day >= date_trunc('month', v_day::timestamp)::date
    and day < (date_trunc('month', v_day::timestamp) + interval '1 month')::date;
  if v_today + v_reserved > intern.cap('daily_cap_microusd')
    or v_month + v_reserved > intern.cap('monthly_cap_microusd') then
    return '{"ok": false, "code": "budget_used"}';
  end if;

  insert into public.requests (user_id, at, kind, model, day, cost_microusd, images)
  values (p_user, p_now, p_kind, p_model, v_day, v_reserved, p_images)
  returning id into v_id;
  update public.spend set microusd = microusd + v_reserved where day = v_day;
  return jsonb_build_object('ok', true, 'id', v_id, 'day', v_day, 'reserved', v_reserved);
end
$$;

-- Wie in 0004, zusätzlich zählt das Übertragen als Kontakt. Sonst verlöre nach 180 Tagen sein Konto, wer nur abgleicht.
create or replace function public.save_area(
  p_user uuid, p_area text, p_sharing int, p_schema int, p_as_of timestamptz, p_payload bytea
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_account public.accounts;
  v_day date := intern.berlin_day(now());
begin
  -- Dieselbe Sperre wie stop_sharing: Eines von beiden kommt immer ganz zuerst.
  select * into v_account from public.accounts where user_id = p_user for update;
  if not found or intern.sharing_number(v_account, p_area) <> p_sharing then
    return false;
  end if;
  update public.accounts set last_seen = v_day where user_id = p_user and last_seen < v_day;
  insert into public.areas (user_id, area, schema, as_of, payload, updated_at)
  values (p_user, p_area, p_schema, p_as_of, p_payload, now())
  on conflict (user_id, area) do update set
    schema = excluded.schema, as_of = excluded.as_of, payload = excluded.payload, updated_at = excluded.updated_at;
  return true;
end
$$;
