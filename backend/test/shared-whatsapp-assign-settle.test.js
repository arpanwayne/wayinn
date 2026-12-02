// Wayinn's shared WhatsApp number, owner-side WhatsApp connect, templates created from code,
// assigning housekeeping / maintenance tasks to people from Setup, and settling a bill after checkout.
// Meta is never called: graph.facebook.com is answered by a fake fetch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { processOutbox } from '../src/lib/outbox.js';
import { TEMPLATES, templateCreateBody } from '../src/lib/messages.js';

let server, base, owner, frontdesk, admin;
const realFetch = globalThis.fetch;
const SHARED_SECRET = 'shared-app-secret';
const SHARED_PNID = '777000111';
const graph = { sent: [], created: [], existing: [] };
let settingsBefore;
let n = 0;
const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const addDays = (d, k) => new Date(new Date(`${d}T00:00:00Z`).getTime() + k * 864e5).toISOString().slice(0, 10);

async function call(method, path, body, token, headers = {}) {
  const res = await realFetch(base + path, {
    method, headers: { ...(body && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined || body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const txt = await res.text();
  let data; try { data = JSON.parse(txt); } catch { data = txt; }
  return { status: res.status, data };
}
const sharedWebhook = (messages) => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: SHARED_PNID }, messages } }] }] });
  const sig = `sha256=${crypto.createHmac('sha256', SHARED_SECRET).update(body).digest('hex')}`;
  return call('POST', '/api/webhooks/whatsapp/shared', body, null, { 'content-type': 'application/json', 'x-hub-signature-256': sig });
};
const textMsg = (from, body) => ({ from, id: `wamid.s${++n}${Date.now()}`, type: 'text', text: { body } });
const outbox = async (template) => (await pool.query(
  `SELECT recipient, status, via, error FROM notifications_outbox WHERE hotel_id = 1 AND template = $1 ORDER BY id`, [template])).rows;

