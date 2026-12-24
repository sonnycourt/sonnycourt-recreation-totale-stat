-- Accès YouTube isolés de la progression vidéo DVP. Réexécutable.
begin;
create table if not exists public.dvyt_access (
  token uuid primary key default gen_random_uuid(),
  email text not null unique check(email=lower(btrim(email)) and length(email)<=254 and email like '%@%.%'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  constraint dvyt_duration check (expires_at-created_at=interval '24 hours')
);
alter table public.dvyt_access enable row level security;
revoke all on public.dvyt_access from public,anon,authenticated,service_role;
grant select, insert(email) on public.dvyt_access to service_role;
commit;
