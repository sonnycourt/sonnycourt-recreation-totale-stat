import { getCloserCookieSecret, getCloserCookieValue, verifyCloserToken } from './lib/closer-access-crypto.mjs';
import { getSupabaseConfig } from './lib/supabase-rest.mjs';
import { FILTERS, isUuid, validateCommand, validateDeletion, presentCase, SUCCESSFUL_CONTACT_KINDS } from './lib/onboarding-domain.mjs';
import { COUNTRY_GROUPS } from './lib/onboarding-country-groups.mjs';
import { listCountryGroup } from './lib/onboarding-country-list.mjs';
import { loadOnboardingPayments } from './lib/onboarding-payments.mjs';
import { coachingSlots, validateCoachings } from './lib/onboarding-coachings.mjs';
import { validateOrganization,withOrganization } from './lib/onboarding-organization.mjs';
import { upcomingPaymentAlerts, attachCoachingChecks, coachingPaymentLabel, loadAgenda,validAgendaRange } from './lib/onboarding-agenda.mjs';
import { loadSonnyFeedback } from './lib/sonny-feedback.mjs';

const reply = (status, data) => new Response(JSON.stringify({...data,serverNow:new Date().toISOString()}), { status, headers: {
  'Content-Type': 'application/json', 'Cache-Control': 'no-store, private',
  'X-Content-Type-Options': 'nosniff', 'Vary': 'Cookie',
} });

// Une requête bornée pour les 50 fiches affichées, premier échange de TOUT l'historique,
// pas seulement des 100 dernières lignes. Le filtre d'attribution reste appliqué.
export async function withContactTimings(db, rows, scope) {
  if(!rows.length)return [];
  try {
    const ids=rows.map(r=>r.id);
    if(!ids.every(isUuid))throw new Error('invalid case');
    const entries=await db(`onboarding_cases?id=in.(${ids.join(',')})${scope}&select=id,onboarding_events(occurred_at)&onboarding_events.kind=in.(${SUCCESSFUL_CONTACT_KINDS.join(',')})&onboarding_events.deleted_at=is.null&onboarding_events.order=occurred_at.asc&onboarding_events.limit=1`);
    const byId=new Map(entries.filter(e=>Array.isArray(e.onboarding_events)).map(e=>[e.id,e.onboarding_events]));
    let whatsapp=null;
    try{
      const received=await db(`onboarding_cases?id=in.(${ids.join(',')})${scope}&select=id,received:onboarding_events(occurred_at)&received.kind=eq.whatsapp_received&received.deleted_at=is.null&received.order=occurred_at.asc&received.limit=1`);
      whatsapp=new Map(received.filter(r=>Array.isArray(r.received)).map(r=>[r.id,r.received[0]?.occurred_at||null]));
    }catch{/* Un état indisponible n'empêche jamais de consulter/enregistrer une fiche. */}
    return rows.map(r=>({...r,contact_timing_known:byId.has(r.id),first_successful_contact_at:byId.get(r.id)?.[0]?.occurred_at||null,whatsapp_known:!!whatsapp?.has(r.id),whatsapp_received_at:whatsapp?.get(r.id)||null}));
  } catch {
    // Une panne du compteur ne bloque jamais les fiches ni une sauvegarde réussie.
    return rows.map(r=>({...r,contact_timing_known:false,first_successful_contact_at:null}));
  }
}

