// ==========================================================================
// CLIENT PORTAL: change requests from /my-policy
// POST { session, type, ...fields }
//   type: "beneficiary" | "address" | "payment" | "coverage"
// The session comes from a successful /my-policy lookup (30-minute token).
// Each request is saved on the site first (listed on /client-requests, kept
// 90 days), then added as a note on the client's record in the CRM account the
// policy lives in, and emailed to that account's people (lib/accounts.js).
// The client sees success as long as at least one of those worked. Bank account and routing numbers are NEVER put in the note or
// email: they are encrypted and stored, and the agent views them once on
// /payment-requests (password protected), after which they are deleted.
// ==========================================================================

const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');
const { callTool } = require('./lib/crm');
const { verifySession } = require('./lib/policy-session');
const { sendAgentEmail } = require('./lib/notify');
const { accountById, token } = require('./lib/accounts');
const { seal, vaultEnabled } = require('./lib/vault');

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
const MAX_REQUESTS_PER_HOUR = 10;

const clean = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const digits = (v) => String(v || '').replace(/\D/g, '');
// MM/DD/YYYY, a real date, not in the future. Returns the normalized string or null.
function parseDob(v) {
  const m = String(v || '').trim().match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (!m) return null;
  const [mo, d, y] = [+m[1], +m[2], +m[3]];
  const dt = new Date(y, mo - 1, d);
  if (dt.getMonth() !== mo - 1 || dt.getDate() !== d || y < 1900 || dt > new Date()) return null;
  return `${String(mo).padStart(2, '0')}/${String(d).padStart(2, '0')}/${y}`;
}
const mask = (v) => (v ? `••••${String(v).slice(-4)}` : '');

function validRouting(r) {
  if (!/^\d{9}$/.test(r)) return false;
  const d = r.split('').map(Number);
  return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0;
}

