// Fixes for the issues found in testing on 2 Dec 2026:
//  1. owner commands on the shared number got no reply when Wayinn had not messaged the owner yet
//  2. a room's housekeeping task showed twice (checkout clean + another cleaning request for the same room)
//  3. after checkout, the housekeeping team (team numbers in Setup) got no cleaning message
//  5. an advance taken with a booking did not send the guest "deposit_received"
// Meta is never called: graph.facebook.com is answered by a fake fetch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { computeAlerts } from '../src/routes/reports.js';

let server, base, owner, frontdesk, settingsBefore, n = 0;
const realFetch = globalThis.fetch;
const SECRET = 'fix-shared-secret';
const PNID = '888000333';
const OWNER_PHONE = '919814077777';
const sent = [];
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
const shared = (from, text) => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: PNID }, messages: [{ from, id: `wamid.fix${++n}${Date.now()}`, type: 'text', text: { body: text } }] } }] }] });
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  return call('POST', '/api/webhooks/whatsapp/shared', body, null, { 'content-type': 'application/json', 'x-hub-signature-256': sig });
};
async function freeRoom(exclude = []) {
  return (await pool.query(
    `SELECT r.id, r.number, r.room_type_id FROM rooms r WHERE r.hotel_id = 1 AND r.active AND r.hk_status IN ('ready','inspected')
        AND NOT (r.id = ANY($2::bigint[]))
        AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.room_id = r.id AND s.status IN ('reserved','checked_in') AND s.check_out_date > $1)
        AND NOT EXISTS (SELECT 1 FROM hk_tasks t WHERE t.room_id = r.id AND t.status IN ('pending','in_progress'))
      ORDER BY r.number LIMIT 1`, [today, exclude])).rows[0];
}
async function walkInAndCheckout(name, phone) {
  const r = await freeRoom();
  assert.ok(r, 'a free room');
  let res = await call('POST', '/api/bookings', {
    guest: { full_name: name, phone, id_type: 'Aadhaar', id_number: '1234 5678 9012' }, source: 'walk_in', check_in_now: true,
    stays: [{ room_type_id: r.room_type_id, room_id: r.id, check_in_date: today, check_out_date: addDays(today, 1) }],
  }, frontdesk);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const stayId = res.data.stays[0].id;
  res = await call('POST', `/api/stays/${stayId}/checkout`, { allow_balance: true }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return { room: r, checkout: res.data };
}

before(async () => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => (await call('POST', '/api/auth/login', { email, password: 'Wayinn@123' })).data.token;
  owner = await login('owner@demo-hotel.in');
  frontdesk = await login('frontdesk@demo-hotel.in');
  settingsBefore = (await pool.query('SELECT settings FROM hotels WHERE id = 1')).rows[0].settings;
  await pool.query(`DELETE FROM hotel_integrations WHERE hotel_id = 1`);
  await pool.query(`INSERT INTO platform_integrations (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  await pool.query(`UPDATE platform_integrations SET whatsapp_phone_number_id = $1, whatsapp_token = 'shared-token', whatsapp_verify_token = 'v', whatsapp_app_secret = $2 WHERE id = 1`, [PNID, SECRET]);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  await pool.query(`UPDATE hotels SET settings = settings || $1::jsonb WHERE id = 1`, [JSON.stringify({
    notifications: { whatsapp: true },
    owner_alerts: { phones: ['98140 77777'], enabled_at: new Date().toISOString() },
    staff_alert_phones: [],
    staff_contacts: [{ name: 'Ramesh', phone: '90000 44444', team: 'housekeeping' }, { name: 'Sunil', phone: '90000 55555', team: 'maintenance' }],
  })]);
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://graph.facebook.com/') && u.endsWith('/messages')) {
      sent.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out${sent.length}` }] }), { status: 200 });
    }
    return realFetch(url, opts);
  };
});

after(async () => {
  globalThis.fetch = realFetch;
  await pool.query(`UPDATE platform_integrations SET whatsapp_phone_number_id = NULL, whatsapp_token = NULL, whatsapp_verify_token = NULL, whatsapp_app_secret = NULL WHERE id = 1`);
  await pool.query(`UPDATE hotels SET settings = $1 WHERE id = 1`, [settingsBefore]);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  server.close();
  await pool.end();
});

