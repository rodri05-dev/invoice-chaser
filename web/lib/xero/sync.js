// Reads invoices from Xero and feeds them into the SAME intake rules as the CSV import (upsertInvoice).
// Read-only: nothing is ever written back into Xero.
const { supabase, must, fetchAll } = require('../db');
const { getConfig } = require('../config');
const { todayISO, addDays } = require('../dates');
const { formatMoney } = require('../money');
const { normEmail, normPhone } = require('../util');
const { upsertInvoice } = require('../ingest');
const { alertOwner } = require('../notify');
const { getConnection, xeroGet, XeroAuthError } = require('./client');

const MAP = { AUTHORISED: 'open', PAID: 'paid', VOIDED: 'void', DELETED: 'void' };   // DRAFT and SUBMITTED are ignored
const OPEN_STATUSES = ['open', 'promised', 'payment_claimed', 'disputed', 'on_hold', 'escalated'];

// Xero sends dates as "/Date(1518685950940+0000)/" (and sometimes as plain text). Both are read here.
function xeroMs(v) {
  if (!v) return null;
  const m = String(v).match(/\/Date\((-?\d+)/);
  if (m) return Number(m[1]);
  const text = String(v);
  const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(text) ? text : `${text}Z`);
  return Number.isNaN(t) ? null : t;
}
const dateOnly = (text, ms) => (text ? String(text).slice(0, 10) : ms ? new Date(ms).toISOString().slice(0, 10) : null);
const cents = n => Math.round(Number(n || 0) * 100);
const iso19 = v => new Date(v).toISOString().slice(0, 19);
const paidMs = x => xeroMs(x.FullyPaidOnDate);
// Total - paid - credited should equal what Xero says is due. If not, the owner is told once.
const balanceOff = (total, paid, credited, due) => Math.abs(total - paid - credited - due) > 1;

function contactDetails(c) {
  const withEmail = (c.ContactPersons || []).filter(p => normEmail(p.EmailAddress));
  const person = withEmail.find(p => p.IncludeInEmails) || null;
  const email = normEmail(c.EmailAddress) || (person ? normEmail(person.EmailAddress) : null);
  const mob = (c.Phones || []).find(p => p.PhoneType === 'MOBILE' && p.PhoneNumber);
  const phone = mob ? normPhone(`${mob.PhoneCountryCode ? '+' + String(mob.PhoneCountryCode).replace(/\D/g, '') : ''}${mob.PhoneAreaCode || ''}${mob.PhoneNumber}`) : null;
  return { name: c.Name || null, email, contactName: (person && person.FirstName) || c.FirstName || null, phone };
}

async function fetchInvoices(conn, { statuses, where, order, headers = {}, maxPages, deadline }) {
  const rows = [];
  for (let page = 1; page <= maxPages; page++) {
    if (Date.now() > deadline) return { rows, partial: true };
    const params = { Statuses: statuses, where, page: String(page), pageSize: '100' };
    if (order) params.order = order;
    const data = await xeroGet(conn, 'Invoices', { params, headers });
    const batch = data.Invoices || [];
    rows.push(...batch);
    if (batch.length < 100) return { rows, partial: false };
  }
  return { rows, partial: true };
}

async function fetchContacts(conn, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 40) {
    const data = await xeroGet(conn, 'Contacts', { params: { IDs: ids.slice(i, i + 40).join(',') } });
    (data.Contacts || []).forEach(c => out.set(c.ContactID, c));
  }
  return out;
}

// One customer row per Xero contact. Matched by Xero's ContactID first, then by email address.
async function ensureCustomer(contactId, xeroContact, fallbackName) {
  const found = must(await supabase.from('customers').select('*').eq('external_source', 'xero').eq('external_id', contactId).maybeSingle());
  if (found) return found;
  const d = xeroContact ? contactDetails(xeroContact) : { name: fallbackName, email: null, contactName: null, phone: null };
  if (d.email) {
    const byEmail = must(await supabase.from('customers').select('*').eq('email', d.email).maybeSingle());
    if (byEmail) {
      if (!byEmail.external_id) must(await supabase.from('customers').update({ external_source: 'xero', external_id: contactId }).eq('id', byEmail.id));
      return byEmail;
    }
  }
  return must(await supabase.from('customers').insert({
    name: d.name || fallbackName || 'Unknown', email: d.email, contact_name: d.contactName, phone: d.phone,
    external_source: 'xero', external_id: contactId
  }).select().single());
}

