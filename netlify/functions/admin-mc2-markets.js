import { getSessionFromRequest } from './lib/admin-es2-verify-cookie.mjs';
import { orderPayments } from './lib/marketing-journeys.mjs';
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
  return { count: 0, meta: 0, mature: 0, buyers: 0, cents: 0, missingAmounts: 0, received: 0, unverified: 0 };
}

export function summarize(registrations, tests, now, cashByToken = new Map()) {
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
    const mature = expires <= now.getTime();
    if (mature) stats.mature++;
    const purchase = Date.parse(row.purchased_at);
    if (cashByToken.has(row.token) || (purchase >= regTime && purchase <= now.getTime())) {
      const cash = cashByToken.get(row.token);
      if (cash == null) {
        stats.unverified++;
        if (mature) stats.missingAmounts++;
      } else {
        stats.received += cash;
        if (mature) stats.cents += cash;
      }
      if (mature && purchase >= regTime && purchase <= now.getTime()) stats.buyers++;
    }
  }
  return { asOf: now.toISOString(), days: Array.from(dates.values()) };
}

async function readAll(table, query, key = 'token') {
  const rows = [];
  let cursor = '';
  for (;;) {
    const params = new URLSearchParams(query);
    params.set('limit', String(pageSize));
    params.set('order',key + '.asc');
    if (cursor) params.set(key,'gt.' + cursor);
    const result = await supabaseGet(table + '?' + params);
    if (!result.ok || !Array.isArray(result.data)) throw new Error('Lecture indisponible');
    rows.push(...result.data);
    if (result.data.length < pageSize) return rows;
    cursor = result.data.at(-1)[key];
  }
}

// A failed provider read leaves a gap in the graph. Never cache a failure as zero.
const cache = new Map();
export async function firstReceipt(orderId) {
  const data = await orderPayments(orderId);
  if (!data.available || /disput/i.test(data.status || '')) return null;
  const paid = data.payments.filter(p => p.gross_minor > 0);
  if (paid.some(p => !Number.isFinite(Date.parse(p.date)))) return null;
  paid.sort((a,b) => Date.parse(a.date) - Date.parse(b.date));
  if (!paid.length) return data.status === 'succeeded' ? null : 0;
  return paid[0].gross_minor - paid[0].refunded_minor;
}

async function cohortReceipts(rows, tests, since) {
  const registered = new Map(rows.filter(r => market(r) && !tests.has(r.token)).map(r => [r.token, Date.parse(r.registration_completed_at)]));
  const query = new URLSearchParams({ select:'id,token,occurred_at,order_id:metadata->>order_id', event_name:'eq.purchase_completed',
    'metadata->>provider':'eq.spiffy', occurred_at:'gte.' + since });
  const events = await readAll('mc2_funnel_events', query, 'id');
  const orders = new Map(), cash = new Map();
  for (const e of events) {
    if (!registered.has(e.token) || Date.parse(e.occurred_at) < registered.get(e.token)) continue;
    const id = String(e.order_id || '');
    if (!/^\d+$/.test(id) || (orders.has(e.token) && orders.get(e.token) !== id)) {
      orders.set(e.token, null);
    } else orders.set(e.token, id);
  }
  const now = Date.now();
  for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
  const entries = [...orders];
  for (let start = 0; start < entries.length; start += 5) {
    await Promise.all(entries.slice(start,start+5).map(async ([token,id]) => {
      if (!id) { cash.set(token,null); return; }
      const value = cache.has(id) ? cache.get(id).value : await firstReceipt(id);
      if (value != null && !cache.has(id)) cache.set(id,{value,until:now+300000});
      cash.set(token,value);
    }));
  }
  return cash;
}

export async function readMarkets(now = new Date()) {
  const query = new URLSearchParams({ select: 'token,pays,telephone,traffic_source,registration_completed_at,session_starts_at,offer_expires_at,purchased_at' });
  query.append('registration_completed_at','gte.' + new Date(now.getTime() - 31 * dayMs).toISOString());
  query.append('registration_completed_at','lte.' + now.toISOString());
  const [rows, tests] = await Promise.all([
    readAll('mc2_registrations',query),
    readAll('mc2_tracking_test_registrations',{ select: 'token' })
  ]);
  const excluded = new Set(tests.map(row => row.token));
  let cash;
  try { cash = await cohortReceipts(rows, excluded, new Date(now.getTime() - 31 * dayMs).toISOString()); }
  catch { return { ...summarize(rows, excluded, now), cashUnavailable: true }; }
  return summarize(rows, excluded, now, cash);
}

export default async function handler(req) {
  const json = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
  if (req.method !== 'GET') return json(405,{error: 'Méthode non autorisée'});
  if (!getSessionFromRequest(req)) return json(401,{error: 'Connexion au cockpit requise'});
  try { return json(200, await readMarkets()); }
  catch { return json(503,{error: 'Données momentanément indisponibles.'}); }
}
