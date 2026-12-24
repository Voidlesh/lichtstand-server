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
