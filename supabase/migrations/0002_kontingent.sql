-- Kontingent und Ausgabengrenze. Beträge in Mikrodollar, Tage und Wochen in Europe/Berlin.
-- Sperren immer in der Reihenfolge accounts, requests, spend, sonst drohen Verklemmungen.

create table public.requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.accounts on delete set null,
  at timestamptz not null,
  kind text not null,
  model text not null,
  -- expired: nach 3 Minuten zwangsweise geschlossen, die Reservierung gilt als Kosten.
  state text not null default 'open' check (state in ('open', 'expired', 'done')),
  day date not null,
  cost_microusd bigint not null check (cost_microusd >= 0),
  images int not null default 0 check (images >= 0),
  input int not null default 0,
  cache_write int not null default 0,
  cache_read int not null default 0,
  output int not null default 0
);
create index requests_user_day on public.requests (user_id, day);

create table public.spend (
  day date primary key,
  microusd bigint not null default 0 check (microusd >= 0)
);

create table public.switches (
  key text primary key,
  value text not null
);

alter table public.requests enable row level security;
alter table public.spend enable row level security;
alter table public.switches enable row level security;
revoke all on public.requests, public.spend, public.switches from anon, authenticated;
grant select, insert, update, delete on public.requests, public.spend, public.switches to service_role;

insert into public.switches (key, value) values
  ('ai', 'on'), ('sync', 'on'), ('mcp', 'on'),
  ('monthly_cap_microusd', '20000000'), ('daily_cap_microusd', '3000000');

-- Mikrodollar je Million Token. Quelle: platform.claude.com/docs/en/about-claude/pricing, 23.12.2026.
-- choice ist der Name in tiers.models.
create table intern.prices (
  model text primary key,
  choice text,
  input bigint not null,
  cache_write bigint not null,
  cache_read bigint not null,
  output bigint not null
);
insert into intern.prices values
  ('claude-sonnet-5-6', 'standard', 2000000, 2500000, 100000, 10000000),
  ('claude-opus-5-6', 'thorough', 4000000, 5000000, 200000, 20000000),
  ('claude-haiku-5-5', null, 100000, 125000, 10000, 500000);

-- Ab dieser Länge der Eingabe, Cache mitgezählt, gilt der höhere Preis für den ganzen Aufruf.
create table intern.long_prices (
  model text primary key references intern.prices,
  above_input bigint not null,
  input bigint not null,
  cache_write bigint not null,
  cache_read bigint not null,
  output bigint not null
);
insert into intern.long_prices values
  ('claude-haiku-5-5', 100000, 500000, 625000, 50000, 2500000);

-- Erlaubte Paare aus Art und Modell mit dem Betrag, der vor dem Aufruf gebucht wird.
create table intern.reservations (
  kind text,
  model text references intern.prices,
  microusd bigint not null check (microusd > 0),
  primary key (kind, model)
);
insert into intern.reservations values
  ('chat', 'claude-sonnet-5-6', 300000),
  ('chat', 'claude-opus-5-6', 550000),
  ('meal', 'claude-sonnet-5-6', 300000),
  ('cards', 'claude-haiku-5-5', 300000),
  ('research', 'claude-sonnet-5-6', 400000);

create function intern.week_start(p_day date) returns date
language sql immutable set search_path = ''
as $$ select p_day - (extract(isodow from p_day)::int - 1) $$;

