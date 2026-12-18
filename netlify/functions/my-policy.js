// ==========================================================================
// CLIENT PORTAL API: /my-policy
// Lets a client look up their own policy details from the Digital Senior
// Benefits CRM, after proving who they are.
//
// POST { dob: "MM/DD/YYYY", ssn4 }
//   -> if date of birth + last 4 of SSN match a client with a policy, returns
//      ONLY whitelisted policy fields (never SSN, phone, notes, beneficiaries).
// How lookup works: an index of sha256(secret + DOB + SSN last 4) -> lead ids
// is built from clients whose policies are visible (see CLIENT_STATUS), kept
// in Netlify Blobs and refreshed every 10 minutes. Matches are then re-read
// from the CRM so details are always current.
// Rate limits: 20 tries per hour per device (IP) and 20 tries per day per date
// of birth, so the last 4 of an SSN can't be guessed by trial and error.
//
// Env vars (set in Netlify):
//   DSB_MCP_TOKEN        CRM API token with leads.read + meta.read scopes
//   DSB_MCP_URL          optional, defaults to https://mcp-api.crm.digitalseniorbenefits.com/
// ==========================================================================

const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');
const { callTool, parseMcpResponse } = require('./lib/crm');
const { signSession } = require('./lib/policy-session');

const MAX_TRIES_PER_IP_PER_HOUR = 20;
const MAX_TRIES_PER_DOB_PER_DAY = 20;
const INDEX_MAX_AGE_MS = 10 * 60 * 1000;   // normal refresh
const INDEX_MIN_AGE_MS = 60 * 1000;        // on a miss, rebuild at most once a minute

// Only policies at these stages are shown to clients, with friendly labels.
// Everything else (new lead, contact attempts, withdrawn, ...) stays hidden.
const CLIENT_STATUS = {
  300: 'Application Sent for Signature',
  320: 'Submitted to Carrier',
  340: 'Approved',
  360: 'Issued',
  400: 'Active (In Force)',
  380: 'Declined',
  60: 'Payment Issue – Please Call Us'
};

const headers = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store'
};

const json = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

// ---------- helpers --------------------------------------------------------

