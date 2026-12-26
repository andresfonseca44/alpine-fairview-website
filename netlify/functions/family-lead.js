// ==========================================================================
// CLIENT PORTAL: family member coverage request
// Endpoint: /.netlify/functions/family-lead
//
// A logged-in My Policy client fills out a short quiz for a family member.
// This adds that person as a new lead in the client's agent's CRM (Digital
// Senior Benefits inbound-lead API, that agent's own api_user/api_key) and a
// row in the leads Google Sheet. The agent is emailed by the client's own
// email app (see my-policy.html); nothing is emailed from here.
//
// POST { pass, member: { firstName, lastName, dob: "MM/DD/YYYY", gender,
//        smoker: "Yes"|"No", state: "TX", phone, email, relationship, reason } }
//   pass = the familyPass my-policy.js returned at login (signed, 3 hours).
// Limits: 5 requests per pass, 10 per device (IP) per day.
// ==========================================================================

const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');
const { readPass } = require('./lib/family-pass');
const { publicAgent } = require('./lib/accounts');
const { getNumericStateCode, appendLeadToGoogleSheet, postInboundLead } = require('./lib/lead-tools');

const MAX_PER_PASS = 5;
const MAX_PER_IP_PER_DAY = 10;

// Choices the quiz offers. Keys come from the browser; labels go in the CRM note.
const RELATIONSHIPS = {
  spouse: 'Spouse/partner', parent: 'Parent', child: 'Child', sibling: 'Sibling',
  grandparent: 'Grandparent', grandchild: 'Grandchild', other: 'Other relative/friend'
};
// Same wording as the home page quiz's motivation note where they overlap.
const REASONS = {
  funeral: 'final expenses',
  family: 'leave money to family',
  employer: 'Losing coverage',
  replace: 'current policy too $ / end',
  health: 'health scare',
  loss: 'death of loved one',
  other: 'other'
};

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function clientIp(event) {
  const h = event.headers || {};
  return h['x-nf-client-connection-ip'] || (h['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

// Counts an attempt in a time window. Returns the count including this one.
async function bump(store, key, windowMs) {
  const now = Date.now();
  const cur = await store.get(key, { type: 'json' }).catch(() => null);
  const rec = cur && cur.until > now ? { n: cur.n + 1, until: cur.until } : { n: 1, until: now + windowMs };
  await store.setJSON(key, rec);
  return rec.n;
}

const cleanName = (s) => String(s || '').replace(/[^\p{L}\p{M}' .-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);

function ageOn(dob, today = new Date()) {
  const [m, d, y] = dob.split('/').map(Number);
  let age = today.getFullYear() - y;
  if (today.getMonth() + 1 < m || (today.getMonth() + 1 === m && today.getDate() < d)) age--;
  return age;
}

// Checks and normalizes the quiz answers. Returns { member } or { error }.
function validate(raw, today = new Date()) {
  const m = raw || {};
  const firstName = cleanName(m.firstName);
  const lastName = cleanName(m.lastName);
  if (!firstName || !lastName) return { error: "Please enter your family member's first and last name." };

  const dm = String(m.dob || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const dob = dm ? `${dm[1].padStart(2, '0')}/${dm[2].padStart(2, '0')}/${dm[3]}` : '';
  const dt = dm && new Date(+dm[3], +dm[1] - 1, +dm[2]);
  if (!dt || dt.getMonth() !== +dm[1] - 1 || dt.getDate() !== +dm[2]) return { error: 'Please enter a valid date of birth.' };
  const age = ageOn(dob, today);
  if (age < 18 || age > 89) return { error: 'Coverage through this form is for ages 18 to 89. Please call your agent to talk about other options.' };

  const gender = /^f/i.test(m.gender) ? 'Female' : /^m/i.test(m.gender) ? 'Male' : '';
  if (!gender) return { error: 'Please choose their sex at birth.' };
  const smoker = m.smoker === 'Yes' ? 'Yes' : m.smoker === 'No' ? 'No' : '';
  if (!smoker) return { error: 'Please tell us whether they use nicotine.' };

  const state = String(m.state || '').trim().toUpperCase();
  const stateCode = /^[A-Z]{2}$/.test(state) ? getNumericStateCode(state) : null;
  if (!stateCode) return { error: 'Please choose the state they live in.' };

  const phone = String(m.phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (phone.length !== 10) return { error: 'Please enter a 10-digit phone number.' };

  let email = String(m.email || '').trim().slice(0, 120);
  if (m.noEmail) email = 'No Email Provided';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'Please enter a valid email address.' };

  const relationship = RELATIONSHIPS[m.relationship];
  const reason = REASONS[m.reason];
  if (!relationship) return { error: 'Please tell us how you are related.' };
  if (!reason) return { error: 'Please choose the main reason for coverage.' };

  return { member: { firstName, lastName, dob, age, gender, smoker, state, stateCode, phone, email, relationship, reason } };
}

// The CRM sticky note (max 220 characters), in the home quiz's [AF] style.
function stickyNote(mem, clientName) {
  const from = clientName ? `Family referral from ${clientName} (${mem.relationship})` : `Family referral (${mem.relationship})`;
  return `[AF] - ${from}. Smoker: ${mem.smoker}. motivation: ${mem.reason}. $10,000`.slice(0, 220);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });
  connectLambda(event);

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (_) { return json(400, { error: 'Bad request' }); }

  const pass = readPass(body.pass);
  if (!pass) return json(401, { error: 'Your session has expired. Please sign in to My Policy again.' });

  const { member, error } = validate(body.member);
  if (error) return json(400, { error });

  try {
    const store = getStore('my-policy');
    if (await bump(store, `rate/family/${sha256(body.pass)}`, 3 * 60 * 60 * 1000) > MAX_PER_PASS ||
        await bump(store, `rate/family-ip/${sha256(clientIp(event))}`, 24 * 60 * 60 * 1000) > MAX_PER_IP_PER_DAY) {
      return json(429, { error: 'You have sent several requests already. Please call your agent to add more family members.' });
    }

    const { acct, clientName } = pass;
    const api_user = (process.env[acct.leadUserEnv] || '').trim();
    const api_key = (process.env[acct.leadKeyEnv] || '').trim();
    if (!api_user || !api_key) throw new Error(`Missing inbound-lead credentials for account ${acct.id}`);

    const note = stickyNote(member, clientName);
    const routedTo = `${acct.agent.name} (family referral via My Policy)`;

    await appendLeadToGoogleSheet({
      firstName: member.firstName, lastName: member.lastName, email: member.email,
      cleanPhone: member.phone, formattedDob: member.dob, gender: member.gender,
      rawState: member.state, stickyNote: note, routedTo
    });

    const res = await postInboundLead({
      api_user, api_key,
      first_name: member.firstName,
      last_name: member.lastName,
      full_name: `${member.firstName} ${member.lastName}`,
      email: member.email,
      mobile: member.phone, cell_phone: member.phone, cellphone: member.phone, cell: member.phone,
      state: member.stateCode,
      face_amount: 10000,
      policy_type: 570, // Final Expense
      sticky_note: note,
      gender: member.gender === 'Female' ? 30 : 35,
      tobacco: member.smoker === 'Yes' ? 75 : 70,
      date_of_birth: member.dob,
      dob: member.dob
    });
    if (!res.ok) throw new Error(`inbound-lead returned ${res.status}`);
    console.log(`family-lead: added to ${acct.id} CRM`);

    return json(200, { success: true, agent: publicAgent(acct) });
  } catch (err) {
    console.error('family-lead error:', err.message);
    return json(500, { error: 'Something went wrong sending your request. Please call your agent and we’ll take care of it.' });
  }
};

// Exposed for local tests only.
exports._test = { validate, stickyNote, RELATIONSHIPS, REASONS };
