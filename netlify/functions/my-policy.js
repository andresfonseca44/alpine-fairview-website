// ==========================================================================
// CLIENT PORTAL API: /my-policy
// Lets a client look up their own policy details from the Digital Senior
// Benefits CRM, after proving who they are.
//
// POST { dob: "MM/DD/YYYY", ssn4 }
//   -> if date of birth + last 4 of SSN match a client with a policy or a
//      pre-approval, returns ONLY whitelisted fields (never SSN, phone, notes,
//      beneficiaries), plus a familyPass for family member requests
//      (see family-lead.js).
// How lookup works: an index of sha256(secret + DOB + SSN last 4) -> lead ids
// is built from clients whose policies are visible (see CLIENT_STATUS), kept
// in Netlify Blobs and refreshed every 10 minutes. Matches are then re-read
// from the CRM so details are always current.
// Rate limits: 20 tries per hour per device (IP) and 20 tries per day per date
// of birth, so the last 4 of an SSN can't be guessed by trial and error.
//
// Several CRM accounts can be searched (see lib/accounts.js). Each match is
// tagged with its account so the right agent is shown.
//
// Env vars (set in Netlify):
//   DSB_MCP_TOKEN        Andres's CRM API token (leads.read + meta.read scopes)
//   DSB_MCP_TOKEN_TY     Ty Odle's CRM API token (same scopes)
//   DSB_MCP_URL          optional, defaults to https://mcp-api.crm.digitalseniorbenefits.com/
// ==========================================================================

const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');
const { callTool, parseMcpResponse } = require('./lib/crm');
const { activeAccounts, token, publicAgent } = require('./lib/accounts');
const { makePass } = require('./lib/family-pass');

const MAX_TRIES_PER_IP_PER_HOUR = 20;
const MAX_TRIES_PER_DOB_PER_DAY = 20;
const INDEX_MAX_AGE_MS = 10 * 60 * 1000;   // normal refresh
const INDEX_MIN_AGE_MS = 60 * 1000;        // on a miss, rebuild at most once a minute

// Policies at these stages are shown to clients, with friendly labels.
const CLIENT_STATUS = {
  300: 'Application Sent for Signature',
  320: 'Submitted to Carrier',
  340: 'Approved',
  360: 'Issued',
  400: 'Active (In Force)',
  380: 'Declined',
  60: 'Payment Issue – Please Call Us'
};

// Leads still being worked (not sold yet) see their quote as a PRE-APPROVAL.
// Not Interested (420-480), Do Not Call (500) and every Withdrawn status
// (520-640: bogus, no contact, nurture, uninsurable, duplicate, test, deceased)
// stay hidden.
const PREAPPROVAL_STATUS = new Set([
  20,  // New Lead
  40,  // Contact Attempt 2
  50,  // Contacted - Appt Set
  55,  // Missed TV Call In
  80,  // Contacted - Not Quoted
  100, // Contact Attempt 3
  110, // Contacted - Quoted
  120, // Quoted - Send App Link
  140, 160, 180, 200, 220, // Contact Attempts 4-8
  240, 260, 280, // Cool Lead 1-3
  290  // Live Transferred to Closer
]);
const PRE_LABEL = 'Pre-Approved';

// No longer in force: Payment Issue (60) and Declined (380). Shown under "Previous".
const PREVIOUS_STATUS = new Set([60, 380]);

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