before(async () => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => (await call('POST', '/api/auth/login', { email, password: 'Wayinn@123' })).data.token;
  owner = await login('owner@demo-hotel.in');
  frontdesk = await login('frontdesk@demo-hotel.in');
  admin = (await call('POST', '/api/platform/auth/login', { email: 'admin@wayinn.app', password: 'Wayinn@123' })).data.token;
  settingsBefore = (await pool.query('SELECT settings FROM hotels WHERE id = 1')).rows[0].settings;
  await pool.query(`DELETE FROM hotel_integrations WHERE hotel_id = 1`);
  await pool.query(`UPDATE platform_integrations SET whatsapp_phone_number_id = NULL, whatsapp_token = NULL, whatsapp_waba_id = NULL, whatsapp_verify_token = NULL, whatsapp_app_secret = NULL`);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  await pool.query(`UPDATE hotels SET settings = settings || $1::jsonb WHERE id = 1`, [JSON.stringify({
    notifications: { whatsapp: true },
    staff_contacts: [
      { name: 'Ramesh', phone: '90000 11111', team: 'housekeeping' },
      { name: 'Geeta', phone: '90000 33333', team: 'housekeeping' },
      { name: 'Sunil', phone: '90000 22222', team: 'maintenance' },
    ],
  })]);
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://graph.facebook.com/') && u.endsWith('/messages')) {
      graph.sent.push({ url: u, auth: opts.headers?.authorization, body: JSON.parse(opts.body) });
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out${graph.sent.length}` }] }), { status: 200 });
    }
    if (u.includes('/message_templates') && (opts.method || 'GET') === 'POST') {
      const b = JSON.parse(opts.body);
      graph.created.push(b);
      return new Response(JSON.stringify({ id: `t${graph.created.length}`, status: 'PENDING', category: 'UTILITY' }), { status: 200 });
    }
    if (u.includes('/message_templates')) {
      return new Response(JSON.stringify({ data: graph.existing }), { status: 200 });
    }
    return realFetch(url, opts);
  };
});

after(async () => {
  globalThis.fetch = realFetch;
  await pool.query(`DELETE FROM hotel_integrations WHERE hotel_id = 1`);
  await pool.query(`UPDATE platform_integrations SET whatsapp_phone_number_id = NULL, whatsapp_token = NULL, whatsapp_waba_id = NULL, whatsapp_verify_token = NULL, whatsapp_app_secret = NULL`);
  await pool.query(`UPDATE hotels SET settings = $1 WHERE id = 1`, [settingsBefore]);
  server.close();
  await pool.end();
});

test('every template keeps Meta rules: no variable at start or end, each used once and in order', () => {
  for (const [name, t] of Object.entries(TEMPLATES)) {
    const vars = [...t.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => +m[1]);
    assert.deepEqual(vars, vars.map((_, i) => i + 1), name);
    assert.ok(!/^\s*\{\{/.test(t.text) && !/\{\{\d+\}\}[\s.!]*$/.test(t.text), name);
    assert.equal(t.sample.length, vars.length, name);
    assert.equal(t.params({}).length, vars.length, name);
    const body = templateCreateBody(name, 'en');
    assert.equal(body.category, 'UTILITY');
    assert.deepEqual(body.components[0].example.body_text[0], t.sample);
  }
});

test('without any number nothing is sent; with the shared Wayinn number the hotel can message', async () => {
  let st = (await call('GET', '/api/hotel/integrations', null, owner)).data;
  assert.equal(st.whatsapp, false);

  // super admin sets up the shared number
  let res = await call('PUT', '/api/platform/whatsapp', { whatsapp_phone_number_id: SHARED_PNID, whatsapp_token: 'shared-token', whatsapp_waba_id: '1234567890',
    whatsapp_verify_token: 'shared-verify', whatsapp_app_secret: SHARED_SECRET }, admin);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ready, true);
  assert.match(res.data.whatsapp_token, /^••••/);
  res = await call('GET', '/api/platform/whatsapp', null, admin);
  assert.ok(res.data.hotels_using >= 1);
  assert.match(res.data.webhook_url, /\/api\/webhooks\/whatsapp\/shared$/);
  assert.equal((await call('PUT', '/api/platform/whatsapp', {}, owner)).status, 401);

  st = (await call('GET', '/api/hotel/integrations', null, owner)).data;
  assert.equal(st.whatsapp, true);
  assert.equal(st.whatsapp_via, 'shared');
  const list = (await call('GET', '/api/platform/hotels', null, admin)).data;
  assert.equal(list.find((h) => h.id === 1).whatsapp, 'shared');

  // a housekeeping task goes out on the shared number
  const room = (await pool.query(`SELECT id, number FROM rooms WHERE hotel_id = 1 ORDER BY number LIMIT 1`)).rows[0];
  await pool.query(`UPDATE hk_tasks SET status = 'cancelled' WHERE hotel_id = 1 AND status IN ('pending','in_progress')`);
  const t = await call('POST', '/api/housekeeping/tasks', { room_id: room.id, task_type: 'cleaning', priority: 'high' }, owner);
  assert.equal(t.status, 201);
  await processOutbox();
  const rows = await outbox('hk_task_alert_v2');
  assert.deepEqual(rows.map((r) => [r.recipient, r.status, r.via]), [['919000011111', 'sent', 'shared'], ['919000033333', 'sent', 'shared']]);
  assert.ok(graph.sent.every((m) => m.url.includes(`/${SHARED_PNID}/messages`) && m.auth === 'Bearer shared-token'));

  // a reply on the shared number reaches the hotel that messaged that person
  const r = await sharedWebhook([textMsg('919000033333', `DONE ${room.number}`)]);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.staff_command, 1);
  assert.equal((await pool.query(`SELECT status FROM hk_tasks WHERE id = $1`, [t.data.id])).rows[0].status, 'done');
  // someone the shared number never messaged is ignored
  assert.equal((await sharedWebhook([textMsg('919111122222', 'hello')])).data.result.unknown_sender, 1);
  // bad signature refused
  assert.equal((await call('POST', '/api/webhooks/whatsapp/shared', '{}', null, { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' })).status, 401);
  const v = await call('GET', '/api/webhooks/whatsapp/shared?hub.mode=subscribe&hub.verify_token=shared-verify&hub.challenge=77');
  assert.equal(v.data, 77);

  // the super admin can switch the shared number off for a hotel
  res = await call('PUT', '/api/platform/hotels/1/integrations', { use_shared_whatsapp: false }, admin);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.status.whatsapp, false);
  await call('POST', '/api/housekeeping/tasks', { room_id: room.id, task_type: 'inspection' }, owner);
  await processOutbox();
  const skipped = (await outbox('hk_task_alert_v2')).filter((x) => x.status === 'skipped');
  assert.equal(skipped.length, 2);
  assert.match(skipped[0].error, /not connected/);
  await call('PUT', '/api/platform/hotels/1/integrations', { use_shared_whatsapp: true }, admin);
});

test('templates are created from code on the shared account', async () => {
  graph.created.length = 0;
  graph.existing = [{ name: 'booking_confirmation', status: 'APPROVED', language: 'en' }];
  let res = await call('GET', '/api/platform/whatsapp/templates', null, admin);
  assert.equal(res.status, 200);
  assert.equal(res.data.find((x) => x.name === 'booking_confirmation').status, 'APPROVED');
  assert.equal(res.data.find((x) => x.name === 'hk_task_alert_v2').status, 'MISSING');
  res = await call('POST', '/api/platform/whatsapp/templates', null, admin);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(graph.created.length, Object.keys(TEMPLATES).length - 1);
  assert.ok(!graph.created.some((b) => b.name === 'booking_confirmation'));
  assert.equal(res.data.find((x) => x.name === 'hk_task_alert_v2').status, 'PENDING');
  // the hotel itself has no own number: its template button explains that
  assert.equal((await call('POST', '/api/platform/hotels/1/whatsapp/templates', null, admin)).status, 400);
});

test('the owner connects the hotel\'s own number in Setup; front desk cannot', async () => {
  assert.equal((await call('GET', '/api/hotel/whatsapp', null, frontdesk)).status, 403);
  let res = await call('PUT', '/api/hotel/whatsapp', { whatsapp_phone_number_id: 'abc' }, owner);
  assert.equal(res.status, 400);
  res = await call('PUT', '/api/hotel/whatsapp', { whatsapp_phone_number_id: '555000999', whatsapp_token: 'own-token', whatsapp_waba_id: '99887766' }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.whatsapp_token, '••••oken');
  assert.equal(res.data.status.whatsapp_via, 'own');
  assert.match(res.data.webhook_url, /\/api\/webhooks\/whatsapp\/1$/);

  graph.sent.length = 0;
  res = await call('POST', '/api/hotel/whatsapp/test', { to: '98123 45678' }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.via, 'own');
  assert.ok(graph.sent[0].url.includes('/555000999/messages'));

  graph.created.length = 0;
  graph.existing = [];
  res = await call('POST', '/api/hotel/whatsapp/templates', null, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(graph.created.length, Object.keys(TEMPLATES).length);

  // remove own number again: back on the shared one
  await call('PUT', '/api/hotel/whatsapp', { whatsapp_phone_number_id: '', whatsapp_token: '' }, owner);
  assert.equal((await call('GET', '/api/hotel/integrations', null, owner)).data.whatsapp_via, 'shared');
});

test('housekeeping tasks are assigned to the housekeeping people from Setup', async () => {
  const board = (await call('GET', '/api/housekeeping/board', null, owner)).data;
  assert.deepEqual(board.team, [{ name: 'Ramesh', phone: '919000011111' }, { name: 'Geeta', phone: '919000033333' }]);
  assert.equal(board.staff, undefined); // owner / front desk logins are no longer offered

  const room = (await pool.query(`SELECT id, number FROM rooms WHERE hotel_id = 1 ORDER BY number OFFSET 1 LIMIT 1`)).rows[0];
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  // created already assigned: only Geeta is messaged
  let t = await call('POST', '/api/housekeeping/tasks', { room_id: room.id, task_type: 'cleaning', assignee_phone: '9000033333' }, frontdesk);
  assert.equal(t.status, 201, JSON.stringify(t.data));
  assert.equal(t.data.assignee_name, 'Geeta');
  assert.deepEqual((await outbox('hk_task_alert_v2')).map((x) => x.recipient), ['919000033333']);

  // a number that is not in the team is refused
  assert.equal((await call('PATCH', `/api/housekeeping/tasks/${t.data.id}`, { action: 'assign', assignee_phone: '9876500000' }, owner)).status, 400);
  // reassign to Ramesh: he gets the alert, and the board shows his name
  let res = await call('PATCH', `/api/housekeeping/tasks/${t.data.id}`, { action: 'assign', assignee_phone: '919000011111' }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.alerted, 1);
  assert.deepEqual((await outbox('hk_task_alert_v2')).map((x) => x.recipient), ['919000033333', '919000011111']);
  const row = (await call('GET', '/api/housekeeping/board', null, owner)).data.tasks.find((x) => x.id === t.data.id);
  assert.equal(row.assigned_name, 'Ramesh');
  // saving the same person again sends nothing new
  await call('PATCH', `/api/housekeeping/tasks/${t.data.id}`, { action: 'update', priority: 'urgent', assignee_phone: '919000011111' }, owner);
  assert.equal((await outbox('hk_task_alert_v2')).length, 2);
  // unassign
  res = await call('PATCH', `/api/housekeeping/tasks/${t.data.id}`, { action: 'assign', assignee_phone: null }, owner);
  assert.equal(res.data.assignee_name, null);
});

test('maintenance requests are assigned to maintenance people from Setup', async () => {
  const team = (await call('GET', '/api/maintenance/team', null, owner)).data;
  assert.deepEqual(team, [{ name: 'Sunil', phone: '919000022222' }]);
  const m = await call('POST', '/api/maintenance', { title: 'Lobby light', priority: 'low' }, frontdesk);
  assert.equal(m.status, 201);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1 AND template = 'maintenance_alert_v2'`);
  const res = await call('PATCH', `/api/maintenance/${m.data.id}`, { assignee_phone: '9000022222' }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.assignee_name, 'Sunil');
  assert.deepEqual((await outbox('maintenance_alert_v2')).map((x) => x.recipient), ['919000022222']);
  assert.equal((await call('PATCH', `/api/maintenance/${m.data.id}`, { assignee_phone: '919000011111' }, owner)).status, 400);
});

