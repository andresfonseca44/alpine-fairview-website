// ==========================================================================
// CLIENT PORTAL API: /my-policy
// Lets a client look up their own policy details from the Digital Senior
// Benefits CRM, after proving who they are.
//
// POST { firstName, lastName, dob: "MM/DD/YYYY", ssn4 }
//   -> if name + DOB + last 4 of SSN match a lead, returns ONLY whitelisted
//      policy fields (never SSN, phone, notes, beneficiaries, etc.).
// Rate limits: 5 tries per hour per device (IP), and 5 tries per day per
// name + DOB, so the last 4 of an SSN can't be guessed by trial and error.
//
// Env vars (set in Netlify):
//   DSB_MCP_TOKEN        CRM API token with leads.read + meta.read scopes
//   DSB_MCP_URL          optional, defaults to https://mcp-api.crm.digitalseniorbenefits.com/
// ==========================================================================

const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');

const MCP_URL = (process.env.DSB_MCP_URL || 'https://mcp-api.crm.digitalseniorbenefits.com/').trim();
const MAX_TRIES_PER_IP_PER_HOUR = 5;
const MAX_TRIES_PER_NAME_PER_DAY = 5;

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

const norm = (s) => String(s || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z\s'-]/g, '').replace(/['-]/g, ' ')
  .replace(/\s+/g, ' ').trim();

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

// Does this CRM lead match what the client typed?
// CRM names can carry middle names (e.g. last_name "Jean McBride"), so we
// accept the typed last name as the final word(s) of the CRM last/full name.
function leadMatches(lead, first, last, dob, ssn4) {
  if (normDob(lead.date_of_birth) !== dob) return false;
  const leadSsn = String(lead.ssn || '').replace(/\D/g, '');
  if (leadSsn.length < 4 || leadSsn.slice(-4) !== ssn4) return false; // no SSN on file = no access
  const leadFirst = norm(lead.first_name);
  const leadLast = norm(lead.last_name);
  const leadFull = norm(lead.full_name);
  const firstOk = leadFirst === first || leadFirst.split(' ')[0] === first || leadFull.split(' ')[0] === first;
  const endsWith = (whole, part) => whole === part || whole.endsWith(' ' + part);
  const lastOk = endsWith(leadLast, last) || endsWith(leadFull, last);
  return firstOk && lastOk;
}

// ---------- CRM (MCP over HTTP, JSON-RPC) -----------------------------------

async function parseMcpResponse(res) {
  const type = res.headers.get('content-type') || '';
  const text = await res.text();
  if (type.includes('text/event-stream')) {
    // Take the last "data:" JSON message from the SSE stream.
    const datas = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    for (let i = datas.length - 1; i >= 0; i--) {
      try { return JSON.parse(datas[i]); } catch (_) { /* keep looking */ }
    }
    throw new Error('Unreadable CRM response');
  }
  return JSON.parse(text);
}

let mcpSessionId = null; // reused while the function container is warm

async function mcpPost(payload) {
  const token = (process.env.DSB_MCP_TOKEN || '').trim();
  if (!token) throw new Error('DSB_MCP_TOKEN is not set');
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    'Authorization': `Bearer ${token}`
  };
  if (mcpSessionId) h['Mcp-Session-Id'] = mcpSessionId;
  const res = await fetch(MCP_URL, { method: 'POST', headers: h, body: JSON.stringify(payload) });
  const sid = res.headers.get('mcp-session-id');
  if (sid) mcpSessionId = sid;
  if (res.status === 202) return null; // notification accepted
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`CRM HTTP ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return parseMcpResponse(res);
}

let initialized = false;
async function mcpInit() {
  if (initialized) return;
  await mcpPost({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'alpine-fairview-my-policy', version: '1.0.0' } }
  });
  await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' });
  initialized = true;
}

async function callTool(name, args, retried = false) {
  await mcpInit();
  let msg;
  try {
    msg = await mcpPost({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } });
  } catch (err) {
    // Expired MCP session: start a fresh one once.
    if (!retried && (err.status === 404 || err.status === 400) && mcpSessionId) {
      mcpSessionId = null; initialized = false;
      return callTool(name, args, true);
    }
    throw err;
  }
  if (msg.error) throw new Error(`CRM error: ${msg.error.message || JSON.stringify(msg.error)}`);
  const result = msg.result || {};
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const data = JSON.parse(text);
  if (result.isError || data.success === false) throw new Error(`CRM tool ${name} failed: ${text.slice(0, 200)}`);
  return data;
}

async function findMatchingLeads(first, last, dob, ssn4) {
  // Search by last word of the last name, then match name + DOB exactly here.
  const lastWord = last.split(' ').pop();
  const matches = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const res = await callTool('leads_search', { search: lastWord, limit: 100, offset });
    const rows = res.data || [];
    rows.filter((l) => leadMatches(l, first, last, dob, ssn4)).forEach((l) => matches.push(l));
    const total = (res.meta && res.meta.total) || 0;
    if (rows.length < 100 || offset + 100 >= total) break;
  }
  return matches;
}

let carrierCache = null;
async function carrierNames() {
  if (carrierCache) return carrierCache;
  const res = await callTool('carriers_list', {});
  carrierCache = {};
  (res.data || []).forEach((c) => { carrierCache[c.id] = c.carrier; });
  return carrierCache;
}

// The ONLY data that ever leaves the server.
function toClientPolicies(leads, carriers) {
  const out = [];
  const seen = new Set();
  for (const lead of leads) {
    for (const p of lead.policies || []) {
      const label = CLIENT_STATUS[p.status];
      if (!label || seen.has(p.id)) continue;
      seen.add(p.id);
      out.push({
        policyNumber: p.policy_number || null,
        carrier: carriers[p.carrier_id] || null,
        policyType: p.policy_type_name || null,
        annualPremium: typeof p.annual_premium === 'number' ? p.annual_premium : null,
        submittedDate: p.sale_made_date ? p.sale_made_date.slice(0, 10) : null, // YYYY-MM-DD
        policyDate: p.policy_date || null,                                      // MM/DD/YYYY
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
    const first = norm(body.firstName);
    const last = norm(body.lastName);
    const dob = normDob(body.dob);
    const ssn4 = String(body.ssn4 || '').replace(/\D/g, '');
    if (!first || !last || !dob || ssn4.length !== 4) {
      return json(400, { error: 'Please enter your first name, last name, date of birth and the last 4 digits of your Social Security number.' });
    }

    const ip = clientIp(event);
    if (await bump(store, `rate/ip/${sha256(ip)}`, 60 * 60 * 1000) > MAX_TRIES_PER_IP_PER_HOUR ||
        await bump(store, `rate/name/${sha256(`${first}|${last}|${dob}`)}`, 24 * 60 * 60 * 1000) > MAX_TRIES_PER_NAME_PER_DAY) {
      return json(429, { error: 'Too many attempts. Please try again later or call us at 773-800-0116.' });
    }

    const leads = await findMatchingLeads(first, last, dob, ssn4);
    if (!leads.length) {
      return json(404, { error: "We couldn't find a policy that matches that information. Please check what you entered, or call us at 773-800-0116." });
    }

    const carriers = await carrierNames();
    const firstName = (leads[0].first_name || '').split(' ')[0];
    return json(200, { success: true, firstName, policies: toClientPolicies(leads, carriers) });
  } catch (err) {
    console.error('my-policy error:', err.message);
    return json(500, { error: 'Something went wrong on our end. Please call us at 773-800-0116.' });
  }
};

// Exposed for local tests only.
exports._test = { leadMatches, norm, normDob, toClientPolicies, parseMcpResponse };
