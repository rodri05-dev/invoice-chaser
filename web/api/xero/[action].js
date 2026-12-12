// All /api/xero/... addresses live in this ONE file (Vercel's free plan allows only 12 functions).
//   /api/xero/connect    starts the Xero sign-in      (needs ?t=signed-link OR ?secret=CRON_CHECK_SECRET)
//   /api/xero/callback   Xero sends the owner back here after sign-in
//   /api/xero/sync       reads changes from Xero      (cron-job.org calls this every 15 minutes; ?preview=1 = look only)
const crypto = require('crypto');
const { withSentry } = require('../../lib/sentry');
const { isCronAuthorized } = require('../../lib/auth');
const { sign, verify } = require('../../lib/tokens');
const { withJob } = require('../../lib/lock');
const { esc } = require('../../lib/util');
const { authorizeUrl, exchangeCode, XeroAuthError } = require('../../lib/xero/client');
const { runXeroSync } = require('../../lib/xero/sync');

const page = body => `<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invoice Chaser</title>
<style>body{margin:0;background:#f4f6f5;color:#1c2421;font:16px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif}main{max-width:520px;margin:12vh auto;padding:0 20px}h1{font-size:21px;margin:0 0 10px}p{margin:0 0 12px}.m{color:#5b6b64;font-size:14px}</style><main>${body}</main></html>`;
const cookie = (value, maxAge) => `xero_nonce=${value}; Path=/api/xero; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
const readCookie = req => ((String(req.headers.cookie || '').split(/;\s*/).map(s => s.split('=')).find(([k]) => k === 'xero_nonce')) || [])[1] || '';
const html = (res, code, body) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); return res.status(code).send(page(body)); };

module.exports = async (req, res) => {
  const action = String((req.query && req.query.action) || '');

  if (action === 'connect') {
    const signed = verify(req.query.t);
    if (!isCronAuthorized(req) && !(signed && signed.a === 'xero_connect')) return html(res, 401, '<h1>This link has expired or is not valid.</h1><p class="m">Open the dashboard and use the Xero connect link again.</p>');
    if (!process.env.XERO_CLIENT_ID || !process.env.XERO_CLIENT_SECRET) return html(res, 500, '<h1>XERO_CLIENT_ID or XERO_CLIENT_SECRET is missing in Vercel.</h1>');
    const nonce = crypto.randomBytes(16).toString('hex');
    res.setHeader('Set-Cookie', cookie(nonce, 900));
    res.statusCode = 302;
    res.setHeader('Location', authorizeUrl(sign({ n: nonce, k: 'xero' }, 0.25)));   // the check value is good for 15 minutes
    return res.end();
  }

  if (action === 'callback') {
    const q = req.query || {};
    if (q.error) return html(res, 400, `<h1>Xero did not connect.</h1><p>${esc(q.error_description || q.error)}</p>`);
    const p = verify(q.state);
    if (!p || p.k !== 'xero' || !q.code || p.n !== readCookie(req)) {
      return html(res, 400, '<h1>The sign-in check failed.</h1><p class="m">Start again from the connect link, in the same browser, and finish within 15 minutes.</p>');
    }
    res.setHeader('Set-Cookie', cookie('', 0));
    try {
      const r = await exchangeCode(String(q.code));
      return html(res, 200, `<h1>Xero connected.</h1><p>Company: <strong>${esc(r.tenantName || 'unknown')}</strong></p>
        ${r.otherCompany ? '<p>This is a different company from before, so the sync starts from the beginning.</p>' : ''}
        ${r.companies > 1 ? '<p class="m">You allowed more than one company. Only the first one is used.</p>' : ''}
        <p class="m">Check that the company name is the right one. Nothing has been imported yet.</p>`);
    } catch (e) {
      console.error('xero callback failed:', e);
      return html(res, 500, `<h1>That did not work.</h1><p class="m">${esc(e.message)}</p>`);
    }
  }

  if (action === 'sync') {
    if (!isCronAuthorized(req)) return res.status(401).end();
    try {
      const result = await withJob('xero-sync', 240, () => runXeroSync({ preview: req.query.preview === '1' }));
      return res.status(200).json(result);
    } catch (e) {
      if (e instanceof XeroAuthError) return res.status(200).json({ skipped: 'needs_reconnect' });   // the owner was already emailed
      console.error('xero sync failed:', e);
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(404).end();
};
module.exports = withSentry(module.exports);