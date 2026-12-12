// Encrypts the Xero login tokens before they are saved (AES-256-GCM). Needs XERO_TOKEN_KEY = 64 hex characters.
const crypto = require('crypto');

function key() {
  const k = String(process.env.XERO_TOKEN_KEY || '');
  if (!/^[0-9a-f]{64}$/i.test(k)) throw new Error('XERO_TOKEN_KEY must be exactly 64 hex characters');
  return Buffer.from(k, 'hex');
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

function decrypt(blob) {
  const [v, iv, tag, data] = String(blob || '').split('.');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('The saved Xero token is not in the expected format');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };