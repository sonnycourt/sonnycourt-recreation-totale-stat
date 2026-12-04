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
      const checks=await db(`onboarding_coaching_checks?case_id=in.(${ids.join(',')})&select=case_id,number,scheduled_at,decision&order=checked_at.desc&limit=1000`);
      for(const row of batch)row.checks=checks.filter(c=>c.case_id===row.id);
    }catch{/* Le contrôle apparaît à vérifier si la source manque. */}
  }
}
export function coachingPaymentLabel(plan,slot,checks=[]) {
  if(slot.status==='unpaid_cancelled')return 'Annulé pour impayé · 0 € · crédit conservé';
  if(slot.status!=='planned'||!slot.scheduled_at||!['paid_monthly','six','twelve','legacy_three'].includes(plan))return '';
  const decision=checks.find(c=>c.number===slot.number&&Date.parse(c.scheduled_at)===Date.parse(slot.scheduled_at))?.decision;
  if(decision==='clear')return 'Mensualités vérifiées';
  if(decision==='unpaid')return 'Annulé pour impayé · 0 €';
  if(Date.parse(slot.scheduled_at)>Date.now()+86400000)return 'Contrôle prévu à J−1';
  return 'Paiement à vérifier dans Spiffy';
}