// Keeps names and email addresses in step when someone edits a contact in Xero.
async function refreshContacts(conn, headers) {
  let changed = 0;
  for (let page = 1; page <= 3; page++) {
    const data = await xeroGet(conn, 'Contacts', { params: { page: String(page) }, headers });
    const list = data.Contacts || [];
    for (const c of list) {
      const cust = must(await supabase.from('customers').select('*').eq('external_source', 'xero').eq('external_id', c.ContactID).maybeSingle());
      if (!cust) continue;
      const d = contactDetails(c);
      const patch = {};
      if (d.name && d.name !== cust.name) patch.name = d.name;
      if (d.contactName && d.contactName !== cust.contact_name) patch.contact_name = d.contactName;
      if (d.email && d.email !== cust.email) {
        const clash = must(await supabase.from('customers').select('id').eq('email', d.email).neq('id', cust.id).limit(1));
        if (!clash.length) {
          patch.email = d.email;
          patch.extra_emails = [...new Set([...(cust.extra_emails || []), ...(cust.email ? [cust.email] : [])])];   // the old address is still accepted for replies
          patch.email_bounced = false;
        }
      }
      if (Object.keys(patch).length) { must(await supabase.from('customers').update(patch).eq('id', cust.id)); changed++; }
    }
    if (list.length < 100) break;
  }
  return changed;
}

// Xero's own "pay online" page for an invoice (it carries Xero's Pay now button). Fetched only for invoices
// that are due soon or late, a few per run, to stay far below Xero's daily call limit.
async function fillInvoiceLinks(conn, today, deadline, cap = 15) {
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  const rows = must(await supabase.from('invoices').select('id, external_id')
    .eq('external_source', 'xero').is('invoice_url', null).in('status', OPEN_STATUSES).lte('due_date', addDays(today, 3))
    .or(`link_checked_at.is.null,link_checked_at.lt.${dayAgo}`).limit(cap));
  let filled = 0;
  for (const r of rows) {
    if (Date.now() > deadline) break;
    let url = null;
    try {
      const d = await xeroGet(conn, `Invoices/${r.external_id}/OnlineInvoice`);
      url = (d.OnlineInvoices && d.OnlineInvoices[0] && d.OnlineInvoices[0].OnlineInvoiceUrl) || null;
    } catch (e) {
      if (e instanceof XeroAuthError) throw e;                  // otherwise: no online page for this invoice, try again tomorrow
    }
    must(await supabase.from('invoices').update({ invoice_url: url, link_checked_at: new Date().toISOString() }).eq('id', r.id));
    if (url) filled++;
  }
  return filled;
}

