// Owner on WhatsApp: live alerts, morning / day-end summaries, and commands from the owner's phone.
// Meta is never called: graph.facebook.com is answered by a fake fetch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { hotelToday, addDays } from '../src/lib/dates.js';
import { renderText, TEMPLATES, templateCreateBody } from '../src/lib/messages.js';
import { ownerAlertsTick, ownerSummaryTick, parseOwnerCommand, hotelClock } from '../src/lib/owner.js';

const today = hotelToday('Asia/Kolkata');
const OWNER = '919814022222';
const SECRET = 'owner-app-secret';
const PNID = '555000222';
const tok = {};
const sentText = [];
const realFetch = globalThis.fetch;
let server, base, settingsBefore, n = 0;

async function call(method, path, body, token, headers = {}) {
  const res = await realFetch(base + path, {
    method, headers: { ...(body !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const t = await res.text();
  let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: res.status, data };
}
const login = async (who) => (await call('POST', '/api/auth/login', { email: `${who}@demo-hotel.in`, password: 'Wayinn@123' })).data.token;
const say = (from, text) => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: PNID }, messages: [{ from, id: `wamid.owner${++n}${Date.now()}`, type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  return call('POST', '/api/webhooks/whatsapp/1', body, null, { 'content-type': 'application/json', 'x-hub-signature-256': sig });
};
const ownerMsgs = async () => (await pool.query(
  `SELECT * FROM notifications_outbox WHERE hotel_id = 1 AND recipient = $1 ORDER BY id`, [OWNER])).rows;
/** A room that is clean and free today → tomorrow. */
async function freeRoom() {
  return (await pool.query(
    `SELECT r.id, r.number, r.room_type_id FROM rooms r WHERE r.hotel_id = 1 AND r.active AND r.hk_status IN ('ready','inspected')
        AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.room_id = r.id AND s.status IN ('reserved','checked_in') AND s.check_in_date <= $1 AND s.check_out_date > $1)
      ORDER BY r.number DESC LIMIT 1`, [today])).rows[0];
}

before(async () => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  for (const who of ['owner', 'frontdesk']) tok[who] = await login(who);
  settingsBefore = (await pool.query('SELECT settings FROM hotels WHERE id = 1')).rows[0].settings;
  await pool.query(`DELETE FROM hotel_integrations WHERE hotel_id = 1`);
  await pool.query(`INSERT INTO hotel_integrations (hotel_id, whatsapp_phone_number_id, whatsapp_token, whatsapp_verify_token, whatsapp_app_secret) VALUES (1,$1,'tok','v',$2)`, [PNID, SECRET]);
  await pool.query(`DELETE FROM owner_alert_log WHERE hotel_id = 1`);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1 AND recipient = $1`, [OWNER]);
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).startsWith('https://graph.facebook.com/')) {
      sentText.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.out' }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
});

after(async () => {
  globalThis.fetch = realFetch;
  await pool.query(`DELETE FROM hotel_integrations WHERE hotel_id = 1`);
  await pool.query(`UPDATE hotels SET settings = $1 WHERE id = 1`, [settingsBefore]);
  server.close();
  await pool.end();
});

test('owner templates follow Meta rules', () => {
  for (const [name, t] of Object.entries(TEMPLATES).filter(([k]) => k.startsWith('owner_'))) {
    const nums = [...t.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
    assert.deepEqual(nums, nums.map((_, i) => i + 1), `${name}: placeholders in order, each once`);
    assert.equal(t.sample.length, nums.length, `${name}: one sample per placeholder`);
    assert.ok(!/^\{\{/.test(t.text) && !/\}\}$/.test(t.text), `${name}: may not start or end with a placeholder`);
    assert.equal(templateCreateBody(name).category, 'UTILITY');
  }
});

test('owner settings: numbers are checked and saved; alerts start when numbers are added', async () => {
  let res = await call('PUT', '/api/hotel', { settings: { owner_alerts: { phones: ['not a phone'] } } }, tok.owner);
  assert.equal(res.status, 400);
  res = await call('PUT', '/api/hotel', { settings: { owner_alerts: { phones: ['98140 22222', '+91 98140-22222'], events: { refund: false } } } }, tok.owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const o = res.data.settings.owner_alerts;
  assert.deepEqual(o.phones, [OWNER]);
  assert.equal(o.morning_time, '08:00');
  assert.equal(o.night_time, '22:00');
  assert.ok(o.enabled_at);
  assert.equal((await call('PUT', '/api/hotel', { settings: { owner_alerts: { phones: [OWNER], night_time: '25:00' } } }, tok.owner)).status, 400);
});

test('booking, check-in, payment, big discount, checkout and urgent maintenance each alert the owner once', async () => {
  const r = await freeRoom();
  assert.ok(r, 'a free room for the test');
  let res = await call('POST', '/api/bookings', {
    guest: { full_name: 'Owner Alert Guest', phone: '9000033333', id_type: 'Aadhaar', id_number: '1234 5678 9012' }, source: 'walk_in', check_in_now: true,
    deposit: { method: 'upi', amount_paise: 100000 },
    stays: [{ room_type_id: r.room_type_id, room_id: r.id, check_in_date: today, check_out_date: addDays(today, 1) }],
  }, tok.frontdesk);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const stay = res.data.stays[0];
  res = await call('POST', `/api/folios/${stay.folio_id}/payments`, { kind: 'payment', method: 'cash', amount_paise: 50000 }, tok.frontdesk);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  res = await call('POST', `/api/folios/${stay.folio_id}/discount`, { reason: 'Regular guest', percent: 30, apply_to: 'room' }, tok.owner);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  res = await call('POST', `/api/folios/${stay.folio_id}/discount`, { reason: 'Small', percent: 2, apply_to: 'room' }, tok.owner);
  assert.equal(res.status, 201);
  res = await call('POST', '/api/maintenance', { room_id: r.id, title: 'Water leak', priority: 'urgent' }, tok.frontdesk);
  assert.equal(res.status, 201);
  const maintId = res.data.id;
  res = await call('POST', `/api/stays/${stay.id}/checkout`, { allow_balance: true }, tok.owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));

  await ownerAlertsTick();
  const msgs = await ownerMsgs();
  const by = (t) => msgs.filter((m) => m.template === t);
  assert.equal(by('owner_new_booking').length, 1);
  assert.equal(by('owner_checkin_alert').length, 1);
  assert.equal(by('owner_payment_alert').length, 1, 'the cash payment (the deposit is shown in the booking alert)');
  assert.equal(by('owner_checkout_alert').length, 1);
  const attention = by('owner_attention_alert').map((m) => m.payload.what);
  assert.equal(attention.filter((w) => /discount/.test(w)).length, 1, 'only the big discount');
  assert.ok(attention.some((w) => w.includes(`#${maintId}`) && /Urgent/.test(w)));

  const nb = by('owner_new_booking')[0].payload;
  assert.equal(nb.guest, 'Owner Alert Guest');
  assert.equal(nb.advance, 'Rs. 1,000 received');
  assert.equal(nb.source, 'Front desk (walk-in)');
  assert.match(nb.dates, /1 night\)/);
  assert.equal(by('owner_checkin_alert')[0].payload.room, r.number);
  assert.equal(by('owner_payment_alert')[0].payload.method, 'Cash');
  for (const m of msgs) {
    const text = renderText(m.template, m.payload);
    assert.ok(text && !/undefined|NaN|null/.test(text), `${m.template}: ${text}`);
    assert.equal(m.channel, 'whatsapp');
    assert.equal(m.audience, 'staff');
  }

  // Nothing is sent twice
  await ownerAlertsTick();
  assert.equal((await ownerMsgs()).length, msgs.length);
});

test('a switched-off alert is not sent; refunds were switched off above', async () => {
  const before = (await ownerMsgs()).length;
  const f = (await pool.query(`SELECT f.id FROM folios f JOIN stays s ON s.id = f.stay_id JOIN guests g ON g.id = s.guest_id WHERE g.full_name = 'Owner Alert Guest'`)).rows[0];
  const res = await call('POST', `/api/folios/${f.id}/payments`, { kind: 'refund', method: 'cash', amount_paise: 1000, notes: 'test refund' }, tok.owner);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  await ownerAlertsTick();
  assert.equal((await ownerMsgs()).length, before);
  assert.equal((await pool.query(`SELECT queued FROM owner_alert_log WHERE hotel_id = 1 ORDER BY created_at DESC LIMIT 1`)).rows[0].queued, 0);
});

test('morning and day-end summaries go out once a day at the set time', async () => {
  const now = new Date();
  const clock = hotelClock('Asia/Kolkata', now);
  await call('PUT', '/api/hotel', { settings: { owner_alerts: { phones: [OWNER], events: { refund: false }, morning_time: clock, night_time: clock } } }, tok.owner);
  await pool.query(`DELETE FROM owner_alert_log WHERE hotel_id = 1 AND key LIKE 'summary:%'`);
  assert.equal(await ownerSummaryTick(now), 2);
  assert.equal(await ownerSummaryTick(now), 0, 'not twice the same day');
  const msgs = await ownerMsgs();
  const morning = msgs.find((m) => m.template === 'owner_morning_summary');
  const night = msgs.find((m) => m.template === 'owner_night_summary');
  assert.ok(morning && night);
  for (const m of [morning, night]) assert.ok(!/undefined|NaN/.test(renderText(m.template, m.payload)), renderText(m.template, m.payload));
  assert.match(night.payload.occupancy, /%/);

  // Too early → nothing
  await pool.query(`DELETE FROM owner_alert_log WHERE hotel_id = 1 AND key LIKE 'summary:%'`);
  assert.equal(await ownerSummaryTick(new Date(now.getTime() - 5 * 60000)), 0);
  // Test button
  const res = await call('POST', '/api/hotel/owner-alerts/test', { kind: 'night' }, tok.owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.queued, 1);
});

test('owner commands get an instant reply; other numbers get nothing', async () => {
  assert.equal(parseOwnerCommand(' status '), 'STATUS');
  assert.equal(parseOwnerCommand('Rooms?'), 'ROOMS');
  assert.equal(parseOwnerCommand('please send the status of everything'), null);
  const checks = { STATUS: /Rooms:.*occupied/, ROOMS: /Vacant, ready/, HK: /housekeeping/i, MAINT: /Water leak/, KITCHEN: /Orders today/, TODAY: /Owner Alert Guest/, CASH: /Collected today/, HELP: /ROOMS/ };
  for (const [cmd, re] of Object.entries(checks)) {
    sentText.length = 0;
    const res = await say(OWNER, cmd.toLowerCase());
    assert.equal(res.status, 200);
    assert.equal(res.data.result.owner_command, 1, cmd);
    const body = sentText.at(-1)?.text?.body || '';
    assert.equal(sentText.at(-1).to, OWNER);
    assert.match(body, re, `${cmd}:\n${body}`);
    assert.ok(!/undefined|NaN|\[object/.test(body), `${cmd}:\n${body}`);
  }
  sentText.length = 0;
  const stranger = await say('919555511111', 'STATUS');
  assert.equal(stranger.data.result.owner_command, undefined);
  assert.equal(sentText.length, 0);
  // Commands can be switched off
  await call('PUT', '/api/hotel', { settings: { owner_alerts: { phones: [OWNER], commands: false } } }, tok.owner);
  assert.equal((await say(OWNER, 'STATUS')).data.result.owner_command, undefined);
});
