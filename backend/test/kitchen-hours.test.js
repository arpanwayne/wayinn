// Kitchen timings (7 Dec 2026): set in Setup → Hotel & tax. Guest QR food orders are refused while the
// kitchen is closed; the guest portal shows the timings. Run after `npm run migrate && npm run seed`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { hotelToday, addDays } from '../src/lib/dates.js';
import { kitchenStatus } from '../src/lib/kitchen.js';
import { hotelClock } from '../src/lib/owner.js';

let server, base, owner, frontdesk, settingsBefore;
const today = hotelToday('Asia/Kolkata');

async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const login = async (email) => (await call('POST', '/api/auth/login', { email, password: 'Wayinn@123' })).data.token;
const hhmm = (min) => { const m = ((min % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const nowMin = () => { const t = hotelClock('Asia/Kolkata'); return Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)); };

before(async () => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  owner = await login('owner@demo-hotel.in');
  frontdesk = await login('frontdesk@demo-hotel.in');
  settingsBefore = (await pool.query('SELECT settings FROM hotels WHERE id = 1')).rows[0].settings;
  await pool.query(`UPDATE stays SET status = 'cancelled' WHERE hotel_id = 1 AND status IN ('reserved','checked_in','tentative')`);
  await pool.query(`UPDATE orders SET status = 'cancelled' WHERE hotel_id = 1 AND status <> 'cancelled'`);
  await pool.query(`UPDATE rooms SET hk_status = 'ready' WHERE hotel_id = 1`);
});
after(async () => {
  await pool.query('UPDATE hotels SET settings = $1 WHERE id = 1', [settingsBefore]);
  server.close(); await pool.end();
});

test('kitchenStatus: day timings, late-night timings across midnight, and no timings', () => {
  const at = (h, m) => new Date(Date.UTC(2026, 11, 7, h, m) - 330 * 60 * 1000); // IST clock time
  const day = { timezone: 'Asia/Kolkata', settings: { kitchen_hours: { open: '07:00', close: '23:00' } } };
  assert.equal(kitchenStatus(day, at(6, 59)).open, false);
  assert.equal(kitchenStatus(day, at(7, 0)).open, true);
  assert.equal(kitchenStatus(day, at(22, 59)).open, true);
  assert.equal(kitchenStatus(day, at(23, 0)).open, false);
  const late = { timezone: 'Asia/Kolkata', settings: { kitchen_hours: { open: '18:00', close: '02:00' } } };
  assert.equal(kitchenStatus(late, at(1, 30)).open, true);
  assert.equal(kitchenStatus(late, at(12, 0)).open, false);
  assert.equal(kitchenStatus(late, at(19, 0)).open, true);
  assert.deepEqual(kitchenStatus({ timezone: 'Asia/Kolkata', settings: {} }), { open: true, open_time: null, close_time: null });
});

test('owner sets kitchen timings; guest QR orders only while the kitchen is open', async () => {
  // Bad timings are refused
  let res = await call('PUT', '/api/hotel', { settings: { kitchen_hours: { open: '10:00', close: '10:00' } } }, owner);
  assert.equal(res.status, 400);
  res = await call('PUT', '/api/hotel', { settings: { kitchen_hours: { open: '7am', close: '23:00' } } }, owner);
  assert.equal(res.status, 400);
  // Front desk cannot change Setup
  res = await call('PUT', '/api/hotel', { settings: { kitchen_hours: { open: '07:00', close: '23:00' } } }, frontdesk);
  assert.equal(res.status, 403);

  // Check a guest in so the room QR can order
  const rooms = (await call('GET', '/api/rooms', null, frontdesk)).data;
  const room = rooms.find((r) => r.number === '101');
  res = await call('POST', '/api/bookings', {
    guest: { full_name: 'Kitchen Test', phone: '+919811100011', id_type: 'Aadhaar', id_number: '1111 2222 3333' }, source: 'walk_in',
    stays: [{ room_type_id: room.room_type_id, room_id: room.id, check_in_date: today, check_out_date: addDays(today, 1), adults: 1 }],
  }, frontdesk);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  await call('PUT', `/api/guests/${res.data.guest_id}`, { id_type: 'Aadhaar', id_number: '1111 2222 3333' }, owner);
  res = await call('POST', `/api/stays/${res.data.stays[0].id}/checkin`, {}, frontdesk);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const token = (await pool.query('SELECT qr_token FROM rooms WHERE id = $1', [room.id])).rows[0].qr_token;
  const item = (await pool.query(`SELECT id FROM menu_items WHERE hotel_id = 1 AND show_on_qr AND available AND variants = '[]'::jsonb LIMIT 1`)).rows[0];
  assert.ok(item, 'seed has a QR menu item');
  const order = { items: [{ menu_item_id: item.id, quantity: 1 }] };

  // Kitchen closed right now (opens in 2 hours)
  const n = nowMin();
  const closed = { open: hhmm(n + 120), close: hhmm(n + 180) };
  res = await call('PUT', '/api/hotel', { settings: { kitchen_hours: closed } }, owner);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual((await call('GET', '/api/hotel', null, owner)).data.settings.kitchen_hours, closed);
  res = await call('GET', `/api/portal/${token}`);
  assert.deepEqual(res.data.kitchen, { open: false, open_time: closed.open, close_time: closed.close });
  res = await call('POST', `/api/portal/${token}/orders`, order);
  assert.equal(res.status, 409);
  assert.match(res.data.error, /kitchen is closed/i);

  // Kitchen open right now
  const open = { open: hhmm(n - 60), close: hhmm(n + 60) };
  await call('PUT', '/api/hotel', { settings: { kitchen_hours: open } }, owner);
  res = await call('GET', `/api/portal/${token}`);
  assert.equal(res.data.kitchen.open, true);
  res = await call('POST', `/api/portal/${token}/orders`, order);
  assert.equal(res.status, 201, JSON.stringify(res.data));

  // Cleared → open all day
  res = await call('PUT', '/api/hotel', { settings: { kitchen_hours: null } }, owner);
  assert.equal(res.status, 200);
  res = await call('GET', `/api/portal/${token}`);
  assert.deepEqual(res.data.kitchen, { open: true, open_time: null, close_time: null });
});
