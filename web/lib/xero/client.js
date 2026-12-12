// Talking to Xero: the sign-in link, the login tokens (kept encrypted) and safe API calls.
const { supabase, must } = require('../db');
const { getConfig } = require('../config');
const { alertOwner } = require('../notify');
const { sign } = require('../tokens');
const { encrypt, decrypt } = require('./crypto');

// Read-only on purpose: this system never writes anything into Xero.
const SCOPES = 'offline_access accounting.invoices.read accounting.contacts.read';
const API = 'https://api.xero.com/api.xro/2.0';
const sleep = ms => new Promise(r => setTimeout(r, ms));

class XeroAuthError extends Error {}

const redirectUri = () => `https://${getConfig().appDomain}/api/xero/callback`;
const basicAuth = () => 'Basic ' + Buffer.from(`${process.env.XERO_CLIENT_ID}:${process.env.XERO_CLIENT_SECRET}`).toString('base64');
// A signed link (works 7 days) that starts the sign-in. Safe to put in an email.
const connectLink = () => `https://${getConfig().appDomain}/api/xero/connect?t=${sign({ a: 'xero_connect' }, 24 * 7)}`;

function authorizeUrl(state) {
  const q = new URLSearchParams({ response_type: 'code', client_id: process.env.XERO_CLIENT_ID, redirect_uri: redirectUri(), scope: SCOPES, state });
  return `https://login.xero.com/identity/connect/authorize?${q.toString().replace(/\+/g, '%20')}`;
}

async function tokenRequest(params) {
  const res = await fetch('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: { Authorization: basicAuth(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function getConnection() {
  return must(await supabase.from('accounting_connections').select('*').eq('provider', 'xero').maybeSingle());
}

const tokenColumns = t => ({
  refresh_token_encrypted: encrypt(t.refresh_token),
  access_token_encrypted: encrypt(t.access_token),
  access_expires_at: new Date(Date.now() + (Number(t.expires_in || 1800) - 60) * 1000).toISOString(),
  status: 'connected', last_error: null
});

// Called by the sign-in page after Xero sends the owner back with a one-time code.
async function exchangeCode(code) {
  const r = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
  if (!r.ok) throw new Error(`Xero refused the sign-in (${r.body.error || r.status})`);
  const cx = await fetch('https://api.xero.com/connections', { headers: { Authorization: `Bearer ${r.body.access_token}`, Accept: 'application/json' } });
  const list = cx.ok ? await cx.json() : [];
  const orgs = list.filter(c => c.tenantType === 'ORGANISATION');
  if (!orgs.length) throw new Error('No Xero company was selected during sign-in');
  const org = orgs[0];
  const prev = await getConnection();
  const otherCompany = !!(prev && prev.tenant_id !== org.tenantId);
  must(await supabase.from('accounting_connections').upsert({
    provider: 'xero', tenant_id: org.tenantId, tenant_name: org.tenantName || null, ...tokenColumns(r.body),
    ...(otherCompany ? { last_sync_at: null } : {})          // a different company means a fresh start
  }, { onConflict: 'provider' }));
  return { tenantName: org.tenantName, companies: orgs.length, otherCompany };
}

async function needsReconnect(conn, why) {
  await supabase.from('accounting_connections').update({ status: 'needs_reconnect', last_error: String(why).slice(0, 200) }).eq('id', conn.id);
  await alertOwner({
    level: 'action', key: 'xero_reconnect', dedupeHours: 24,
    headline: 'Xero needs to be connected again',
    lines: ['The Xero link stopped working, so no new invoices or payments are being read. Nothing was lost.', `Reconnect here (this link works for 7 days): ${connectLink()}`]
  }).catch(() => {});
}

async function getAccessToken(conn) {
  if (conn.access_token_encrypted && conn.access_expires_at && new Date(conn.access_expires_at).getTime() > Date.now() + 60000) {
    return decrypt(conn.access_token_encrypted);
  }
  const r = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decrypt(conn.refresh_token_encrypted) });
  if (!r.ok) {
    if (r.body.error === 'invalid_grant') {
      await needsReconnect(conn, 'Xero no longer accepts the saved login (invalid_grant)');
      throw new XeroAuthError('Xero needs to be connected again');
    }
    throw new Error(`Xero token refresh failed (${r.status} ${r.body.error || ''})`.trim());
  }
  // Xero hands out a NEW refresh token every time. Save it straight away or the next refresh fails.
  const cols = tokenColumns(r.body);
  must(await supabase.from('accounting_connections').update(cols).eq('id', conn.id));
  Object.assign(conn, cols);
  return r.body.access_token;
}

async function xeroGet(conn, path, { params = {}, headers = {} } = {}) {
  const qs = new URLSearchParams(params).toString();
  const url = `${API}/${path}${qs ? `?${qs}` : ''}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = await getAccessToken(conn);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'Xero-tenant-id': conn.tenant_id, Accept: 'application/json', ...headers } });
        if (res.status === 304) return {};                          // nothing changed since the date we asked about
    if (res.ok) return res.json();
    if (res.status === 429) {                                   // Xero says "too many calls, wait a moment"
      const wait = Number(res.headers.get('retry-after') || 5);
      if (wait > 20 || attempt === 2) throw new Error(`Xero rate limit reached: try again in ${wait} seconds`);
      await sleep(wait * 1000);
      continue;
    }
    if (res.status === 401) {
      if (attempt === 0) { conn.access_expires_at = null; continue; }   // login rejected: get a fresh one and try once more
      await needsReconnect(conn, 'Xero rejected the login (401)');
      throw new XeroAuthError('Xero needs to be connected again');
    }
    throw new Error(`Xero ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  throw new Error('Xero did not answer');
}

module.exports = { authorizeUrl, exchangeCode, getConnection, xeroGet, connectLink, XeroAuthError };