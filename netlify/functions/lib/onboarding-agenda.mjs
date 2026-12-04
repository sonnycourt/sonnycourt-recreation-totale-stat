import {isUuid,parisDay} from './onboarding-domain.mjs';
import {coachingSlots} from './onboarding-coachings.mjs';
import {withOrganization} from './onboarding-organization.mjs';

export function validAgendaRange(from,to) {
  const valid=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)
    &&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
  return valid(from)&&valid(to)&&to>=from&&(Date.parse(to)-Date.parse(from))<=42*86400000;
}
export function agendaEvents(rows,sessions,{from,to}) {
  const events=[];
  for(const row of rows){
    if(row.organization?.archived_at)continue;
    const add=(key,label,at,status)=>{
      if(!at||!Number.isFinite(Date.parse(at)))return;
      const day=parisDay(at);if(day<from||day>to)return;
      events.push({id:`${row.id}:${key}`,case_id:row.id,name:row.preferred_name||row.display_name,email:row.email,
        key,label,at,day,status,time_zone:row.organization?.time_zone||'',meeting_link:status==='unpaid_cancelled'?'':row.organization?.meeting_links?.[key]||''});
    };
    if(row.status==='booked')add('onboarding','Onboarding',row.onboarding_at,'planned');
    for(const slot of coachingSlots(row,sessions.filter(s=>s.case_id===row.id))){
      if(['planned','unpaid_cancelled'].includes(slot.status)){
        const payment=coachingPaymentLabel(row.plan,slot,row.checks);
        add(`coaching${slot.number}`,[`Coaching ${slot.number}`,payment].filter(Boolean).join(' · '),slot.scheduled_at,slot.status);
      }
    }
  }
  return events.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||a.id.localeCompare(b.id));
}
export async function loadAgenda(db,scope,range) {
  const rows=[];
  const select='id,plan,display_name,preferred_name,email,status,onboarding_at,coaching_at,coaching_booked';
  for(let offset=0;;offset=rows.length){
    const batch=await db(`onboarding_cases?select=${select}${scope}&order=id.asc&limit=1000&offset=${offset}`);
    if(!Array.isArray(batch))throw Error('agenda unavailable');
    if(!batch.length)break;
    rows.push(...batch);if(rows.length>10000)throw Error('agenda limit');
  }
  const organized=await withOrganization(db,rows,scope),sessions=[];
  for(let start=0;start<rows.length;start+=200){
    const ids=rows.slice(start,start+200).map(r=>r.id);
    if(!ids.every(isUuid))throw Error('invalid case');
    const records=await db(`onboarding_cases?id=in.(${ids.join(',')})${scope}&select=id,sessions:onboarding_coaching_sessions(number,status,scheduled_at)`);
    if(!Array.isArray(records)||records.length!==ids.length)throw Error('agenda changed');
    for(const r of records){
      if(!Array.isArray(r.sessions))throw Error('agenda sessions unavailable');
      sessions.push(...r.sessions.map(s=>({...s,case_id:r.id})));
    }
  }
  await attachCoachingChecks(db,organized.rows);
  return {events:agendaEvents(organized.rows,sessions,range),organizationReady:organized.ready,...range};
}

export async function attachCoachingChecks(db,rows) {
  for(let i=0;i<rows.length;i+=100){
    const batch=rows.slice(i,i+100);
    const ids=batch.map(r=>r.id);
    if(!ids.every(isUuid))throw Error('invalid case');
    try{
      const checks=await db(`onboarding_coaching_checks?case_id=in.(${ids.join(',')})&select=case_id,number,scheduled_at,decision,checked_at,precheck_decision&order=checked_at.desc&limit=1000`);
      for(const row of batch)row.checks=checks.filter(c=>c.case_id===row.id);
    }catch{/* Le contrôle apparaît à vérifier si la source manque. */}
  }
}
export function coachingPaymentLabel(plan,slot,checks=[]) {
  if(slot.status==='unpaid_cancelled')return 'Annulé pour impayé · 0 € · crédit conservé';
  if(slot.status!=='planned'||!slot.scheduled_at||!['paid_monthly','six','twelve','legacy_three'].includes(plan))return '';
  const check=checks.find(c=>c.number===slot.number&&Date.parse(c.scheduled_at)===Date.parse(slot.scheduled_at));
  const hours=(Date.parse(slot.scheduled_at)-Date.now())/3600000;
  const final=check&&Date.parse(check.checked_at)>=Date.parse(slot.scheduled_at)-26*3600000;
  if(final&&check.decision==='clear')return 'Mensualités vérifiées';
  if(hours<=24)return 'Délai d’annulation passé · vérification administrative';
  if(final)return 'Paiement à vérifier par l’admin avant H−24';
  if(check?.precheck_decision==='unpaid')return 'Impayé à H−48 · recontrôle à H−26';
  if(check?.precheck_decision==='clear')return 'Premier contrôle OK · recontrôle à H−26';
  if(check?.precheck_decision==='unknown')return 'Paiement à vérifier par l’admin · recontrôle à H−26';
  return hours>48?'Contrôles prévus à H−48 et H−26':'Contrôle du paiement en attente';
}

export async function upcomingPaymentAlerts(db,now=Date.now()) {
  const from=new Date(now).toISOString(),to=new Date(now+48*3600000).toISOString();
  const rows=await db(`onboarding_coaching_checks?scheduled_at=gte.${from}&scheduled_at=lte.${to}&decision=in.(unknown,unpaid)&select=number,scheduled_at,decision,precheck_decision,member:onboarding_cases!inner(id,preferred_name,display_name,coaching_at,sessions:onboarding_coaching_sessions(number,status,scheduled_at),organization:onboarding_case_organization(archived_at))&order=scheduled_at.asc`);
  return rows.flatMap(check=>{
    const member=check.member;
    if(!member||[member.organization].flat().some(o=>o?.archived_at))return [];
    const slot=coachingSlots(member,member.sessions).find(s=>s.number===check.number);
    if(Date.parse(slot?.scheduled_at)!==Date.parse(check.scheduled_at)||!['planned','unpaid_cancelled'].includes(slot.status))return [];
    const message=slot.status==='unpaid_cancelled'?'Annulé pour impayé · prévenir l’élève par email':check.precheck_decision==='unpaid'?'Impayé détecté · vérifier avec l’élève':'Paiement à vérifier dans Spiffy';
    return [{id:member.id,name:member.preferred_name||member.display_name,at:slot.scheduled_at,message}];
  });
}
