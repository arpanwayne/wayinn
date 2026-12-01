// WhatsApp connection check: no database, Meta is faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkWhatsApp, subscribeWhatsAppApp } from '../src/lib/whatsappCheck.js';
import { TEMPLATES } from '../src/lib/messages.js';

const KEYS = { whatsapp_phone_number_id: '111', whatsapp_token: 'EAAx', whatsapp_waba_id: '222', whatsapp_verify_token: 'v', whatsapp_app_secret: 's' };
const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });

function fakeMeta(over = {}) {
  const calls = [];
  const fetchImpl = async (url, opt = {}) => {
    const path = url.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, '');
    calls.push(`${opt.method || 'GET'} ${path}`);
    for (const [k, v] of Object.entries(over)) if (path.startsWith(k)) return v(opt);
    if (path.startsWith('/me')) return json(200, { id: '9', name: 'Wayinn System User' });
    if (path.startsWith('/111?')) return json(200, { display_phone_number: '+91 98', verified_name: 'Wayinn', platform_type: 'CLOUD_API', status: 'CONNECTED', quality_rating: 'GREEN' });
    if (path.startsWith('/222/phone_numbers')) return json(200, { data: [{ id: '111' }] });
    if (path.startsWith('/222/subscribed_apps')) return json(200, opt.method === 'POST' ? { success: true } : { data: [{ whatsapp_business_api_data: { name: 'Wayinn' } }] });
    if (path.startsWith('/222/message_templates')) return json(200, { data: Object.keys(TEMPLATES).map((name) => ({ name, status: 'APPROVED' })) });
    return json(404, { error: { message: 'unknown' } });
  };
  return { fetchImpl, calls };
}

test('everything set up → ok', async () => {
  const r = await checkWhatsApp(KEYS, { fetchImpl: fakeMeta().fetchImpl, webhookUrl: 'https://wayinn.wayneesolutions.com/api/webhooks/whatsapp/1' });
  assert.equal(r.ok, true);
  assert.ok(r.checks.every((c) => c.ok !== false));
});

test('expired token is named, and nothing else is asked', async () => {
  const { fetchImpl, calls } = fakeMeta({ '/me': () => json(401, { error: { code: 190, message: 'Error validating access token: Session has expired on Tuesday' } }) });
  const r = await checkWhatsApp(KEYS, { fetchImpl });
  assert.equal(r.ok, false);
  const t = r.checks.find((c) => c.key === 'token');
  assert.equal(t.ok, false);
  assert.match(t.fix, /24 hours/);
  assert.equal(calls.length, 1);
});

test('app not subscribed to the account → incoming messages flagged', async () => {
  const { fetchImpl } = fakeMeta({ '/222/subscribed_apps': () => json(200, { data: [] }) });
  const r = await checkWhatsApp(KEYS, { fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.key === 'subscribed').ok, false);
});

test('number not registered, phone not in WABA, templates pending', async () => {
  const { fetchImpl } = fakeMeta({
    '/111?': () => json(200, { platform_type: 'NOT_APPLICABLE', status: 'PENDING' }),
    '/222/phone_numbers': () => json(200, { data: [{ id: '999' }] }),
    '/222/message_templates': () => json(200, { data: [{ name: 'booking_confirmation', status: 'PENDING' }] }),
  });
  const r = await checkWhatsApp(KEYS, { fetchImpl });
  const by = Object.fromEntries(r.checks.map((c) => [c.key, c]));
  assert.equal(by.registered.ok, false);
  assert.equal(by.status.ok, false);
  assert.equal(by.waba.ok, false);
  assert.equal(by.templates.ok, false);
});

test('missing keys stop early', async () => {
  const r = await checkWhatsApp({ whatsapp_phone_number_id: '111' }, { fetchImpl: fakeMeta().fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.checks.length, 1);
});

test('subscribe posts to subscribed_apps', async () => {
  const { fetchImpl, calls } = fakeMeta();
  assert.deepEqual(await subscribeWhatsAppApp(KEYS, fetchImpl), { ok: true });
  assert.deepEqual(calls, ['POST /222/subscribed_apps']);
});
