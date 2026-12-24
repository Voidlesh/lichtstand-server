-- Jede Zeile ist eine Lücke. Nur lesend, auch für das echte Projekt gedacht (SQL-Editor).
with rollen(rolle) as (values ('anon'), ('authenticated')),
tabellen as (
  select c.oid, c.relname, c.relrowsecurity, c.relkind from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
)
select 'Tabelle ohne RLS' as luecke, relname::text as name from tabellen where not relrowsecurity
union all
select 'Policy vorhanden', tablename || '.' || policyname from pg_policies where schemaname = 'public'
union all
select 'Tabelle offen für ' || rolle, relname from tabellen, rollen
where has_table_privilege(rolle, oid, 'select, insert, update, delete, truncate, references, trigger')
  or has_any_column_privilege(rolle, oid, 'select, insert, update, references')
union all
select 'Funktion offen für ' || rolle, p.oid::regprocedure::text from pg_proc p, rollen
where p.pronamespace in ('public'::regnamespace, 'intern'::regnamespace)
  and has_function_privilege(rolle, p.oid, 'execute')
union all
select 'Schema intern offen für ' || rolle, 'intern'
from (select rolle from rollen union all values ('service_role')) r
where has_schema_privilege(rolle, 'intern', 'usage, create')
order by 1, 2;
