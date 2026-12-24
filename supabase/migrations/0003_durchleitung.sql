-- Zufällige Kennung für Anthropic (metadata.user_id). Sie verrät nichts über das Konto, auch nicht dessen Kennung.
alter table public.accounts add column anthropic_pseudonym uuid not null default gen_random_uuid();

-- Nachtlauf: Scheitert ein Schritt, laufen die anderen trotzdem. Ins Protokoll kommt nur der SQLSTATE,
-- weil der Fehlertext Werte aus Zeilen enthalten kann.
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
end
$$;
