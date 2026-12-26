// A short-lived signed pass the client portal hands to a logged-in client, so
// they can request coverage for a family member without logging in again.
// It names the CRM account (agent) the request goes to and the client's name.
// Signed with that account's CRM token, which only the server knows, so the
// browser can't forge or change it.

const crypto = require('crypto');
const { accountById, token } = require('./accounts');

const PASS_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours

const b64 = (s) => Buffer.from(s).toString('base64url');
const sign = (acct, data) => crypto.createHmac('sha256', `family-pass|${token(acct)}`).update(data).digest('base64url');

function makePass(acct, clientName, now = Date.now()) {
  const data = b64(JSON.stringify({ a: acct.id, n: String(clientName || '').slice(0, 80), e: now + PASS_TTL_MS }));
  return `${data}.${sign(acct, data)}`;
}

// Returns { acct, clientName } or null.
function readPass(pass, now = Date.now()) {
  const [data, sig] = String(pass || '').split('.');
  if (!data || !sig) return null;
  let body;
  try { body = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')); } catch (_) { return null; }
  const acct = body && accountById(body.a);
  if (!acct || !token(acct)) return null;
  const want = Buffer.from(sign(acct, data));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  if (!(body.e > now)) return null;
  return { acct, clientName: body.n || '' };
}

module.exports = { makePass, readPass, PASS_TTL_MS };
