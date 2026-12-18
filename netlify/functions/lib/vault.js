// Encrypts bank details before they are stored (Netlify Blobs). AES-256-GCM
// with a key from the PAYMENT_ENC_KEY env var. Without that key, online bank
// updates are switched off.

const crypto = require('crypto');

function key() {
  const k = (process.env.PAYMENT_ENC_KEY || '').trim();
  if (k.length < 32) return null; // require a long random value
  return crypto.createHash('sha256').update(k).digest();
}

const vaultEnabled = () => !!key();

function seal(obj) {
  const k = key();
  if (!k) throw new Error('PAYMENT_ENC_KEY is not set');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

function open(sealed) {
  const k = key();
  if (!k) throw new Error('PAYMENT_ENC_KEY is not set');
  const [iv, tag, data] = String(sealed).split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', k, iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
}

module.exports = { seal, open, vaultEnabled };
