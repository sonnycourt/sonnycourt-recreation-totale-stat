import {supabaseGet,supabasePost} from './lib/supabase-rest.mjs';
import {loadOnboardingPayments} from './lib/onboarding-payments.mjs';
import {scheduledJson} from './lib/scheduled-response.mjs';

async function db(path){
  const result=await supabaseGet(path);
  if(!result.ok)throw Error('coaching_checks_read_failed');
  return result.data;
}

export default async function run(){
  const cutoff=encodeURIComponent(new Date(Date.now()-30*60000).toISOString());
  const due=await db(`onboarding_coaching_due?or=(checked_at.is.null,checked_at.lt.${cutoff})&order=checked_at.asc.nullsfirst,scheduled_at.asc&limit=3`);
  await Promise.all(due.map(async slot=>{
    const report=await loadOnboardingPayments(db,`&id=eq.${slot.case_id}`,{store:{get:async()=>null,set:async()=>{}}});
    const facts=report.rows[0];
    const decision=facts?.available&&!facts.stale&&facts.plan===slot.plan?facts.arrears:'unknown';
    const result=await supabasePost('rpc/onboarding_record_coaching_check',{
      p_case:slot.case_id,p_at:slot.scheduled_at,p_number:slot.number,p_plan:slot.plan,p_decision:decision||'unknown'
    });
    if(!result.ok)throw Error('coaching_check_write_failed');
  }));
  return scheduledJson({checked:due.length});
}
