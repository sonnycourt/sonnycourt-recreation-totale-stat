import {dvpDb} from './lib/dvp-access.mjs';
import {H2,YOUTUBE,REMINDER,offerFields} from './lib/dvyt-mail.mjs';
export const config={schedule:'* * * * *'};

// Only enqueue near H-2. A permanent group membership makes retries idempotent.
export async function enqueue(row,{env=process.env,fetcher=fetch,now=Date.now}={}){
  const buyers=env.MAILERLITE_GROUP_DELTA_VISION_BUYERS;
  if(!buyers||!env.MAILERLITE_API_KEY)throw Error('missing_config');
  const due=()=>{const left=Date.parse(row.expires_at)-now();return left<=H2&&left>H2-300000;};
  if(!due())return false;
  const headers={Authorization:'Bearer '+env.MAILERLITE_API_KEY,Accept:'application/json'};
  const root='https://connect.mailerlite.com/api/subscribers/';
  const r=await fetcher(root+encodeURIComponent(row.email),{headers,signal:AbortSignal.timeout(4000)});
  if(r.status===404)return false;
  if(!r.ok)throw Error('subscriber_read');
  const {data}=await r.json();
  if(data?.status!=='active'||data.email.toLowerCase()!==row.email||!Array.isArray(data.groups))return false;
  const ids=data.groups.map(g=>String(g.id));
  if(!ids.includes(YOUTUBE)||ids.includes(buyers)||ids.includes(REMINDER))return false;
  if(data.fields?.dvyt_personal_url!==offerFields(row).dvyt_personal_url || !due())return false;
  const result=await fetcher(root+data.id+'/groups/'+REMINDER,{method:'POST',headers,signal:AbortSignal.timeout(4000)});
  if(!result.ok)throw Error('enqueue_failed');
  return true;
}
export default async function scheduled(){
  const end=Date.now()+H2;
  const rows=await dvpDb('dvyt_access?select=email,token,expires_at&expires_at=lte.'+new Date(end).toISOString()+'&expires_at=gt.'+new Date(end-300000).toISOString()+'&order=expires_at.asc');
  let errors=0;
  for(const row of rows){
    try{await enqueue(row);}catch{errors++;}
  }
  if(errors)console.error('DVYT reminders failed',errors);
  return new Response(null,{status:errors?503:204});
}
