// ==========================================================================
// ADMIN: bank details submitted on /my-policy. Backs /payment-requests.
// Requires header x-admin-password = ADMIN_PASSWORD (same as /admin).
// GET                         -> list pending requests (masked numbers only)
// POST { action: "reveal", id } -> returns full details ONCE, then deletes them
// POST { action: "delete", id } -> deletes without revealing
// Requests older than 14 days are deleted automatically.
// ==========================================================================

const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');
const { open } = require('./lib/vault');

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const json = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function passwordOk(event) {
  const expected = process.env.ADMIN_PASSWORD || '';
  const given = (event.headers || {})['x-admin-password'] || '';
  if (!expected) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

exports.handler = async (event) => {
  connectLambda(event);
  const store = getStore('my-policy');
  if (!passwordOk(event)) return json(401, { error: 'Wrong password' });

  try {
    if (event.httpMethod === 'GET') {
      const { blobs } = await store.list({ prefix: 'payments/' });
      const items = [];
      for (const { key } of blobs) {
        const rec = await store.get(key, { type: 'json' });
        if (!rec) continue;
        if (Date.now() - Date.parse(rec.meta.createdAt) > MAX_AGE_MS) { await store.delete(key); continue; }
        items.push(rec.meta);
      }
      items.sort((x, y) => y.createdAt.localeCompare(x.createdAt));
      return json(200, { items });
    }

    if (event.httpMethod === 'POST') {
      const { action, id } = JSON.parse(event.body || '{}');
      if (!/^[a-f0-9]{24}$/.test(String(id || ''))) return json(400, { error: 'Bad id' });
      const key = `payments/${id}`;
      const rec = await store.get(key, { type: 'json' });
      if (!rec) return json(404, { error: 'Already viewed or deleted' });
      await store.delete(key); // one-time: gone as soon as it's revealed or deleted
      if (action === 'reveal') return json(200, { meta: rec.meta, details: open(rec.sealed) });
      return json(200, { deleted: true });
    }
    return json(405, { error: 'Method Not Allowed' });
  } catch (err) {
    console.error('my-policy-payments error:', err.message);
    return json(500, { error: 'Server error' });
  }
};
