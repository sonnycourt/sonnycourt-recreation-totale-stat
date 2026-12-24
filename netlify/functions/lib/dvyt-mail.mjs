export const YOUTUBE='207112373851391913';
export const REMINDER='207745058714158618';
export const H2=7200000;
export function offerFields({token,expires_at}){
  const end=Date.parse(expires_at);
  return {
    dvyt_personal_url:'https://sonnycourt.com/delta-vision/?utm_source=mailerlite&utm_medium=email&utm_campaign=dvyt-h2#dvyt='+token,
    dvyt_offer_deadline:new Date(end).toISOString(),
    dvyt_reminder_at:new Date(end-H2).toISOString()
  };
}
export function byEmail(email){
  return 'dvyt_access?select=token,expires_at&email=eq.'+encodeURIComponent(JSON.stringify(email))+'&limit=1';
}
export async function syncYoutube(identity,row,{env=process.env,fetcher=fetch}={}){
  const fields=offerFields(row);
  if(identity.firstName)fields.name=identity.firstName;
  if(identity.phone)fields.phone=identity.phone;
  const r=await fetcher('https://connect.mailerlite.com/api/subscribers',{
    method:'POST',headers:{Authorization:'Bearer '+env.MAILERLITE_API_KEY,Accept:'application/json','Content-Type':'application/json'},
    body:JSON.stringify({email:identity.email,fields,groups:[YOUTUBE],resubscribe:false}),
    signal:AbortSignal.timeout(10000)
  });
  if(!r.ok||!(await r.json()).data?.id)throw Error('dvyt_sync_failed');
}
