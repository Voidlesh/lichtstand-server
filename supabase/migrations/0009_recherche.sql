-- Recherche im Netz: eigener Schalter, und jede Suche kostet zusätzlich zu den Token. Karten reservieren weniger.

-- Aus, bis jemand sie nach dieser Migration bewusst einschaltet. 0002 legt ai und mcp mit „on“ an, ein neues Projekt
-- wäre sonst sofort offen.
insert into public.switches (key, value) values ('ai', 'off'), ('mcp', 'off'), ('research', 'off')
on conflict (key) do update set value = excluded.value;

-- Mikrodollar je Suche: 10 $ für 1000. Quelle: platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool,
-- 25.12.2026.
alter table intern.prices add column search bigint not null default 10000;
alter table public.requests add column searches int not null default 0;

-- Karten: höchstens zwei Aufrufe mit 20000 Token Eingabe und 3000 Ausgabe, das sind 7000.
update intern.reservations set microusd = 10000 where kind = 'cards' and model = 'claude-haiku-5-5';

-- Lehnt mit {"ok": false} ab und wirft dabei nie: Sonst würde auch das Schließen
-- liegengebliebener Anfragen zurückgerollt, und das Konto bliebe "busy".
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
  if p_kind = 'research' and not intern.is_on('research') then
    return '{"ok": false, "code": "research_off"}';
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

-- Bucht die Differenz zwischen Reservierung und echten Kosten, höchstens einmal je Anfrage und
-- auch dann, wenn das Konto inzwischen gelöscht ist. Bei unbrauchbaren Zahlen bleibt die Reservierung.
-- Kommt der Abschluss erst nach dem Zwangsschließen, bucht er nur noch nach oben.
create or replace function public.finish_request(p_id uuid, p_usage jsonb) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_request public.requests;
  v_price record;
  v_input int := (p_usage ->> 'input')::int;
  v_cache_write int := (p_usage ->> 'cache_write')::int;
  v_cache_read int := (p_usage ->> 'cache_read')::int;
  v_output int := (p_usage ->> 'output')::int;
  -- Fehlt bei Functions von vor dieser Migration, die nicht suchen.
  v_searches int := coalesce((p_usage ->> 'searches')::int, 0);
  v_cost bigint;
begin
  if least(v_input, v_cache_write, v_cache_read, v_output, v_searches) < 0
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
    + v_cache_read::numeric * v_price.cache_read + v_output::numeric * v_price.output) / 1000000)
    + v_searches * (select search from intern.prices where model = v_request.model);
  if v_request.state = 'expired' then
    v_cost := greatest(v_cost, v_request.cost_microusd);
  end if;

  update public.requests set state = 'done', cost_microusd = v_cost,
    input = v_input, cache_write = v_cache_write, cache_read = v_cache_read, output = v_output,
    searches = v_searches
  where id = p_id;
  update public.spend set microusd = microusd + v_cost - v_request.cost_microusd
  where day = v_request.day;
  if not found then
    raise exception 'spend_missing';
  end if;
end
$$;
