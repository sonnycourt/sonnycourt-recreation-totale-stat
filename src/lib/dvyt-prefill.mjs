// One tab, one most recent opt-in. A shared link alone never reveals the email.
const key='dvyt_checkout_v1';
export function rememberEmail(win,token,email){
  try{
    win.sessionStorage.setItem(key,JSON.stringify({token,email:email.trim(),saved:Date.now()}));
  }catch{/* Storage can be unavailable in a private browser. */}
}
export function prefillEmail(win,doc,token){
  try{
    const saved=JSON.parse(win.sessionStorage.getItem(key)||'null');
    if(!token || saved?.token!==token || typeof saved.email!=='string' ||
       !Number.isFinite(saved.saved) || Date.now()-saved.saved>=86400000)return;
    const input=doc.querySelector('[data-dvp-identity] input[name="email"]');
    if(input && !input.value)input.value=saved.email;
  }catch{/* Manual entry remains available. */}
}