// Key for the index. Salted with the account's CRM token so the stored index is
// useless to anyone without it (DOB + 4 digits alone would be easy to brute-force).
function indexKey(acct, dob, ssn4) {
  return sha256(`${token(acct)}|${dob}|${ssn4}`);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function buildIndex(acct) {
  const index = {};
  const statuses = [...Object.keys(CLIENT_STATUS), ...PREAPPROVAL_STATUS];
  // A few statuses at a time, so a refresh doesn't hit the CRM's rate limit.
  const pages = await mapLimit(statuses, 4, async (status) => {
    const rows = [];
    for (let offset = 0; offset < 10000; offset += 1000) {
      const res = await callTool('leads_search', { status, limit: 1000, offset }, token(acct));
      const data = res.data || [];
      rows.push(...data);
      const total = (res.meta && res.meta.total) || 0;
      if (data.length < 1000 || offset + 1000 >= total) break;
    }
    return rows;
  });
  for (const lead of pages.flat()) {
    const dob = normDob(lead.date_of_birth);
    const ssn = String(lead.ssn || '').replace(/\D/g, '');
    if (!dob || ssn.length < 4) continue; // no DOB/SSN on file = can't log in
    const k = indexKey(acct, dob, ssn.slice(-4));
    index[k] = index[k] || [];
    if (!index[k].includes(lead.lead_uid)) index[k].push(lead.lead_uid);
  }
  return { builtAt: Date.now(), index };
}

async function findLeadUids(store, acct, dob, ssn4) {
  const k = indexKey(acct, dob, ssn4);
  const blobKey = `index/v2/${acct.id}`;
  let cached = await store.get(blobKey, { type: 'json' });
  const age = cached ? Date.now() - cached.builtAt : Infinity;
  const hit = cached && cached.index[k];
  // Rebuild if stale, or on a miss when the index is over a minute old
  // (so a client sold a few minutes ago can still log in).
  if (age > INDEX_MAX_AGE_MS || (!hit && age > INDEX_MIN_AGE_MS)) {
    try {
      cached = await buildIndex(acct);
      await store.setJSON(blobKey, cached);
    } catch (e) {
      // CRM refused the refresh: keep using the last good index instead of failing.
      if (!cached) throw e;
      console.error(`my-policy: index refresh for ${acct.id} failed, using index from ${new Date(cached.builtAt).toISOString()}:`, e.message);
    }
  }
  return cached.index[k] || [];
}

const carrierCache = {};
async function carrierNames(acct) {
  if (carrierCache[acct.id]) return carrierCache[acct.id];
  const res = await callTool('carriers_list', {}, token(acct));
  const map = {};
  (res.data || []).forEach((c) => { map[c.id] = c.carrier; });
  return (carrierCache[acct.id] = map);
}

// The CRM stores a state as a number; states_list gives the names.
let stateCache = null;
async function stateName(acct, id) {
  if (id == null || id === '') return null;
  try {
    if (!stateCache) {
      const res = await callTool('states_list', {}, token(acct));
      stateCache = {};
      (res.data || []).forEach((st) => { stateCache[st.id] = st.name; });
    }
    return stateCache[id] || null;
  } catch (_) { return null; } // only used to preselect the cost calculator
}

const productCache = {};
async function productNames(acct) {
  if (productCache[acct.id]) return productCache[acct.id];
  const res = await callTool('products_list', {}, token(acct));
  const map = {};
  // products_list is grouped by carrier: [{ carrier_id, products: [{ id, product }] }]
  (res.data || []).forEach((g) => (g.products || [g]).forEach((p) => {
    if (p && p.id != null) map[p.id] = String(p.product || '').trim();
  }));
  return (productCache[acct.id] = map);
}

// Mode "10" is monthly in the CRM (every client policy today). Otherwise annual / 12.
function monthlyOf(p) {
  const modal = Number(p.modal_premium), annual = Number(p.annual_premium);
  if (String(p.mode) === '10' && modal > 0) return modal;
  if (annual > 0) return Math.round((annual / 12) * 100) / 100;
  return null;
}

// The ONLY data that ever leaves the server.
// Policy ids are sent as "<account>-<id>" so they stay unique across CRMs.
function toClientPolicies(leads, carriers, products = {}, acctId = 'af') {
  const out = [];
  const seen = new Set();
  for (const lead of leads) {
    for (const p of lead.policies || []) {
      const pre = PREAPPROVAL_STATUS.has(Number(p.status));
      const label = pre ? PRE_LABEL : CLIENT_STATUS[p.status];
      if (!label || seen.has(p.id)) continue;
      seen.add(p.id);
      if (pre) {
        // A quote only: no policy number or dates. Without a carrier or a price
        // the quote isn't ready yet, and the page says so.
        const carrier = carriers[p.carrier_id] || null;
        const monthly = monthlyOf(p);
        out.push({
          id: `${acctId}-${p.id}`,
          agentId: acctId,
          preApproval: true,
          quotePending: !carrier || monthly == null,
          policyNumber: null,
          carrier,
          policyType: p.policy_type_name || null,
          productName: products[p.product_id] || null,
          coverageAmount: Number(p.face_amount) || null,
          monthlyPremium: monthly,
          submittedDate: null,
          policyStartDate: null,
          status: label,
          statusCode: 0
        });
        continue;
      }
      out.push({
        id: `${acctId}-${p.id}`,
        agentId: acctId,
        policyNumber: p.policy_number || null,
        carrier: carriers[p.carrier_id] || null,
        policyType: p.policy_type_name || null,
        productName: products[p.product_id] || null,
        coverageAmount: typeof p.face_amount === 'number' ? p.face_amount : (Number(p.face_amount) || null),
        // Mode "10" is monthly in the CRM (every client policy today). Otherwise fall back to annual / 12.
        monthlyPremium: monthlyOf(p),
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

    // Search every CRM account at once. One account being down must not block the others.
    const accounts = activeAccounts();
    if (!accounts.length) throw new Error('No CRM token configured');
    const found = await Promise.all(accounts.map(async (acct) => {
      try {
        const uids = await findLeadUids(store, acct, dob, ssn4);
        const leads = [];
        for (const uid of uids) {
          const res = await callTool('leads_get', { lead_uid: uid }, token(acct));
          const lead = res.data;
          // Re-check against live data in case the record changed since indexing.
          if (lead && normDob(lead.date_of_birth) === dob && String(lead.ssn || '').replace(/\D/g, '').slice(-4) === ssn4) leads.push(lead);
        }
        return { acct, leads };
      } catch (e) {
        console.error(`my-policy: CRM account ${acct.id} failed:`, e.message);
        return { acct, leads: [], failed: true, code: `${acct.id}:${e.status || (/CRM tool/.test(e.message) ? 'tool' : /CRM error/.test(e.message) ? 'rpc' : 'net')}` };
      }
    }));
    const groups = found.filter((g) => g.leads.length);
    const leads = groups.flatMap((g) => g.leads);
    if (!leads.length) {
      if (found.every((g) => g.failed)) {
        const err = new Error('All CRM accounts failed');
        err.code = found.map((g) => g.code).join(',');
        throw err;
      }
      return json(404, { error: "We couldn't find a policy that matches that information. Please check what you entered, or call us at 773-800-0116." });
    }

    let policies = [];
    for (const g of groups) {
      const [carriers, products] = await Promise.all([carrierNames(g.acct), productNames(g.acct)]);
      policies.push(...toClientPolicies(g.leads, carriers, products, g.acct.id));
    }
    // A client with a current policy sees their policies, not leftover quotes.
    // A lapsed or declined policy (PREVIOUS) doesn't hide a new quote.
    if (policies.some((p) => !p.preApproval && !PREVIOUS_STATUS.has(p.statusCode))) policies = policies.filter((p) => !p.preApproval);
    // A finished quote hides blank quote records next to it.
    if (policies.some((p) => p.preApproval && !p.quotePending)) policies = policies.filter((p) => !p.quotePending);
    // Matched, but nothing the client may see (e.g. moved to Withdrawn since indexing).
    if (!policies.length) {
      return json(404, { error: "We couldn't find a policy that matches that information. Please check what you entered, or call us at 773-800-0116." });
    }
    const firstName = (leads[0].first_name || '').split(' ')[0];
    const fullName = (leads[0].full_name || `${leads[0].first_name || ''} ${leads[0].last_name || ''}`).trim();
    // State name only (no address), to open the final expense cost calculator on it.
    const state = policies.some((p) => p.preApproval) ? await stateName(groups[0].acct, leads[0].state) : null;
    return json(200, {
      success: true, firstName, fullName, policies, state,
      agents: groups.map((g) => publicAgent(g.acct)),
      // Lets this client send a family member's request to their (first) agent.
      familyPass: makePass(groups[0].acct, fullName)
    });
  } catch (err) {
    console.error('my-policy error:', err.message, err.code || '');
    // `code` says which CRM account failed and how (e.g. "af:401"); no client data or secrets.
    return json(500, { error: 'Something went wrong on our end. Please call us at 773-800-0116.', code: err.code || 'server' });
  }
};

// Exposed for local tests only.
exports._test = { normDob, toClientPolicies, parseMcpResponse, PREAPPROVAL_STATUS };