async function runXeroSync({ preview = false } = {}) {
  const cfg = getConfig();
  const conn = await getConnection();
  if (!conn) return { skipped: 'not_connected' };
  if (conn.status !== 'connected') return { skipped: 'needs_reconnect' };

  const started = Date.now();
  const deadline = started + 45000;                 // stop politely before Vercel's 60-second limit; the next run carries on
  const today = todayISO(cfg.business.timezone);
  const firstRun = !conn.last_sync_at;
  const historyFrom = started - Number(process.env.XERO_HISTORY_MONTHS || 12) * 30.44 * 86400000;
  const headers = conn.last_sync_at ? { 'If-Modified-Since': iso19(conn.last_sync_at) } : {};

  // 1) ask Xero what to read
  const invoices = [];
  let partial = false;
  const take = r => { invoices.push(...r.rows); if (r.partial) partial = true; };
  if (firstRun) {
    take(await fetchInvoices(conn, { statuses: 'AUTHORISED', where: 'Type=="ACCREC"', maxPages: 30, deadline }));
        const from = new Date(historyFrom - 60 * 86400000);
    const pad2 = n => String(n).padStart(2, '0');
    // History is "best effort": with more than the page limit, the newest invoices are kept and the sync still counts as complete.
    const hist = await fetchInvoices(conn, {
      statuses: 'PAID', order: 'Date DESC', maxPages: 10, deadline,
      where: `Type=="ACCREC" AND Date>=DateTime(${from.getUTCFullYear()}, ${pad2(from.getUTCMonth() + 1)}, ${pad2(from.getUTCDate())})`
    });
    invoices.push(...hist.rows);
  } else {
    take(await fetchInvoices(conn, { statuses: 'AUTHORISED,PAID,VOIDED', where: 'Type=="ACCREC"', headers, maxPages: 10, deadline }));
  }
  const sales = invoices.filter(x => x.Type === 'ACCREC' && MAP[x.Status] && x.Contact && x.Contact.ContactID)
    .sort((a, b) => (a.Status === 'AUTHORISED' ? 0 : 1) - (b.Status === 'AUTHORISED' ? 0 : 1));   // open invoices first

  // 2) preview = look only, change nothing
  if (preview) {
    const open = sales.filter(x => x.Status === 'AUTHORISED');
    const due = x => dateOnly(x.DueDateString, xeroMs(x.DueDate));
    return {
      preview: true, company: conn.tenant_name, firstRun, partial,
      openInvoices: open.length,
      openBalance: formatMoney(open.reduce((s, x) => s + cents(x.AmountDue), 0), cfg.business.currency, cfg.business.locale),
      overdueInvoices: open.filter(x => due(x) && due(x) < today).length,
      paidHistoryInvoices: sales.filter(x => x.Status === 'PAID' && paidMs(x) && paidMs(x) >= historyFrom).length,
      sample: open.slice(0, 8).map(x => ({ invoice: x.InvoiceNumber, customer: x.Contact.Name, due: due(x), amountDue: cents(x.AmountDue) / 100 }))
    };
  }

  // 3) what we already hold
  const existing = new Map();
  (await fetchAll(() => supabase.from('invoices').select('id, external_id, xero_updated_at, invoice_number, customers(id, name, email, contact_name)')
    .eq('external_source', 'xero').order('id'))).forEach(r => existing.set(r.external_id, r));
  const known = new Set((await fetchAll(() => supabase.from('customers').select('external_id').eq('external_source', 'xero').order('id'))).map(c => c.external_id));
  const wanted = x => !existing.has(x.InvoiceID) && (x.Status === 'AUTHORISED' || (x.Status === 'PAID' && paidMs(x) && paidMs(x) >= historyFrom));
  const contacts = await fetchContacts(conn, [...new Set(sales.filter(wanted).map(x => x.Contact.ContactID).filter(id => !known.has(id)))]);
  const contactsUpdated = firstRun ? 0 : await refreshContacts(conn, headers);

  // 4) one invoice
  const counts = {}, errors = [], mismatches = [];
  const bump = k => { counts[k] = (counts[k] || 0) + 1; };

  async function one(x) {
    const mapped = MAP[x.Status];
    const ext = existing.get(x.InvoiceID) || null;
    const updatedMs = xeroMs(x.UpdatedDateUTC);
    const stamp = updatedMs ? new Date(updatedMs).toISOString() : null;
    if (ext && ext.xero_updated_at && updatedMs && new Date(ext.xero_updated_at).getTime() === updatedMs) return 'unchanged';

    const total = cents(x.Total), paid = cents(x.AmountPaid), credited = cents(x.AmountCredited), due = cents(x.AmountDue);
    const number = x.InvoiceNumber || x.InvoiceID.slice(0, 8);
    if (mapped === 'open' && balanceOff(total, paid, credited, due)) mismatches.push({ invoice: number, customer: x.Contact.Name });
    if (!ext && mapped === 'void') return 'skipped';
    if (!ext && mapped === 'paid' && !(paidMs(x) && paidMs(x) >= historyFrom)) return 'skipped';

    const customer = ext ? ext.customers : await ensureCustomer(x.Contact.ContactID, contacts.get(x.Contact.ContactID), x.Contact.Name);
    if (!customer) throw new Error('no customer found for this invoice');
    const issueDate = dateOnly(x.DateString, xeroMs(x.Date)), dueDate = dateOnly(x.DueDateString, xeroMs(x.DueDate));
    const paidAt = paidMs(x) ? new Date(paidMs(x)).toISOString() : null;

    // the number was changed in Xero: update our copy instead of creating a second invoice
    let shownNumber = ext ? ext.invoice_number : number;
    if (ext && x.InvoiceNumber && x.InvoiceNumber !== ext.invoice_number) {
      const { error } = await supabase.from('invoices').update({ invoice_number: x.InvoiceNumber }).eq('id', ext.id);
      if (!error) shownNumber = x.InvoiceNumber;
    }

    // A paid invoice we never held: keep it only as payment history (it feeds the payment-behaviour scores).
    if (!ext && mapped === 'paid') {
      const clash = must(await supabase.from('invoices').select('id').eq('customer_id', customer.id).eq('invoice_number', number).maybeSingle());
      if (!clash) {
        const { error } = await supabase.from('invoices').insert({
          customer_id: customer.id, invoice_number: number, source: 'xero', currency: x.CurrencyCode || cfg.business.currency,
          amount_cents: total, amount_paid_cents: paid, amount_credited_cents: credited, issue_date: issueDate, due_date: dueDate,
          status: 'paid', paid_at: paidAt, external_source: 'xero', external_id: x.InvoiceID, xero_updated_at: stamp
        });
        if (error) throw new Error(error.message);
        return 'history';
      }
      // an unlinked copy exists already (for example from a CSV): fall through so it is closed properly
    }

    const r = await upsertInvoice({
      invoice_number: shownNumber, customer_name: customer.name, customer_email: customer.email || undefined, contact_name: customer.contact_name || undefined,
      amount_cents: total, amount_paid_cents: paid, amount_credited_cents: credited, issue_date: issueDate, due_date: dueDate,
      currency: x.CurrencyCode || undefined, status: mapped, paid_at: paidAt, description: x.Reference || undefined
    }, 'xero');
    if (!r.ok) throw new Error(r.error);
    if (r.invoice) must(await supabase.from('invoices').update({ external_source: 'xero', external_id: x.InvoiceID, xero_updated_at: stamp }).eq('id', r.invoice.id));
    return r.action;
  }

  for (const x of sales) {
    if (Date.now() > deadline) { partial = true; break; }
    try { bump(await one(x)); } catch (e) { bump('error'); errors.push({ invoice: x.InvoiceNumber || x.InvoiceID, error: e.message }); }
  }

  const linksFilled = partial ? 0 : await fillInvoiceLinks(conn, today, deadline);

  // 5) remember how far we got. Not moved when a run was cut short, so the next run picks up the rest.
  if (!partial) {
    must(await supabase.from('accounting_connections').update({
      last_sync_at: new Date(started - 60000).toISOString(), last_ok_at: new Date().toISOString(), last_error: null
    }).eq('id', conn.id));
  }
  if (errors.length) {
    await alertOwner({ level: 'action', key: 'xero_errors', dedupeHours: 24, headline: `${errors.length} Xero invoice${errors.length === 1 ? '' : 's'} could not be read`,
      lines: errors.slice(0, 5).map(e => `${e.invoice}: ${e.error}`) }).catch(() => {});
  }
  if (mismatches.length) {
    await alertOwner({ level: 'action', key: 'xero_mismatch', dedupeHours: 24, headline: `The amounts on ${mismatches.length} Xero invoice${mismatches.length === 1 ? '' : 's'} do not add up`,
      lines: ['Total minus paid minus credited does not equal the amount Xero says is due. Please check these in Xero:', ...mismatches.slice(0, 5).map(m => `${m.invoice} (${m.customer})`)] }).catch(() => {});
  }

  return { company: conn.tenant_name, firstRun, partial, fetched: sales.length, ...counts, contactsUpdated, linksFilled, errors: errors.length, mismatches: mismatches.length };
}

module.exports = { runXeroSync, _t: { xeroMs, dateOnly, cents, contactDetails, MAP, balanceOff } };