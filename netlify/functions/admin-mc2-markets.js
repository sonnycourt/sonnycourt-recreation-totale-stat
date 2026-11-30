import { getSessionFromRequest } from './lib/admin-es2-verify-cookie.mjs';
import { supabaseGet } from './lib/supabase-rest.mjs';

const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayMs = 86_400_000;
const pageSize = 500;
const names = new Map([['france','FR'], ['fr','FR'], ['belgique','BE'], ['be','BE'], ['suisse','CH'], ['ch','CH'], ['luxembourg','LU'], ['lu','LU']]);
const prefixes = [['352','LU'], ['33','FR'], ['32','BE'], ['41','CH']];

function market(row) {
  const country = (row.pays || '').trim().toLowerCase();
  if (country && country !== 'autre') return names.get(country);
  const phone = (row.telephone || '').replace(/[\s().-]/g,'').replace(/^00/,'+');
  if (!/^\+?\d{9,15}$/.test(phone)) return;
  return prefixes.find(([code]) => phone.replace(/^\+/,'').startsWith(code))?.[1];
}

function bucket() {
  return { count: 0, meta: 0, mature: 0, buyers: 0, cents: 0, missingAmounts: 0 };
}

export function summarize(registrations, tests, now) {
  const today = dateFormat.format(now);
  const dates = new Map();
  for (let offset = 29; offset >= 0; offset--) {
    const day = new Date(Date.parse(today + 'T12:00:00Z') - offset * dayMs).toISOString().slice(0,10);
    dates.set(day, { day, all: 0, markets: Object.fromEntries(['FR','BE','CH','LU'].map(code => [code, bucket()])) });
  }
  for (const row of registrations) {
    if (!row.registration_completed_at || tests.has(row.token)) continue;
    const regTime = Date.parse(row.registration_completed_at);
    if (!Number.isFinite(regTime) || regTime > now.getTime()) continue;
    const group = dates.get(dateFormat.format(regTime));
    if (!group) continue;
    group.all++;
    const stats = group.markets[market(row)];
    if (!stats) continue;
    stats.count++;
    if (row.traffic_source === 'meta_ad') stats.meta++;
    const expires = row.offer_expires_at ? Date.parse(row.offer_expires_at) : Date.parse(row.session_starts_at) + 3 * dayMs;
    if (!(expires <= now.getTime())) continue;
    stats.mature++;
    const purchase = Date.parse(row.purchased_at);
    if (purchase >= regTime && purchase <= now.getTime()) {
      stats.buyers++;
      if (row.initial_payment_cents == null) stats.missingAmounts++;
      else stats.cents += Number(row.initial_payment_cents);
    }
  }
  return { asOf: now.toISOString(), days: Array.from(dates.values()) };
}

async function readAll(table, query) {
  const rows = [];
  let cursor = '';
  for (;;) {
    const params = new URLSearchParams(query);
    params.set('limit', String(pageSize));
    params.set('order','token.asc');
    if (cursor) params.set('token','gt.' + cursor);
    const result = await supabaseGet(table + '?' + params);
    if (!result.ok || !Array.isArray(result.data)) throw new Error('Lecture indisponible');
    rows.push(...result.data);
    if (result.data.length < pageSize) return rows;
    cursor = result.data.at(-1).token;
  }
}

export async function readMarkets(now = new Date()) {
  const query = new URLSearchParams({ select: 'token,pays,telephone,traffic_source,registration_completed_at,session_starts_at,offer_expires_at,purchased_at,initial_payment_cents' });
  query.append('registration_completed_at','gte.' + new Date(now.getTime() - 31 * dayMs).toISOString());
  query.append('registration_completed_at','lte.' + now.toISOString());
  const [rows, tests] = await Promise.all([
    readAll('mc2_registrations',query),
    readAll('mc2_tracking_test_registrations',{ select: 'token' })
  ]);
  return summarize(rows, new Set(tests.map(row => row.token)), now);
}

export default async function handler(req) {
  const json = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
  if (req.method !== 'GET') return json(405,{error: 'Méthode non autorisée'});
  if (!getSessionFromRequest(req)) return json(401,{error: 'Connexion au cockpit requise'});
  try { return json(200, await readMarkets()); }
  catch { return json(503,{error: 'Données momentanément indisponibles.'}); }
}