// Client privé dédié, délai borné. Jamais de clé ni d'erreur Supabase brute dans l'UI.
async function database(path, body) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) throw new Error('configuration');
  const response = await fetch(`${url}/rest/v1/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error('database');
    error.missingRelation=['42P01','PGRST200','PGRST205'].includes(data?.code);
    if(['onboarding_organization_conflict','onboarding_invalid_organization'].includes(data?.message)){
      error.reason=data.message;throw error;
    }
    // Seuls ces codes métier contrôlés sortent de cette couche.
    error.reason = ['onboarding_version_conflict','onboarding_forbidden','onboarding_coaching_too_early','onboarding_command_conflict','onboarding_invalid_time','onboarding_invalid_coaching'].includes(data?.message) ? data.message : 'unavailable';
    throw error;
  }
  return data;
}

export function createHandler(db = database, payments = loadOnboardingPayments) {
  return async (req) => {
    if (!['GET','POST'].includes(req.method)) return reply(405, { error: 'Méthode non autorisée.' });
    // Le navigateur envoie cet en-tête pour GET aussi : pas de déclenchement via image/iframe tiers.
    if (req.headers.get('x-onboarding-client') !== '1') return reply(403, { error: 'Accès refusé.' });
    const origin = req.headers.get('origin');
    if ((origin && origin !== new URL(req.url).origin) || req.headers.get('sec-fetch-site') === 'cross-site') return reply(403, { error: 'Accès refusé.' });
    const secret = getCloserCookieSecret();
    const token = secret && verifyCloserToken(getCloserCookieValue(req.headers.get('cookie') || ''), secret);
    if (!token || !Number.isSafeInteger(token.cid)) return reply(401, { error: 'Connecte-toi pour accéder au CRM.' });
    try {
      const accounts = await db(`closer_access_codes?id=eq.${token.cid}&active=eq.true&select=id,label,email,password_hash`);
      const account = accounts?.[0];
      if (!account?.email || !account.password_hash) return reply(401, { error: 'Session expirée.' });
      const staff = (await db(`onboarding_staff?closer_id=eq.${token.cid}&active=eq.true&select=role`))?.[0];
      if (!staff) return reply(403, { error: 'Ce compte n’a pas accès à l’espace onboarding.' });
      const actor = { id: token.cid, name: account.label || 'Coach', role: staff.role };
      const scope = staff.role === 'owner' ? '' : `&assigned_closer_id=eq.${actor.id}`;

      if (req.method === 'GET') {
        const url = new URL(req.url);
        if(url.searchParams.get('view')==='payments')return reply(200,{...await payments(db,scope),actor});
        if(url.searchParams.get('view')==='agenda'){
          const from=url.searchParams.get('from'),to=url.searchParams.get('to');
          if(!validAgendaRange(from,to))return reply(400,{error:'Période invalide (42 jours maximum).'});
          return reply(200,{...await loadAgenda(db,scope,{from,to}),actor});
        }
        const id = url.searchParams.get('id');
        if (id) {
          if (!isUuid(id)) return reply(400, { error: 'Dossier invalide.' });
          const row = (await db(`onboarding_cases?id=eq.${id}${scope}&select=*`))?.[0];
          if (!row) return reply(404, { error: 'Dossier introuvable.' });
          const events = await db(`onboarding_events?case_id=eq.${id}&deleted_at=is.null&select=id,actor_id,kind,note,occurred_at&order=occurred_at.desc,id.desc&limit=100`);
          const [timed]=await withContactTimings(db,[row],scope);
          let coachings=null;
          try { coachings=await db(`onboarding_coaching_sessions?case_id=eq.${id}&select=number,status,scheduled_at,duration_minutes,notes&order=number.asc`); }
          catch { /* Migration non installée / panne : l'accueil existant reste accessible. */ }
          const organized=await withOrganization(db,[timed],scope);
          const sonnyFeedback = await loadSonnyFeedback(db,row.email);
          await attachCoachingChecks(db,[row]);
          const labels=Object.fromEntries(coachingSlots(row,coachings||[]).map(slot=>[slot.number,coachingPaymentLabel(row.plan,slot,row.checks)]));
          return reply(200, { case: {...presentCase(organized.rows[0]),coaching_payment_labels:labels}, organizationReady:organized.ready, events:events.map(e=>({...e,can_delete:actor.role==='owner'||e.actor_id===actor.id})), actor, coachings, sonnyFeedback });
        }
        const filter = url.searchParams.get('filter') || 'all';
        const group = url.searchParams.get('country_group') || 'all';
        const search = url.searchParams.get('search') || '';
        const offset = Number(url.searchParams.get('offset') || 0);
        if (!FILTERS.includes(filter) || !COUNTRY_GROUPS.includes(group) || search.length > 120 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) return reply(400, { error: 'Filtre invalide.' });
        // Un échec de synchronisation ne masque pas les dossiers déjà importés.
        let syncWarning = false;
        try { await db('rpc/onboarding_sync_cases', {}); } catch { syncWarning = true; }
        // Même règle de classement pour tous les pays, avant pagination.
        // Aucun changement de schéma ni suppression des dossiers terminés.
        const result = await listCountryGroup(db,scope,{group,filter,search,offset});
        const timed=await withContactTimings(db,result.cases,scope);
        const paymentAlerts=actor.role==='owner'?await upcomingPaymentAlerts(db).catch(()=>null):[];
        return reply(200, { ...result, cases: timed.map(presentCase), actor, paymentAlerts, syncWarning, refreshedAt: new Date().toISOString() });
      }

      if (!req.headers.get('content-type')?.startsWith('application/json')) return reply(415, { error: 'Format invalide.' });
      const text = await req.text();
      if (text.length > 64000) return reply(413, { error: 'Notes trop longues.' });
      let body; try { body = JSON.parse(text); } catch { return reply(400, { error: 'Requête invalide.' }); }
      if(body?.action==='organization'){
        if(!validateOrganization(body))return reply(400,{error:'Vérifie le fuseau horaire, le motif et les liens HTTPS.'});
        const organization=await db('rpc/onboarding_save_organization',{
          p_actor:actor.id,p_case:body.case_id,p_version:body.version,p_command:body.command_id,p_patch:body.patch,
        });
        return reply(200,{organization});
      }
      if (body?.action === 'delete_event') {
        if (!validateDeletion(body)) return reply(400, { error:'Entrée invalide.' });
        const row = await db('rpc/onboarding_delete_event', {p_actor:actor.id,p_case:body.case_id,p_version:body.version,p_event:body.event_id});
        const [timed]=await withContactTimings(db,[row],scope);
        return reply(200, {case:presentCase(timed)});
      }
      if (!validateCommand(body)) return reply(400, { error: 'Vérifie les champs du formulaire.' });
      const withCoachings=Object.hasOwn(body,'coachings');
      if(withCoachings&&!validateCoachings(body.coachings,body.patch))return reply(400,{error:'Vérifie les coachings : date réelle, durée pour une séance réalisée, notes de 6 000 caractères maximum.'});
      const saved = await db(withCoachings?'rpc/onboarding_save_with_coachings':'rpc/onboarding_save_case_v2', {
        p_actor: actor.id, p_case: body.case_id, p_version: body.version, p_command: body.command_id,
        p_patch: body.patch, p_kind: body.kind, p_note: body.note, p_occurred_at:body.occurred_at || new Date().toISOString(),
        ...(withCoachings?{p_sessions:body.coachings}:{}),
      });
      const [timed]=await withContactTimings(db,[withCoachings?saved.case:saved],scope);
      return reply(200, { case: presentCase(timed), ...(withCoachings?{coachings:saved.coachings}:{}) });
    } catch (error) {
      if(error.reason==='onboarding_organization_conflict')return reply(409,{error:'L’organisation de ce dossier a changé dans un autre onglet. Tes saisies restent affichées ; recharge avant de réessayer.'});
      if(error.reason==='onboarding_invalid_organization')return reply(400,{error:'Fuseau ou lien de visioconférence invalide. Rien n’a été modifié.'});
      if (error.reason === 'onboarding_version_conflict') return reply(409, { error: 'Ce dossier a été modifié dans un autre onglet. Ton brouillon est conservé : copie-le avant de recharger le dossier.' });
      if (error.reason === 'onboarding_forbidden') return reply(403, { error: 'Accès refusé.' });
      if (error.reason === 'onboarding_coaching_too_early') return reply(400, { error: 'Le premier coaching doit être planifié à partir de J+33.' });
      if (error.reason === 'onboarding_invalid_time') return reply(400, { error: 'Choisis la date et l’heure réelles du contact, pas une date future.' });
      if (error.reason === 'onboarding_invalid_coaching') return reply(400, { error: 'Vérifie la date, la durée et le statut des coachings. Ton brouillon est conservé.' });
      if (error.reason === 'onboarding_command_conflict') return reply(409, { error: 'Commande déjà utilisée. Recharge le dossier.' });
      return reply(503, { error: 'CRM momentanément indisponible ou tables non installées. Rien n’a été envoyé au client. Réessaie dans un instant.' });
    }
  };
}
export default createHandler();
