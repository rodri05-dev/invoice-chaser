// Error alerts. Sends errors to Sentry so you get an email when something breaks.
// Does NOTHING unless SENTRY_DSN is set, so local runs and tests stay quiet.
// Same file for Invoice Chaser and Broker AI. Each system uses its own SENTRY_DSN.
const Sentry = require('@sentry/node');

const enabled = () => Boolean(process.env.SENTRY_DSN);

// ---- privacy: customer data must not leave the system ----
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const hide = s => (typeof s === 'string' ? s.replace(EMAIL, '[email]') : s);

// ---- quota: the same error is sent at most once an hour per running copy of the app ----
// (a job that fails every 5 minutes must not use up the free 5,000 errors a month)
const DEDUPE_MS = Math.max(0, Number(process.env.SENTRY_DEDUPE_MINUTES || 60)) * 60000;
const recent = new Map();

function isRepeat(event) {
  if (!DEDUPE_MS) return false;
  const ex = event.exception && event.exception.values && event.exception.values[0];
  const text = String((ex ? `${ex.type}: ${ex.value}` : event.message) || '');
  if (!text) return false;
  const key = text.replace(/\d+/g, '#').slice(0, 200);
  const now = Date.now();
  if (recent.size > 200) recent.clear();
  if (recent.has(key) && now - recent.get(key) < DEDUPE_MS) return true;
  recent.set(key, now);
  return false;
}

function beforeSend(event) {
  if (event.request) {
    // URLs carry ?secret= and ?t= tokens. Bodies carry customer data. None of it is sent.
    delete event.request.data;
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.query_string;
    if (event.request.url) event.request.url = String(event.request.url).split('?')[0];
  }
  delete event.user;
  if (event.extra) delete event.extra.arguments;
  if (event.message) event.message = hide(event.message);
  if (event.logentry && event.logentry.message) event.logentry.message = hide(event.logentry.message);
  const values = (event.exception && event.exception.values) || [];
  values.forEach(v => { v.value = hide(v.value); });
  return isRepeat(event) ? null : event;
}

function beforeBreadcrumb(b) {
  if (b.type === 'http' || b.category === 'http' || b.category === 'fetch') return null;   // outgoing URLs can hold emails
  if (b.category === 'console') return null;   // console lines can hold customer text, for example email subjects
  if (b.message) b.message = hide(b.message);
  delete b.data;
  return b;
}

if (enabled()) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.VERCEL_ENV || 'local',
    release: process.env.VERCEL_GIT_COMMIT_SHA || undefined,
    // Errors only. Every console.error() in our code (including the ones that are caught and
    // logged) also becomes an alert. No performance tracing, no replays.
    integrations: [Sentry.captureConsoleIntegration({ levels: ['error'] })],
    beforeSend,
    beforeBreadcrumb
  });
}

// Waits until Sentry has received the events (up to ms). Never throws.
const flush = ms => (enabled() ? Sentry.flush(ms || 2000).catch(() => false) : Promise.resolve(true));

function captureError(err, tags) {
  if (!enabled()) return;
  Sentry.withScope(scope => {
    if (tags) scope.setTags(tags);
    Sentry.captureException(err instanceof Error ? err : new Error(String(err)));
  });
}

// Vercel can freeze a function the moment its response is finished, and an error report still
// waiting to be sent would be lost. So the end of the response is held back (up to 2 seconds,
// and only while a report is waiting) until Sentry has received it.
function holdResponseUntilSent(res) {
  if (res.__sentryHold) return;
  res.__sentryHold = true;
  const realEnd = res.end;
  res.end = function (...args) {
    if (!res.__ended) {
      res.__ended = true;
      // used by withCheckIn: the "this job ran" message is queued before the response ends
      if (typeof res.__beforeEnd === 'function') { try { res.__beforeEnd(res.statusCode); } catch (e) { /* never break a response */ } }
    }
    flush(2000).then(() => realEnd.apply(res, args));
    return res;
  };
}

// Wrap a route:  module.exports = withSentry(module.exports);
function withSentry(handler) {
  const wrapped = async function sentryHandler(req, res) {
    if (!enabled()) return handler(req, res);
    holdResponseUntilSent(res);
    try {
      return await handler(req, res);
    } catch (e) {
      captureError(e, { route: String(req.url || '').split('?')[0] });
      if (!res.__ended && !res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Server error' }));
      }
    }
  };
  return Object.assign(wrapped, handler);   // keep any extra settings the route had (for example .config)
}

// For jobs that cron-job.org calls on a schedule (Sentry "Cron Monitor"). Each real run tells Sentry
// "I ran", so Sentry emails you when a run does NOT happen (schedule stopped, wrong secret, site down).
// A 401/403/404/405 answer is not a real run, so it sends nothing and Sentry counts it as missed.
//   module.exports = withSentry(withCheckIn('my-job', { schedule: {...} }, module.exports));
function withCheckIn(slug, monitorConfig, handler) {
  const wrapped = async function checkedHandler(req, res) {
    if (!enabled()) return handler(req, res);
    const started = Date.now();
    res.__beforeEnd = code => {
      if ([401, 403, 404, 405].includes(code)) return;
      Sentry.captureCheckIn(
        { monitorSlug: slug, status: code < 400 ? 'ok' : 'error', duration: (Date.now() - started) / 1000 },
        monitorConfig
      );
    };
    return handler(req, res);
  };
  return Object.assign(wrapped, handler);
}

module.exports = { Sentry, captureError, withSentry, withCheckIn, flush, enabled };