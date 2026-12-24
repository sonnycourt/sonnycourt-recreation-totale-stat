import assert from 'node:assert/strict';
import {createHandler} from '../netlify/functions/dvyt-register.js';
import {enqueue} from '../netlify/functions/dvyt-reminders.js';
import {byEmail,H2,YOUTUBE,REMINDER} from '../netlify/functions/lib/dvyt-mail.mjs';
import checkout from '../netlify/functions/delta-vision-register.js';
const env={SUPABASE_URL:'https://example.com',SUPABASE_SERVICE_ROLE_KEY:'mock',MAILERLITE_API_KEY:'mock',MAILERLITE_GROUP_DELTA_VISION_BUYERS:'123',MAILERLITE_GROUP_DELTA_VISION_REGISTRATIONS:'456'};
const now=Date.now(),row={email:'a@example.com',token:crypto.randomUUID(),expires_at:new Date(now+H2).toISOString()};
let payload,writes=0,found=true;
const fetcher=async(url,opts)=>{
 if(url.startsWith(env.SUPABASE_URL))return opts.method==='POST'?new Response(null,{status:201}):Response.json(found?[row]:[]);
 payload=JSON.parse(opts.body);return Response.json({data:{id:'1'}});
};
const request=()=>new Request('https://example.com/form',{method:'POST',headers:{origin:'https://example.com','content-type':'application/json'},body:JSON.stringify({email:row.email,firstName:'Test',offerRequested:true})});
for(const email of [row.email,'first+tag@example.com','name&test@example.com']){
  const params=new URL(byEmail(email),env.SUPABASE_URL).searchParams;
  assert.equal(params.get('email'),'eq.'+email);
  assert.equal(params.get('limit'),'1');
}
const rejected=await createHandler({env,fetcher:async (url,opts)=>url.startsWith(env.SUPABASE_URL)?fetcher(url,opts):new Response(null,{status:422})})(request());
assert.deepEqual(await rejected.json(),{ok:true,token:row.token});
const response=await createHandler({env,fetcher})(request());
assert.deepEqual(await response.json(),{ok:true,token:row.token});
assert.equal(payload.fields.dvyt_reminder_at,new Date(now).toISOString());
assert.equal(new URL(payload.fields.dvyt_personal_url).hash,'#dvyt='+row.token);
assert.equal(payload.resubscribe,false);assert.deepEqual(payload.groups,[YOUTUBE]);
const run=(ms,groups=[],status='active',fields=payload.fields)=>enqueue(row,{now:()=>now+ms,env,fetcher:async(url,opts)=>{
 if(opts.method==='POST'){assert.ok(url.endsWith('/1/groups/'+REMINDER));writes++;return new Response(null,{status:200})}
 return Response.json({data:{id:'1',email:row.email,fields,status,groups:[YOUTUBE,...groups].map(id=>({id}))}});
}});
assert.equal(await run(-1),false);assert.equal(await run(0),true);assert.equal(await run(60000,[REMINDER]),false);
assert.equal(await run(0,['123']),false);assert.equal(await run(0,[],'unsubscribed'),false);
assert.equal(await run(0,[],'active',{}),false);assert.equal(await run(300000),false);assert.equal(writes,1);
Object.assign(process.env,env);global.fetch=fetcher;
assert.equal((await checkout(request())).status,200);assert.deepEqual(payload.groups,[YOUTUBE]);
found=false;assert.equal((await checkout(request())).status,200);assert.deepEqual(payload.groups,['456']);
console.log('DVYT token, MailerLite, H-2, retries, exclusions and checkout routing OK');
