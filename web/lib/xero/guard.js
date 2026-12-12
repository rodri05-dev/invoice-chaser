// Safety guard: if Xero is connected but its data is old, do NOT send reminders. A customer who already paid in Xero
// must never be chased because the sync stopped. Reminders resume by themselves as soon as the sync works again.
const { supabase } = require('../db');
const { alertOwner } = require('../notify');

const maxHours = () => Number(process.env.XERO_STALE_HOURS) || 6;

function judge(conn, now = Date.now(), hours = maxHours()) {
  if (!conn) return { stale: false };                                   // Xero is not used: nothing to guard
  if (conn.status !== 'connected') return { stale: true, why: 'Xero needs to be connected again' };
  const last = conn.last_ok_at ? new Date(conn.last_ok_at).getTime() : null;
  if (!last) return { stale: true, why: 'Xero is connected but has not finished a first sync yet' };
  const age = (now - last) / 3600000;
  return age > hours ? { stale: true, why: `the last good Xero sync was ${Math.round(age)} hours ago` } : { stale: false };
}

async function checkXeroFresh() {
  const { data, error } = await supabase.from('accounting_connections').select('status, last_ok_at').eq('provider', 'xero').maybeSingle();
  if (error) return { stale: false };                                   // table missing = Xero not set up
  const r = judge(data);
  if (r.stale) {
    await alertOwner({
      level: 'urgent', key: 'xero_stale', dedupeHours: 12,
      headline: 'Reminders are paused: the Xero data is out of date',
      lines: [`Reason: ${r.why}.`, 'While this is the case, NO customer is chased, so nobody who already paid is reminded by mistake.', 'Open the dashboard and check the Xero line at the top. Reminders restart by themselves once Xero syncs again.']
    }).catch(() => {});
  }
  return r;
}

module.exports = { checkXeroFresh, _judge: judge };