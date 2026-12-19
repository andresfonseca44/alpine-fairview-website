// Short-lived, signed "session" proving a client already passed the
// DOB + SSN-last-4 check. Lets the request form act on their CRM record
// without asking again. Stateless: HMAC-signed with a secret derived from
// DSB_MCP_TOKEN (or MY_POLICY_SESSION_SECRET if set).

const crypto = require('crypto');

const SESSION_TTL_MS = 30 * 60 * 1000;

function secret() {
  const base = process.env.MY_POLICY_SESSION_SECRET || process.env.DSB_MCP_TOKEN || '';
  if (!base) throw new Error('No session secret configured');
  return crypto.createHash('sha256').update(`my-policy-session|${base}`).digest();
}

const b64 = (buf) => Buffer.from(buf).toString('base64url');

function signSession(refs) {
  const payload = b64(JSON.stringify({ u: refs, exp: Date.now() + SESSION_TTL_MS }));
  const sig = b64(crypto.createHmac('sha256', secret()).update(payload).digest());
  return `${payload}.${sig}`;
}

// Returns [{ a: accountId, u: leadUid }], or null if the token is missing,
// forged or expired. (Older tokens held bare uids from Andres's account.)
function verifySession(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const expected = b64(crypto.createHmac('sha256', secret()).update(payload).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!Array.isArray(data.u) || !data.u.length || data.exp < Date.now()) return null;
    return data.u.map((x) => (typeof x === 'string' ? { a: 'af', u: x } : x));
  } catch (_) { return null; }
}

module.exports = { signSession, verifySession, SESSION_TTL_MS };