function clientIp(event) {
  const h = event.headers || {};
  return h['x-nf-client-connection-ip'] || (h['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

const TYPE_TITLES = {
  beneficiary: 'Beneficiary change',
  address: 'Address change',
  payment: 'Payment info change',
  coverage: 'Additional coverage request'
};

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  connectLambda(event);
  const store = getStore('my-policy');

  let b;
  try { b = JSON.parse(event.body || '{}'); } catch (_) { return json(400, { error: 'Bad request' }); }

  let refs;
  try { refs = verifySession(b.session); } catch (_) { refs = null; }
  if (!refs) return json(401, { error: 'Your session has expired. Please look up your policy again, then resend your request.' });

  const type = String(b.type || '');
  if (!TYPE_TITLES[type]) return json(400, { error: 'Bad request' });

  // Rate limit per client (session) and per device.
  const now = Date.now();
  for (const key of [`req-rate/lead/${refs[0].u}`, `req-rate/ip/${crypto.createHash('sha256').update(clientIp(event)).digest('hex')}`]) {
    const cur = await store.get(key, { type: 'json' });
    const next = cur && cur.expires > now ? { count: cur.count + 1, expires: cur.expires } : { count: 1, expires: now + 3600000 };
    await store.setJSON(key, next);
    if (next.count > MAX_REQUESTS_PER_HOUR) return json(429, { error: 'Too many requests. Please call us at 773-800-0116.' });
  }

  try {
    // Load the client's record(s) so we know who they are and which policy they mean.
    // Each entry: { acct, lead }. A client can have records in more than one CRM account.
    const leads = [];
    for (const ref of refs) {
      const acct = accountById(ref.a);
      if (!acct || !token(acct)) continue;
      const res = await callTool('leads_get', { lead_uid: ref.u }, token(acct));
      if (res.data) leads.push({ acct, lead: res.data });
    }
    if (!leads.length) return json(401, { error: 'Please look up your policy again.' });

    // Policy ids from the page look like "<account>-<id>", e.g. "af-77".
    let { acct, lead } = leads[0];
    let policy = null;
    if (b.policyId != null && b.policyId !== '') {
      const m = String(b.policyId).match(/^([a-z]+)-(\d+)$/);
      for (const l of m ? leads : []) {
        if (l.acct.id !== m[1]) continue;
        const p = (l.lead.policies || []).find((x) => String(x.id) === m[2]);
        if (p) { policy = p; acct = l.acct; lead = l.lead; break; }
      }
      if (!policy) return json(400, { error: 'Please choose one of your policies.' });
    }

    const carriersRes = await callTool('carriers_list', {}, token(acct));
    const carriers = {};
    (carriersRes.data || []).forEach((c) => { carriers[c.id] = c.carrier; });
    const policyLabel = policy
      ? `${carriers[policy.carrier_id] || 'Carrier'} policy ${policy.policy_number || '(number pending)'}`
      : 'All policies';

    const contactPhone = clean(b.phone, 30);
    const bestTime = clean(b.bestTime, 60);
    const lines = [];
    let storedPaymentId = null;

    if (type === 'beneficiary') {
      // Required: first & last name, relationship, date of birth, share %, best phone.
      const role = b.role === 'contingent' ? 'Contingent' : 'Primary';
      const first = clean(b.firstName, 60), last = clean(b.lastName, 60);
      const rel = clean(b.relationship, 50);
      const dob = parseDob(b.dob);
      const share = Number(digits(b.share).slice(0, 3));
      if (!first || !last) return json(400, { error: "Please enter the beneficiary's first and last name." });
      if (!rel) return json(400, { error: 'Please enter their relationship to you.' });
      if (!dob) return json(400, { error: "Please enter the beneficiary's date of birth as MM/DD/YYYY." });
      if (!(share >= 1 && share <= 100)) return json(400, { error: 'Please enter a share between 1 and 100%.' });
      if (digits(contactPhone).length < 10) return json(400, { error: 'Please enter the best phone number to reach you (10 digits).' });
      lines.push(`${role} beneficiary: ${first} ${last}`, `Relationship: ${rel}`, `Beneficiary date of birth: ${dob}`, `Share: ${share}%`);
      if (clean(b.action, 20) === 'add') lines.push('Action: ADD this beneficiary'); else lines.push('Action: REPLACE current beneficiary');
    } else if (type === 'address') {
      const street = clean(b.street, 120), city = clean(b.city, 60), state = clean(b.state, 30), zip = digits(b.zip).slice(0, 9);
      if (!street || !city || !state || zip.length < 5) return json(400, { error: 'Please enter your full new address.' });
      lines.push(`New address: ${street}, ${city}, ${state} ${zip}`);
      if (clean(b.email, 120)) lines.push(`New email: ${clean(b.email, 120)}`);
    } else if (type === 'payment') {
      if (!vaultEnabled()) {
        return json(503, { error: 'Online bank updates are not available right now. Please call us at 773-800-0116 and we will update it by phone.' });
      }
      const routing = digits(b.routing), account = digits(b.account);
      const holder = clean(b.holder, 100), bank = clean(b.bank, 100);
      const acctType = b.accountType === 'savings' ? 'Savings' : 'Checking';
      if (!holder) return json(400, { error: "Please enter the account holder's name." });
      if (!validRouting(routing)) return json(400, { error: "That routing number doesn't look right. It's the 9-digit number at the bottom left of a check." });
      if (account.length < 4 || account.length > 17) return json(400, { error: 'Please check the account number (4 to 17 digits).' });
      if (digits(b.accountConfirm) !== account) return json(400, { error: "The account numbers don't match. Please re-enter them." });
      const draftDay = digits(b.draftDay).slice(0, 2);

      storedPaymentId = crypto.randomBytes(12).toString('hex');
      const meta = {
        id: storedPaymentId, createdAt: new Date().toISOString(),
        client: lead.full_name || `${lead.first_name || ''} ${lead.last_name || ''}`.trim(),
        leadUid: lead.lead_uid, policy: policyLabel, agent: acct.agent.name,
        bank, accountType: acctType, routingMasked: mask(routing), accountMasked: mask(account), draftDay
      };
      await store.setJSON(`payments/${storedPaymentId}`, { meta, sealed: seal({ holder, bank, accountType: acctType, routing, account, draftDay }) });

      lines.push(`Bank: ${bank || '(not given)'} — ${acctType}`, `Account holder: ${holder}`,
        `Routing: ${mask(routing)}   Account: ${mask(account)}`,
        'Full numbers: view once at https://alpinefairview.com/payment-requests (deleted after viewing, or after 14 days).');
      if (draftDay) lines.push(`Preferred draft day: ${draftDay} of each month`);
    } else if (type === 'coverage') {
      const amount = clean(b.amount, 30);
      const forWhom = b.forWhom === 'family' ? 'A family member' : 'Myself';
      lines.push(`Additional coverage wanted: ${amount || 'Not sure — wants to discuss'}`, `For: ${forWhom}`);
      if (b.forWhom === 'family') {
        if (clean(b.familyName, 100)) lines.push(`Family member: ${clean(b.familyName, 100)} (${clean(b.familyRelationship, 50) || 'relationship not given'})`);
      }
    }

    if (clean(b.notes, 500)) lines.push(`Client notes: ${clean(b.notes, 500)}`);
    if (contactPhone) lines.push(`Best phone: ${contactPhone}`);
    if (bestTime) lines.push(`Best time to call: ${bestTime}`);

    const clientName = lead.full_name || `${lead.first_name || ''} ${lead.last_name || ''}`.trim();
    const title = TYPE_TITLES[type];
    const note = [`CLIENT PORTAL — ${title}`, `Policy: ${policyLabel}`, ...lines].join('\n');

    // 1) CRM note (needs the "Update leads" scope on the token). Don't fail the request if it can't be written.
    let noted = false;
    try { await callTool('leads_add_note', { lead_uid: lead.lead_uid, note }, token(acct)); noted = true; }
    catch (e) { console.error('my-policy-request: CRM note failed:', e.message); }

    // 2) Email the agent.
    let emailed = false;
    try {
      await sendAgentEmail(`My Policy: ${title} — ${clientName}`, [
        `${clientName} sent a request from alpinefairview.com/my-policy.`,
        `Agent: ${acct.agent.name}`, '',
        `Request: ${title}`, `Policy: ${policyLabel}`, ...lines, '',
        `Client phone on file: ${lead.mobile || lead.phone || 'none'}`,
        `CRM note added (${acct.agent.name}'s CRM): ${noted ? 'yes' : 'NO — add it manually'}`
      ].join('\n'), acct.notify());
      emailed = true;
    } catch (e) { console.error('my-policy-request: email failed:', e.message); }

    // 3) Save it on the site, so a request is never lost even if the CRM note and email fail.
    let saved = false;
    try {
      const id = crypto.randomBytes(12).toString('hex');
      await store.setJSON(`requests/${id}`, {
        id, createdAt: new Date().toISOString(), type, title, client: clientName, agent: acct.agent.name,
        policy: policyLabel, lines, phoneOnFile: lead.mobile || lead.phone || null, noted, emailed
      });
      saved = true;
    } catch (e) { console.error('my-policy-request: save failed:', e.message); }
    if (!noted || !emailed) console.warn(`my-policy-request: CRM note ${noted ? 'ok' : 'FAILED'}, email ${emailed ? 'ok' : 'FAILED'}, saved ${saved ? 'ok' : 'FAILED'}`);

    if (!noted && !emailed && !saved) {
      return json(502, { error: "We couldn't send your request. Please call us at 773-800-0116." });
    }
    return json(200, { success: true });
  } catch (err) {
    console.error('my-policy-request error:', err.message);
    return json(500, { error: 'Something went wrong on our end. Please call us at 773-800-0116.' });
  }
};

exports._test = { validRouting, parseDob };
