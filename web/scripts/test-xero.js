// node scripts/test-xero.js: checks the Xero helpers with NO database, NO internet and NO Xero account.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-key';
process.env.ACTION_SECRET = process.env.ACTION_SECRET || 'test-secret-test-secret-123';
process.env.XERO_TOKEN_KEY = '0123456789abcdef'.repeat(4);

const assert = require('assert');
const { _judge } = require('../lib/xero/guard');
const { encrypt, decrypt } = require('../lib/xero/crypto');
const { _t } = require('../lib/xero/sync');
const { xeroMs, dateOnly, cents, contactDetails, MAP, balanceOff } = _t;

let passed = 0; const failures = [];
const test = (name, fn) => { try { fn(); passed++; } catch (e) { failures.push(`✗ ${name}\n    ${e.message.split('\n')[0]}`); } };
const eq = assert.deepStrictEqual;

test('tokens are encrypted, read back, and a changed token is refused', () => {
  const blob = encrypt('refresh-token-123');
  assert(!blob.includes('refresh-token-123'));
  eq(decrypt(blob), 'refresh-token-123');
  const parts = blob.split('.'); parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => decrypt(parts.join('.')));
  assert.throws(() => decrypt('nonsense'));
});
test('a bad XERO_TOKEN_KEY is refused', () => {
  const keep = process.env.XERO_TOKEN_KEY; process.env.XERO_TOKEN_KEY = 'short';
  assert.throws(() => encrypt('x')); process.env.XERO_TOKEN_KEY = keep;
});
test('Xero dates: old Microsoft style, plain text, empty', () => {
  eq(xeroMs('/Date(1518685950940+0000)/'), 1518685950940);
  eq(xeroMs('2026-09-30T00:00:00'), Date.UTC(2026, 8, 30));
  eq(xeroMs(null), null);
  eq(dateOnly('2026-09-30T00:00:00', null), '2026-09-30');
  eq(dateOnly(null, Date.UTC(2026, 8, 30)), '2026-09-30');
});
test('money: pounds to pence without drift', () => { eq(cents(12.5), 1250); eq(cents(1234.56), 123456); eq(cents(0.1 + 0.2), 30); eq(cents(undefined), 0); });
test('only the right Xero statuses are used', () => { eq([MAP.AUTHORISED, MAP.PAID, MAP.VOIDED, MAP.DRAFT], ['open', 'paid', 'void', undefined]); });
test('amount check: paid and credited are separate, a wrong "due" is caught', () => {
  eq(balanceOff(100000, 20000, 30000, 50000), false);
  eq(balanceOff(100000, 20000, 30000, 60000), true);
  eq(balanceOff(100000, 0, 0, 100000), false);
});
test('contact: email from a contact person, first name, lower case', () => {
  const d = contactDetails({ Name: 'Acme Ltd', EmailAddress: '', ContactPersons: [{ FirstName: 'Jo', EmailAddress: 'AP@Acme.com', IncludeInEmails: true }] });
  eq([d.name, d.email, d.contactName], ['Acme Ltd', 'ap@acme.com', 'Jo']);
});
test('contact: no email anywhere gives null; main email wins', () => {
  eq(contactDetails({ Name: 'X' }).email, null);
  eq(contactDetails({ Name: 'X', EmailAddress: 'main@x.com', ContactPersons: [{ EmailAddress: 'other@x.com', IncludeInEmails: true }] }).email, 'main@x.com');
});
test('contact: only a mobile number is kept', () => {
  eq(contactDetails({ Name: 'X', Phones: [{ PhoneType: 'MOBILE', PhoneCountryCode: '44', PhoneAreaCode: '', PhoneNumber: '7123456789' }] }).phone, '+447123456789');
  eq(contactDetails({ Name: 'X', Phones: [{ PhoneType: 'DEFAULT', PhoneNumber: '12345678' }] }).phone, null);
});

test('guard: no Xero never blocks; fresh is fine; old, never synced or disconnected is blocked', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  eq(_judge(null, now, 6).stale, false);
  eq(_judge({ status: 'connected', last_ok_at: '2026-12-12T10:00:00Z' }, now, 6).stale, false);
  eq(_judge({ status: 'connected', last_ok_at: '2026-12-12T04:00:00Z' }, now, 6).stale, true);
  eq(_judge({ status: 'connected', last_ok_at: null }, now, 6).stale, true);
  eq(_judge({ status: 'needs_reconnect', last_ok_at: '2026-12-12T11:00:00Z' }, now, 6).stale, true);
});

console.log(failures.length ? failures.join('\n') : '');
console.log(`${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);