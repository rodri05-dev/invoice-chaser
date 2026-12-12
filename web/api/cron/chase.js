const { withSentry } = require('../../lib/sentry');
// Triggered by cron-job.org every 15 minutes (and by Vercel's daily cron as a backup).
// Manual:  /api/cron/chase?secret=...&dry=1&force=1  -> preview what WOULD be sent, ignoring the sending window.
const { isCronAuthorized } = require('../../lib/auth');
const { withJob } = require('../../lib/lock');
const { runChase } = require('../../lib/chase');
const { checkJobs } = require('../../lib/watchdog');
const { checkXeroFresh } = require('../../lib/xero/guard');

module.exports = async (req, res) => {
  if (!isCronAuthorized(req)) return res.status(401).end();
  const q = req.query || {};
  try {
    await checkJobs(['inbox', 'xero-sync']);   // watchdog: emails you if the inbox reader or the Xero sync has stopped
    // Safety: never send reminders from out-of-date Xero data. A dry run (dry=1) still works.
    if (q.dry !== '1') {
      const fresh = await checkXeroFresh();
      if (fresh.stale) return res.status(200).json({ skipped: 'xero_data_stale', why: fresh.why });
    }
    const result = await withJob('chase', 240, () => runChase({ force: q.force === '1', dryRun: q.dry === '1' ? true : undefined }));
    res.status(200).json(result);
  } catch (e) {
    console.error('chase failed:', e);
    res.status(500).json({ error: e.message });
  }
};
module.exports = withSentry(module.exports);