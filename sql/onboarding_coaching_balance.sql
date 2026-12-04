-- Contrôle privé des coachings pour Romain. Aucune communication externe.
begin;
set local lock_timeout='5s';
create table if not exists public.onboarding_coaching_checks (
  case_id uuid not null references public.onboarding_cases(id) on delete cascade,
  number smallint not null check(number between 1 and 3),
  scheduled_at timestamptz not null,
  decision text not null check(decision in ('clear','unknown','unpaid')),
  checked_at timestamptz not null default now(),
  primary key(case_id,number,scheduled_at)
);
alter table public.onboarding_coaching_checks enable row level security;
revoke all on public.onboarding_coaching_checks from public,anon,authenticated;
grant select,insert,update on public.onboarding_coaching_checks to service_role;
alter table public.onboarding_coaching_sessions drop constraint if exists onboarding_coaching_sessions_status_check;
alter table public.onboarding_coaching_sessions add constraint onboarding_coaching_sessions_status_check
  check(status in ('pending','planned','completed','absent','cancelled','unannounced','late_cancel','unpaid_cancelled'));

create or replace view public.onboarding_coaching_due with (security_invoker=true) as
select c.id as case_id,n.number,dt.at as scheduled_at,c.plan,ch.checked_at from public.onboarding_cases c
cross join generate_series(1,3) as n(number)
left join public.onboarding_coaching_sessions s on s.case_id=c.id and s.number=n.number
cross join lateral (select case when n.number=1 then c.coaching_at else s.scheduled_at end as at) dt
left join public.onboarding_coaching_checks ch on ch.case_id=c.id and ch.number=n.number and ch.scheduled_at=dt.at
where dt.at between now() and now()+interval '24 hours'
and coalesce(s.status,'pending') in ('planned','pending')
and c.plan in ('paid_monthly','twelve','six','legacy_three')
and not exists(select 1 from public.onboarding_case_organization o where o.case_id=c.id and o.archived_at is not null);
revoke all on public.onboarding_coaching_due from public,anon,authenticated;
grant select on public.onboarding_coaching_due to service_role;

create or replace function public.onboarding_record_coaching_check(p_case uuid,p_number integer,p_at timestamptz,p_decision text,p_plan text)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  perform 1 from public.onboarding_cases where id=p_case for update;
  if not exists(select 1 from public.onboarding_coaching_due where case_id=p_case and number=p_number and scheduled_at=p_at and plan=p_plan) then return; end if;
  insert into public.onboarding_coaching_checks(case_id,number,scheduled_at,decision) values(p_case,p_number,p_at,p_decision)
  on conflict(case_id,number,scheduled_at) do update set decision=excluded.decision,checked_at=now()
  where onboarding_coaching_checks.decision<>'unpaid';
  if p_decision='unpaid' then
    insert into public.onboarding_coaching_sessions(case_id,number,scheduled_at,status,updated_by)
    values(p_case,p_number,case when p_number<>1 then p_at end,'unpaid_cancelled',0)
    on conflict(case_id,number) do update set status='unpaid_cancelled',updated_at=now(),updated_by=0;
    update public.onboarding_cases set version=version+1,updated_at=now() where id=p_case;
  end if;
end $$;
revoke all on function public.onboarding_record_coaching_check(uuid,integer,timestamptz,text,text) from public,anon,authenticated;
grant execute on function public.onboarding_record_coaching_check(uuid,integer,timestamptz,text,text) to service_role;