function normDob(s) {
  const m = String(s || '').trim().match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (!m) return null;
  return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function clientIp(event) {
  const h = event.headers || {};
  return h['x-nf-client-connection-ip'] || (h['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

// CRM client lives in lib/crm.js

// Key for the index. Salted with the CRM token so the stored index is useless
// to anyone without it (DOB + 4 digits alone would be easy to brute-force).
function indexKey(dob, ssn4) {
  return sha256(`${process.env.DSB_MCP_TOKEN || ''}|${dob}|${ssn4}`);
}

async function buildIndex() {
  const index = {};
  const statuses = Object.keys(CLIENT_STATUS);
  const pages = await Promise.all(statuses.map(async (status) => {
    const rows = [];
    for (let offset = 0; offset < 10000; offset += 1000) {
      const res = await callTool('leads_search', { status, limit: 1000, offset });
      const data = res.data || [];
      rows.push(...data);
      const total = (res.meta && res.meta.total) || 0;
      if (data.length < 1000 || offset + 1000 >= total) break;
    }
    return rows;
  }));
  for (const lead of pages.flat()) {
    const dob = normDob(lead.date_of_birth);
    const ssn = String(lead.ssn || '').replace(/\D/g, '');
    if (!dob || ssn.length < 4) continue; // no DOB/SSN on file = can't log in
    const k = indexKey(dob, ssn.slice(-4));
    index[k] = index[k] || [];
    if (!index[k].includes(lead.lead_uid)) index[k].push(lead.lead_uid);
  }
  return { builtAt: Date.now(), index };
}

async function findLeadUids(store, dob, ssn4) {
  const k = indexKey(dob, ssn4);
  let cached = await store.get('index/v1', { type: 'json' });
  const age = cached ? Date.now() - cached.builtAt : Infinity;
  const hit = cached && cached.index[k];
  // Rebuild if stale, or on a miss when the index is over a minute old
  // (so a client sold a few minutes ago can still log in).
  if (age > INDEX_MAX_AGE_MS || (!hit && age > INDEX_MIN_AGE_MS)) {
    cached = await buildIndex();
    await store.setJSON('index/v1', cached);
  }
  return cached.index[k] || [];
}

let carrierCache = null;
async function carrierNames() {
  if (carrierCache) return carrierCache;
  const res = await callTool('carriers_list', {});
  carrierCache = {};
  (res.data || []).forEach((c) => { carrierCache[c.id] = c.carrier; });
  return carrierCache;
}

let productCache = null;
async function productNames() {
  if (productCache) return productCache;
  const res = await callTool('products_list', {});
  productCache = {};
  // products_list is grouped by carrier: [{ carrier_id, products: [{ id, product }] }]
  (res.data || []).forEach((g) => (g.products || [g]).forEach((p) => {
    if (p && p.id != null) productCache[p.id] = String(p.product || '').trim();
  }));
  return productCache;
}

// The ONLY data that ever leaves the server.
function toClientPolicies(leads, carriers, products = {}) {
  const out = [];
  const seen = new Set();
  for (const lead of leads) {
    for (const p of lead.policies || []) {
      const label = CLIENT_STATUS[p.status];
      if (!label || seen.has(p.id)) continue;
      seen.add(p.id);
      out.push({
        id: p.id,
        policyNumber: p.policy_number || null,
        carrier: carriers[p.carrier_id] || null,
        policyType: p.policy_type_name || null,
        productName: products[p.product_id] || null,
        coverageAmount: typeof p.face_amount === 'number' ? p.face_amount : (Number(p.face_amount) || null),
        // Mode "10" is monthly in the CRM (every client policy today). Otherwise fall back to annual / 12.
        monthlyPremium: String(p.mode) === '10' && typeof p.modal_premium === 'number' ? p.modal_premium
          : (typeof p.annual_premium === 'number' ? Math.round((p.annual_premium / 12) * 100) / 100 : null),
        submittedDate: p.sale_made_date ? p.sale_made_date.slice(0, 10) : null, // YYYY-MM-DD
        policyStartDate: p.premium_draft_date || null,                          // MM/DD/YYYY (CRM premium draft date)
        status: label,
        statusCode: p.status
      });
    }
  }
  return out;
}

// Simple counter in Netlify Blobs; returns the new count.
async function bump(store, key, ttlMs) {
  const now = Date.now();
  const cur = await store.get(key, { type: 'json' });
  const next = cur && cur.expires > now ? { count: cur.count + 1, expires: cur.expires } : { count: 1, expires: now + ttlMs };
  await store.setJSON(key, next);
  return next.count;
}

// ---------- handler ---------------------------------------------------------

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  connectLambda(event);
  const store = getStore('my-policy');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (_) { return json(400, { error: 'Bad request' }); }

  try {
    const dob = normDob(body.dob);
    const ssn4 = String(body.ssn4 || '').replace(/\D/g, '');
    if (!dob || ssn4.length !== 4) {
      return json(400, { error: 'Please enter your date of birth and the last 4 digits of your Social Security number.' });
    }

    const ip = clientIp(event);
    if (await bump(store, `rate/ip/${sha256(ip)}`, 60 * 60 * 1000) > MAX_TRIES_PER_IP_PER_HOUR ||
        await bump(store, `rate/dob/${sha256(dob)}`, 24 * 60 * 60 * 1000) > MAX_TRIES_PER_DOB_PER_DAY) {
      return json(429, { error: 'Too many attempts. Please try again later or call us at 773-800-0116.' });
    }

    const uids = await findLeadUids(store, dob, ssn4);
    const leads = [];
    for (const uid of uids) {
      const res = await callTool('leads_get', { lead_uid: uid });
      const lead = res.data;
      // Re-check against live data in case the record changed since indexing.
      if (lead && normDob(lead.date_of_birth) === dob && String(lead.ssn || '').replace(/\D/g, '').slice(-4) === ssn4) leads.push(lead);
    }
    if (!leads.length) {
      return json(404, { error: "We couldn't find a policy that matches that information. Please check what you entered, or call us at 773-800-0116." });
    }

    const [carriers, products] = await Promise.all([carrierNames(), productNames()]);
    const firstName = (leads[0].first_name || '').split(' ')[0];
    const fullName = (leads[0].full_name || `${leads[0].first_name || ''} ${leads[0].last_name || ''}`).trim();
    return json(200, { success: true, firstName, fullName, policies: toClientPolicies(leads, carriers, products), session: signSession(leads.map((l) => l.lead_uid)) });
  } catch (err) {
    console.error('my-policy error:', err.message);
    return json(500, { error: 'Something went wrong on our end. Please call us at 773-800-0116.' });
  }
};

// Exposed for local tests only.
exports._test = { normDob, toClientPolicies, parseMcpResponse };
