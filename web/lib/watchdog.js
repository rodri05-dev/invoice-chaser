// Watchdog: emails you (at most once every 12 hours) when a scheduled job has stopped running.
// A job that is switched off or deleted leaves no error anywhere, so each job checks the OTHER ones
// every time it runs. Needs no extra service and no Sentry monitor.
// Set WATCHDOG_OFF=true in Vercel to switch it off (for example while you rest your own demo).
const { supabase } = require('./db');
const { alertOwner } = require('./notify');

const LIMITS = {
  inbox: { minutes: Number(process.env.WATCHDOG_INBOX_MINUTES) || 30, name: 'The inbox reader (it reads customer replies)' },
  chase: { minutes: Number(process.env.WATCHDOG_CHASE_MINUTES) || 60, name: 'The reminder job (it sends payment reminders)' },
  'xero-sync': { minutes: Number(process.env.WATCHDOG_XERO_MINUTES) || 90, name: 'The Xero sync (it reads invoices and payments from Xero)' }
};

const FIX = {
  inbox: 'Fix it soon: the inbox reader only looks at the last 5 days of mail, so older replies would be missed.',
  chase: 'Nothing is lost: reminders are only delayed until the job runs again.',
  'xero-sync': 'Until it runs again, new Xero invoices and payments are not seen. Reminders pause by themselves after a few hours so nobody who paid is chased. Check the cron-job.org job for /api/xero/sync.'
};

// watch = ['inbox'] or ['chase'] or ['inbox', 'xero-sync']
async function checkJobs(watch) {
  try {
    if (/^(1|true|yes|on)$/i.test(String(process.env.WATCHDOG_OFF || '').trim())) return { skipped: 'off' };
    const { data, error } = await supabase.from('jobs').select('job, last_run_at').in('job', watch);
    if (error) { console.warn('watchdog: could not read the jobs table:', error.message); return { error: error.message }; }
    const late = [];
    for (const job of watch) {
      const row = (data || []).find(r => r.job === job);
      if (!row || !row.last_run_at) continue;                       // never ran yet: nothing to compare with
      const minutes = Math.round((Date.now() - new Date(row.last_run_at).getTime()) / 60000);
      if (minutes <= LIMITS[job].minutes) continue;
      late.push({ job, minutes });
      await alertOwner({
        level: 'urgent', key: `watchdog:${job}`, dedupeHours: 12,
        headline: `${LIMITS[job].name} has not run for ${minutes} minutes`,
        lines: [
          `It should run every few minutes. The last run was ${minutes} minutes ago.`,
          'Check cron-job.org: is the job switched on, and does its History show new runs?',
          FIX[job]
        ]
      }).catch(e => console.warn('watchdog: alert failed:', e.message));
    }
    return { late };
  } catch (e) {
    console.warn('watchdog failed:', e.message);
    return { error: e.message };
  }
}

module.exports = { checkJobs };