create or replace function public.onboarding_save_with_coachings(
  p_actor bigint,p_case uuid,p_version integer,p_command uuid,p_patch jsonb,p_kind text,p_note text,
  p_occurred_at timestamptz,p_sessions jsonb
) returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare result jsonb; replay boolean; s jsonb; n integer; at_time timestamptz; duration integer; session_status text;
begin
  -- Même verrou que l'ancien protocole : aucun écrasement entre les deux interfaces.
  perform 1 from public.onboarding_cases where id=p_case for update;
  select exists(select 1 from public.onboarding_events where command_id=p_command) into replay;
  result:=public.onboarding_save_case_v2(p_actor,p_case,p_version,p_command,p_patch,p_kind,p_note,p_occurred_at);
  if replay then
    return jsonb_build_object('case',result,'coachings',coalesce((select jsonb_agg(to_jsonb(t) order by number) from public.onboarding_coaching_sessions t where case_id=p_case),'[]'::jsonb));
  end if;
  if p_sessions is null or jsonb_typeof(p_sessions)<>'array' then raise exception 'onboarding_invalid_coaching'; end if;
  if jsonb_array_length(p_sessions)<>3 then raise exception 'onboarding_invalid_coaching'; end if;
  for n in 1..3 loop
    s:=p_sessions->(n-1);
    if jsonb_typeof(s)<>'object' then raise exception 'onboarding_invalid_coaching'; end if;
    if (s->>'number') is distinct from n::text or jsonb_typeof(s->'number') is distinct from 'number'
      or (s->>'status') is null or (s->>'status') not in ('pending','planned','completed','absent','cancelled','unannounced','late_cancel','unpaid_cancelled')
      or jsonb_typeof(s->'notes') is distinct from 'string' or length(s->>'notes')>6000
      or not (s ?& array['number','status','scheduled_at','duration_minutes','notes'])
      or exists(select 1 from jsonb_object_keys(s) k where k not in ('number','status','scheduled_at','duration_minutes','notes'))
      then raise exception 'onboarding_invalid_coaching'; end if;
    if jsonb_typeof(s->'scheduled_at') not in ('null','string')
      or jsonb_typeof(s->'duration_minutes') not in ('null','number') then raise exception 'onboarding_invalid_coaching'; end if;
    if s->>'duration_minutes' is not null and (s->>'duration_minutes') !~ '^[0-9]{1,3}$' then raise exception 'onboarding_invalid_coaching'; end if;
    if s->>'scheduled_at' is not null and (s->>'scheduled_at') !~ '^\d{4}-\d{2}-\d{2}T.*Z$' then raise exception 'onboarding_invalid_coaching'; end if;
    at_time:=(s->>'scheduled_at')::timestamptz;
    duration:=(s->>'duration_minutes')::integer;
    session_status:=s->>'status';
    if (at_time is not null and (not isfinite(at_time) or at_time<'2000-01-01'::timestamptz))
      or (duration is not null and (duration<1 or duration>240))
      or (session_status='pending' and at_time is not null)
      or (session_status in ('completed','absent','cancelled','unannounced','late_cancel','unpaid_cancelled') and at_time is null)
      or (session_status in ('completed','absent','unannounced') and at_time>now()+interval '5 minutes')
      or (session_status='completed' and duration is null)
      or (n=1 and at_time is distinct from (result->>'coaching_at')::timestamptz)
      then raise exception 'onboarding_invalid_coaching'; end if;
    if exists(select 1 from public.onboarding_coaching_checks where case_id=p_case and number=n and scheduled_at=at_time and decision='unpaid') then
      session_status:='unpaid_cancelled';
    elsif session_status='unpaid_cancelled' then raise exception 'onboarding_invalid_coaching';
    end if;
    insert into public.onboarding_coaching_sessions(case_id,number,status,scheduled_at,duration_minutes,notes,updated_by)
    values(p_case,n,session_status,case when n=1 then null else at_time end,duration,s->>'notes',p_actor)
    on conflict(case_id,number) do update set status=excluded.status,scheduled_at=excluded.scheduled_at,
      duration_minutes=excluded.duration_minutes,notes=excluded.notes,updated_by=p_actor,updated_at=now();
  end loop;
  insert into public.onboarding_coaching_revisions(command_id,case_id,actor_id,sessions)
  values(p_command,p_case,p_actor,p_sessions);
  return jsonb_build_object('case',result,'coachings',coalesce((select jsonb_agg(to_jsonb(t) order by number) from public.onboarding_coaching_sessions t where case_id=p_case),'[]'::jsonb));
end $$;
revoke all on function public.onboarding_save_with_coachings(bigint,uuid,integer,uuid,jsonb,text,text,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.onboarding_save_with_coachings(bigint,uuid,integer,uuid,jsonb,text,text,timestamptz,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
