import {deltaIdentity,deltaJson,saveDeltaSubscriber} from './lib/delta-vision-mailerlite.mjs';
import {requestBody,dvpDb,validToken} from './lib/dvp-access.mjs';

export const config={path:'/.netlify/functions/dvyt-register',rateLimit:{windowLimit:8,windowSize:60,aggregateBy:['ip','domain']}};

export function createHandler({env=process.env,fetcher=fetch}={}) {
  return async req=>{
    const {input,status}=await requestBody(req);
    if(status) return deltaJson(status,{ok:false});
    const identity=deltaIdentity({email:input.email},{emailOnly:true});
    if(!identity || input.website || input.offerRequested!==true) return deltaJson(400,{ok:false});
    if(!env.MAILERLITE_API_KEY || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)
      return deltaJson(503,{ok:false});
    try {
      await saveDeltaSubscriber(identity,{
        env:{MAILERLITE_API_KEY:env.MAILERLITE_API_KEY,MAILERLITE_GROUP_DELTA_VISION_REGISTRATIONS:'207112373851391913'},
        fetcher
      });
      // Only the first insert sets the deadline. Concurrent retries never replace it.
      const key=env.SUPABASE_SERVICE_ROLE_KEY;
      const inserted=await fetcher(env.SUPABASE_URL+'/rest/v1/dvyt_access?on_conflict=email',{
        method:'POST',headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',
          Prefer:'resolution=ignore-duplicates,return=minimal'},
        body:JSON.stringify({email:identity.email}),signal:AbortSignal.timeout(5000)
      });
      if(!inserted.ok) throw Error('access_insert_failed');
      const email=encodeURIComponent(JSON.stringify(identity.email));
      const rows=await dvpDb('dvyt_access?select=token&email=eq.'+email+'&limit=1',{env,fetcher});
      const token=rows?.[0]?.token;
      if(!validToken(token)) throw Error('access_missing');
      return deltaJson(200,{ok:true,token});
    } catch {
      return deltaJson(503,{ok:false});
    }
  };
}
export default createHandler();