test('1. owner gets a reply on the shared number even before Wayinn ever messaged them', async () => {
  const before = (await pool.query(`SELECT count(*)::int AS n FROM notifications_outbox WHERE right(recipient,10) = right($1,10)`, [OWNER_PHONE])).rows[0].n;
  assert.equal(before, 0, 'no earlier message to the owner');
  const res = await shared(OWNER_PHONE, 'status');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.result.owner_command, 1, JSON.stringify(res.data.result));
  const reply = sent.find((m) => m.to === OWNER_PHONE && m.type === 'text');
  assert.ok(reply, 'a reply was sent');
  assert.match(reply.text.body, /Rooms:/);
  // A stranger still gets nothing.
  const stranger = await shared('919999900000', 'STATUS');
  assert.equal(stranger.data.result.unknown_sender, 1);
});

test('2 + 3. checkout: one cleaning task per room, and the housekeeping team gets "Reply DONE"', async () => {
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  const { room, checkout } = await walkInAndCheckout('Checkout Test Guest', '9000066666');
  assert.equal(checkout.staff_alerted, 1);
  const hk = (await pool.query(`SELECT * FROM notifications_outbox WHERE hotel_id = 1 AND template = 'hk_task_alert_v2'`)).rows;
  assert.equal(hk.length, 1);
  assert.equal(hk[0].recipient, '919000044444');
  assert.equal(hk[0].payload.room, room.number);

  // Front desk asks for the same room to be cleaned again: the open checkout task is updated, not duplicated.
  const res = await call('POST', '/api/housekeeping/tasks', { room_id: room.id, task_type: 'cleaning', priority: 'urgent', notes: 'VIP arriving' }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.merged, true);
  const open = (await pool.query(`SELECT * FROM hk_tasks WHERE room_id = $1 AND status IN ('pending','in_progress')`, [room.id])).rows;
  assert.equal(open.length, 1);
  assert.equal(open[0].priority, 'urgent');
  assert.match(open[0].notes, /VIP arriving/);

  // Even old duplicate rows show once in the alerts list (day-end report).
  await pool.query(`INSERT INTO hk_tasks (hotel_id, room_id, task_type, priority, trigger, created_at) VALUES (1,$1,'request','normal','manual', now() - interval '5 hours')`, [room.id]);
  await pool.query(`UPDATE hk_tasks SET created_at = now() - interval '5 hours' WHERE room_id = $1 AND status IN ('pending','in_progress')`, [room.id]);
  const hotel = (await pool.query('SELECT * FROM hotels WHERE id = 1')).rows[0];
  const alerts = await computeAlerts({ hotel, hotelId: 1, perms: new Set(['reports.view', 'reports.financial']) });
  const forRoom = alerts.filter((a) => a.type === 'hk_overdue' && new RegExp(`room ${room.number}\\b`).test(a.message));
  assert.equal(forRoom.length, 1, JSON.stringify(forRoom));
  await pool.query(`UPDATE hk_tasks SET status = 'done' WHERE room_id = $1 AND status IN ('pending','in_progress')`, [room.id]);
  await pool.query(`UPDATE rooms SET hk_status = 'ready' WHERE id = $1`, [room.id]);
});

test('5. advance with the booking (and a later deposit) sends the guest deposit_received', async () => {
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  const r = await freeRoom();
  let res = await call('POST', '/api/bookings', {
    guest: { full_name: 'Advance Guest', phone: '9000077777' }, source: 'phone',
    stays: [{ room_type_id: r.room_type_id, room_id: r.id, check_in_date: addDays(today, 3), check_out_date: addDays(today, 4) }],
    deposit: { amount_paise: 150000, method: 'upi', reference: 'UPI123' },
  }, frontdesk);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  let msgs = (await pool.query(`SELECT * FROM notifications_outbox WHERE hotel_id = 1 AND template = 'deposit_received'`)).rows;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].recipient, '919000077777');
  assert.equal(Number(msgs[0].payload.amount_paise), 150000);
  assert.equal(msgs[0].payload.ref, res.data.ref);

  const folioId = (await pool.query(`SELECT id FROM folios WHERE booking_id = $1 LIMIT 1`, [res.data.id])).rows[0].id;
  const pay = await call('POST', `/api/folios/${folioId}/payments`, { kind: 'deposit', method: 'cash', amount_paise: 50000 }, frontdesk);
  assert.equal(pay.status, 201, JSON.stringify(pay.data));
  msgs = (await pool.query(`SELECT * FROM notifications_outbox WHERE hotel_id = 1 AND template = 'deposit_received' ORDER BY id`)).rows;
  assert.equal(msgs.length, 2);
  assert.equal(Number(msgs[1].payload.amount_paise), 50000);
  await call('POST', `/api/bookings/${res.data.id}/cancel`, { reason: 'test cleanup' }, owner);
});