test('a guest who left without paying: record the payment and close the bill in one step', async () => {
  const rooms = (await call('GET', '/api/rooms', null, owner)).data;
  const room = rooms.filter((r) => r.status === 'available' || !r.status).pop() || rooms.pop();
  await pool.query(`UPDATE rooms SET hk_status = 'ready' WHERE id = $1`, [room.id]);
  let res = await call('POST', '/api/bookings', {
    guest: { full_name: 'Late Payer', phone: '9811100000', id_type: 'Aadhaar', id_number: '1111 2222 3333' }, source: 'walk_in',
    stays: [{ room_type_id: room.room_type_id, room_id: room.id, check_in_date: today, check_out_date: addDays(today, 1), adults: 1 }],
  }, owner);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const stay = res.data.stays[0];
  await call('PUT', `/api/guests/${res.data.guest_id}`, { id_type: 'Aadhaar', id_number: '1111 2222 3333' }, owner);
  res = await call('POST', `/api/stays/${stay.id}/checkin`, {}, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));

  // still in the room: payment is taken but the bill stays open
  res = await call('POST', `/api/folios/${stay.folio_id}/settle`, { method: 'cash' }, frontdesk);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.closed, false);
  await call('POST', `/api/folios/${stay.folio_id}/charges`, { description: 'Minibar', unit_price_paise: 50000 }, owner);

  // owner lets the guest leave with a balance
  res = await call('POST', `/api/stays/${stay.id}/checkout`, { allow_balance: true }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  let folio = (await call('GET', `/api/folios/${stay.folio_id}`, null, owner)).data;
  assert.equal(folio.status, 'open');
  assert.ok(folio.totals.balance_paise > 0);
  const due = folio.totals.balance_paise;

  // the guest pays the owner on UPI a few days later
  res = await call('POST', `/api/folios/${stay.folio_id}/settle`, { method: 'upi', reference: 'UPI-LATE-1' }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.closed, true);
  assert.ok(res.data.invoice_no);
  assert.equal(res.data.payment.amount_paise, due);
  folio = (await call('GET', `/api/folios/${stay.folio_id}`, null, owner)).data;
  assert.equal(folio.status, 'closed');
  assert.equal(folio.totals.balance_paise, 0);
  assert.equal((await call('POST', `/api/folios/${stay.folio_id}/settle`, { method: 'cash' }, owner)).status, 409);
});

test('background jobs start without crashing (outbox, Rate Guard, night audit)', async () => {
  const { startJobs } = await import('../src/lib/jobs.js');
  const si = globalThis.setInterval, st = globalThis.setTimeout;
  const timers = [];
  globalThis.setInterval = (fn, ms) => { timers.push(ms); return 0; };
  globalThis.setTimeout = (fn, ms) => { timers.push(ms); return 0; };
  const env = { ...process.env };
  try {
    delete process.env.RUN_JOBS; delete process.env.OUTBOX_IN_API;
    assert.doesNotThrow(() => startJobs());
    assert.ok(timers.length >= 5);
  } finally {
    globalThis.setInterval = si; globalThis.setTimeout = st;
    process.env = env;
  }
});