create function intern.resets_at(p_day date) returns text
language sql stable set search_path = ''
as $$
  select to_char(
    (intern.week_start(p_day) + 7)::timestamp at time zone 'Europe/Berlin' at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS"Z"')
$$;

create function intern.week_used(p_user uuid, p_day date) returns bigint
language sql stable set search_path = ''
as $$
  select coalesce(sum(cost_microusd), 0)::bigint from public.requests
  where user_id = p_user and day >= intern.week_start(p_day)
$$;

create function intern.photos_used(p_user uuid, p_day date) returns int
language sql stable set search_path = ''
as $$
  select coalesce(sum(images), 0)::int from public.requests where user_id = p_user and day = p_day
$$;

-- Fehlt ein Schalter oder ist er unlesbar, gilt er als aus und eine Grenze als 0.
create function intern.is_on(p_key text) returns boolean
language sql stable set search_path = ''
as $$ select exists (select from public.switches where key = p_key and value = 'on') $$;

create function intern.cap(p_key text) returns bigint
language sql stable set search_path = ''
as $$
  select coalesce(
    (select case when value ~ '^[0-9]{1,15}$' then value::bigint end from public.switches where key = p_key), 0)
$$;

-- Null, wenn es das Konto nicht gibt.
create function intern.account_state(p_user uuid, p_now timestamptz) returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'blocked', a.blocked,
    'features', jsonb_build_object(
      'ai', intern.is_on('ai'),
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

-- Lehnt mit {"ok": false} ab und wirft dabei nie: Sonst würde auch das Schließen
-- liegengebliebener Anfragen zurückgerollt, und das Konto bliebe "busy".
create function intern.begin_request(p_user uuid, p_kind text, p_model text, p_images int, p_now timestamptz)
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

create function public.account_state(p_user uuid) returns jsonb
language sql stable security definer set search_path = ''
as $$ select intern.account_state(p_user, now()) $$;

create function public.begin_request(p_user uuid, p_kind text, p_model text, p_images int) returns jsonb
language sql volatile security definer set search_path = ''
as $$ select intern.begin_request(p_user, p_kind, p_model, p_images, now()) $$;

-- Bucht die Differenz zwischen Reservierung und echten Kosten, höchstens einmal je Anfrage und
-- auch dann, wenn das Konto inzwischen gelöscht ist. Bei unbrauchbaren Zahlen bleibt die Reservierung.
-- Kommt der Abschluss erst nach dem Zwangsschließen, bucht er nur noch nach oben.
create function public.finish_request(p_id uuid, p_usage jsonb) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_request public.requests;
  v_price record;
  v_input int := (p_usage ->> 'input')::int;
  v_cache_write int := (p_usage ->> 'cache_write')::int;
  v_cache_read int := (p_usage ->> 'cache_read')::int;
  v_output int := (p_usage ->> 'output')::int;
  v_cost bigint;
begin
  if least(v_input, v_cache_write, v_cache_read, v_output) < 0
    or num_nulls(v_input, v_cache_write, v_cache_read, v_output) > 0 then
    raise exception 'usage_invalid';
  end if;

  select * into v_request from public.requests where id = p_id for update;
  if not found or v_request.state = 'done' then
    return;
  end if;
  select input, cache_write, cache_read, output into v_price from intern.long_prices
  where model = v_request.model and v_input::bigint + v_cache_write + v_cache_read > above_input;
  if not found then
    select input, cache_write, cache_read, output into strict v_price from intern.prices
    where model = v_request.model;
  end if;
  v_cost := ceil((v_input::numeric * v_price.input + v_cache_write::numeric * v_price.cache_write
    + v_cache_read::numeric * v_price.cache_read + v_output::numeric * v_price.output) / 1000000);
  if v_request.state = 'expired' then
    v_cost := greatest(v_cost, v_request.cost_microusd);
  end if;

  update public.requests set state = 'done', cost_microusd = v_cost,
    input = v_input, cache_write = v_cache_write, cache_read = v_cache_read, output = v_output
  where id = p_id;
  update public.spend set microusd = microusd + v_cost - v_request.cost_microusd
  where day = v_request.day;
  if not found then
    raise exception 'spend_missing';
  end if;
end
$$;

grant execute on function public.account_state(uuid), public.begin_request(uuid, text, text, int),
  public.finish_request(uuid, jsonb) to service_role;

-- Nachtlauf. Jede spätere Migration ersetzt die Funktion und ergänzt ihre Tabellen.
create function intern.nightly(p_now timestamptz) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  delete from auth.users u using public.accounts a
  where a.user_id = u.id and a.last_seen < intern.berlin_day(p_now) - 180;
  delete from public.requests where day < intern.berlin_day(p_now) - 90;
  -- Supabase Auth notiert hier jede Anmeldung und Löschung mit der vollen Kennung des Kontos.
  delete from auth.audit_log_entries where created_at < p_now - interval '7 days';
end
$$;

create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule('nachtlauf', '15 3 * * *', 'select intern.nightly(now())');
