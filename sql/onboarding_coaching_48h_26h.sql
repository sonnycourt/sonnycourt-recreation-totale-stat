-- À exécuter dans Supabase. Aucun rendez-vous existant modifié à l’installation.
begin;
set local lock_timeout='5s';
alter table public.onboarding_coaching_checks add column if not exists precheck_decision text
  check(precheck_decision in ('clear','unpaid','unknown'));
create or replace view public.onboarding_coaching_due with (security_invoker=true) as
select c.id as case_id,n.number,dt.at as scheduled_at,c.plan,case when dt.at <= now()+interval '26 hours' and ch.checked_at < dt.at-interval '26 hours' then null::timestamptz else ch.checked_at end as checked_at from public.onboarding_cases c
cross join generate_series(1,3) as n(number)
left join public.onboarding_coaching_sessions s on s.case_id=c.id and s.number=n.number
cross join lateral (select case when n.number=1 then c.coaching_at else s.scheduled_at end as at) dt
left join public.onboarding_coaching_checks ch on ch.case_id=c.id and ch.number=n.number and ch.scheduled_at=dt.at
where dt.at > now()+interval '24 hours' and dt.at <= now()+interval '48 hours'
and (ch.checked_at is null or (
  dt.at <= now()+interval '26 hours' and
  (ch.checked_at < dt.at-interval '26 hours' or (ch.decision='unknown' and ch.checked_at <= now()-interval '30 minutes'))
))
and coalesce(s.status,'pending') in ('planned','pending')
and c.plan in ('paid_monthly','twelve','six','legacy_three')
and not exists(select 1 from public.onboarding_case_organization o where o.case_id=c.id and o.archived_at is not null);
revoke all on public.onboarding_coaching_due from public,anon,authenticated;
grant select on public.onboarding_coaching_due to service_role;

create or replace function public.onboarding_record_coaching_check(p_case uuid,p_number integer,p_at timestamptz,p_decision text,p_plan text)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare preliminary boolean;
begin
  perform 1 from public.onboarding_cases where id=p_case for update;
  if not exists(select 1 from public.onboarding_coaching_due where case_id=p_case and number=p_number and scheduled_at=p_at and plan=p_plan) then return; end if;
  if p_at<=clock_timestamp()+interval '24 hours' then return; end if;
  preliminary:=p_at>clock_timestamp()+interval '26 hours';
  insert into public.onboarding_coaching_checks(case_id,number,scheduled_at,decision,precheck_decision) values(p_case,p_number,p_at,
    case when preliminary and p_decision='unpaid' then 'unknown' else p_decision end,
    case when preliminary then p_decision end)
  on conflict(case_id,number,scheduled_at) do update set decision=excluded.decision,checked_at=clock_timestamp(),
    precheck_decision=coalesce(excluded.precheck_decision,onboarding_coaching_checks.precheck_decision)
  where onboarding_coaching_checks.decision<>'unpaid';
  if not preliminary and p_decision='unpaid' then
    insert into public.onboarding_coaching_sessions(case_id,number,scheduled_at,status,updated_by)
    values(p_case,p_number,case when p_number<>1 then p_at end,'unpaid_cancelled',0)
    on conflict(case_id,number) do update set status='unpaid_cancelled',updated_at=now(),updated_by=0;
    update public.onboarding_cases set version=version+1,updated_at=now() where id=p_case;
  end if;
end $$;
revoke all on function public.onboarding_record_coaching_check(uuid,integer,timestamptz,text,text) from public,anon,authenticated;
grant execute on function public.onboarding_record_coaching_check(uuid,integer,timestamptz,text,text) to service_role;

notify pgrst, 'reload schema';
commit;
