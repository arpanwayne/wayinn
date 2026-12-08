// OTA rates by hand (free, no channel manager): a rate change in Wayinn becomes a to-do per "manual" site,
// the owner gets one WhatsApp, the hotel ticks each one done. Watch-only sites never get to-dos.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { hotelToday, addDays } from '../src/lib/dates.js';
import { setCalendar } from '../src/lib/rates.js';
import { TEMPLATES } from '../src/lib/messages.js';
import { manualTick, refreshHotel, taskText } from '../src/lib/otasync/manual.js';
import { parseOwnerCommand, ownerCommandText } from '../src/lib/owner.js';

const OWNER_WA = '919811122288';
const today = hotelToday('Asia/Kolkata');
let server, base, platformTok, settingsBefore;
const tok = {};
const db = { one: async (q, p) => (await pool.query(q, p)).rows[0], many: async (q, p) => (await pool.query(q, p)).rows, query: (q, p) => pool.query(q, p) };

async function call(method, path, body, token) {
  const res = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const hotel = async () => (await pool.query('SELECT * FROM hotels WHERE id = 1')).rows[0];
const login = async (email) => (await call('POST', '/api/auth/login', { email, password: 'Wayinn@123' })).data.token;
const open = async () => (await pool.query(`SELECT * FROM ota_update_tasks WHERE hotel_id = 1 AND status = 'open' ORDER BY channel, id`)).rows;
const todoMsgs = async () => (await pool.query(`SELECT * FROM notifications_outbox WHERE hotel_id = 1 AND template = 'ota_update_todo' ORDER BY id`)).rows;

async function reset() {
  for (const t of ['ota_update_tasks', 'ota_manual_state', 'ota_channels', 'ota_sync', 'rate_changes', 'rate_calendar', 'rate_guard_config']) {
    await pool.query(`DELETE FROM ${t} WHERE hotel_id = 1`);
  }
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
}

before(async () => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  tok.owner = await login('owner@demo-hotel.in');
  tok.frontdesk = await login('frontdesk@demo-hotel.in');
  platformTok = (await call('POST', '/api/platform/auth/login', { email: 'admin@wayinn.app', password: 'Wayinn@123' })).data.token;
  settingsBefore = (await hotel()).settings;
  await reset();
  await call('PATCH', '/api/platform/hotels/1/addons', { rate_guard: true }, platformTok);
  await pool.query(`INSERT INTO rate_guard_config (hotel_id, alert_phones) VALUES (1, $1)`, [[OWNER_WA]]);
});

after(async () => {
  await reset();
  await pool.query('UPDATE hotels SET settings = $1 WHERE id = 1', [JSON.stringify(settingsBefore)]);
  server.close(); await pool.end();
});

test('template, owner command and to-do text', () => {
  const t = TEMPLATES.ota_update_todo;
  assert.ok(!/^\{\{/.test(t.text) && !/\}\}\.?$/.test(t.text.trim()));
  const nums = [...t.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  assert.deepEqual(nums, [1, 2, 3]);
  assert.equal(t.params({ hotel: 'H', count: 3, sites: 'MakeMyTrip' }).length, 3);
  assert.equal(parseOwnerCommand('ota'), 'OTA');
  assert.equal(parseOwnerCommand('Rates'), 'OTA');
  assert.equal(taskText({ room_name: 'Deluxe', date_from: '2027-01-12', date_to: '2027-01-14', rate_paise: 249900, min_stay: 2, stop_sell: false }),
    'Deluxe 12 Jan - 14 Jan Rs. 2,499 (min 2 nights)');
  assert.equal(taskText({ room_name: 'Suite', date_from: '2027-01-12', date_to: '2027-01-12', rate_paise: 1, min_stay: 1, stop_sell: true }),
    'Suite 12 Jan CLOSE (stop-sell)');
});

test('sites: manual with an https extranet link; the first save only records today\'s rates (no to-dos)', async () => {
  assert.equal((await call('PUT', '/api/ota-sync/channels', [{ channel: 'makemytrip', name: 'MakeMyTrip', mode: 'manual' }], tok.frontdesk)).status, 403);
  const bad = await call('PUT', '/api/ota-sync/channels', [{ channel: 'makemytrip', name: 'MakeMyTrip', mode: 'manual', extranet_url: 'http://in.goibibo.com' }], tok.owner);
  assert.equal(bad.status, 400);
  const saved = await call('PUT', '/api/ota-sync/channels', [
    { channel: 'makemytrip', name: 'MakeMyTrip', mode: 'manual', extranet_url: 'https://in.goibibo.com/accounts/login/?next=/extranet/' },
    { channel: 'booking_com', name: 'Booking.com', mode: 'manual', extranet_url: 'https://admin.booking.com' },
    { channel: 'oyo', name: 'OYO', mode: 'manual' }], tok.owner);
  assert.equal(saved.status, 200);
  assert.equal(saved.data.find((c) => c.channel === 'oyo').mode, 'watch', 'OYO is always watch only');
  assert.equal((await open()).length, 0);
  const state = await db.one(`SELECT count(DISTINCT channel)::int AS sites, count(*)::int AS n FROM ota_manual_state WHERE hotel_id = 1`);
  assert.equal(state.sites, 2, 'baseline for the two manual sites only');
  assert.ok(state.n > 60);
  const view = await call('GET', '/api/ota-sync', undefined, tok.owner);
  assert.deepEqual(view.data.todo, []);
  assert.equal(view.data.known_channels.find((k) => k.channel === 'makemytrip').mode, 'manual');
});

test('a rate change becomes one to-do per manual site within a minute, and one WhatsApp to the owner', async () => {
  const d1 = addDays(today, 10), d2 = addDays(today, 11), d3 = addDays(today, 12);
  await setCalendar(db, { hotelId: 1, roomTypeId: 1, dates: [d1, d2, d3], patch: { rate_paise: 299900, min_stay: 2 } });
  const out = await manualTick();
  assert.equal(out.length, 1);
  assert.equal(out[0].created, 2);
  const tasks = await open();
  assert.deepEqual(tasks.map((t) => t.channel), ['booking_com', 'makemytrip']);
  const mmt = (await call('GET', '/api/ota-sync', undefined, tok.owner)).data.todo.find((t) => t.channel === 'makemytrip');
  assert.equal(mmt.date_from, d1);
  assert.equal(mmt.date_to, d3, 'three nights in one range');
  assert.equal(Number(mmt.rate_paise), 299900);
  assert.equal(mmt.min_stay, 2);
  assert.equal(mmt.extranet_url, 'https://in.goibibo.com/accounts/login/?next=/extranet/');
  const msgs = await todoMsgs();
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].payload.sites, 'Booking.com, MakeMyTrip');
  assert.equal(Number(msgs[0].payload.count), 2);

  // Changed again before anyone typed it: the old to-do is replaced, not duplicated; no second WhatsApp within 10 minutes.
  await setCalendar(db, { hotelId: 1, roomTypeId: 1, dates: [d1, d2, d3], patch: { rate_paise: 279900 } });
  await manualTick();
  const now = await open();
  assert.equal(now.length, 2);
  assert.ok(now.every((t) => Number(t.rate_paise) === 279900));
  assert.equal((await todoMsgs()).length, 1);

  // Nothing changed: nothing new.
  assert.equal((await refreshHotel(await hotel())), 0);
});

test('stop-sell, owner WhatsApp command OTA, and ticking done', async () => {
  const d = addDays(today, 20);
  await setCalendar(db, { hotelId: 1, roomTypeId: 3, dates: [d], patch: { stop_sell: true } });
  await manualTick();
  const text = await ownerCommandText(await hotel(), 'OTA');
  assert.match(text, /OTA rate updates to do \(4\)/);
  assert.match(text, /\*MakeMyTrip\* https:\/\/in\.goibibo\.com/);
  assert.match(text, /Rs\. 2,799 \(min 2 nights\)/);
  assert.match(text, /CLOSE \(stop-sell\)/);

  const list = (await call('GET', '/api/ota-sync', undefined, tok.owner)).data.todo;
  const one = list.find((t) => t.channel === 'booking_com' && t.stop_sell);
  const r1 = await call('POST', '/api/ota-sync/todo/done', { ids: [Number(one.id)] }, tok.owner);
  assert.equal(r1.status, 200);
  assert.equal(r1.data.done, 1);
  assert.equal(r1.data.todo.length, 3);
  const r2 = await call('POST', '/api/ota-sync/todo/done', { channel: 'makemytrip' }, tok.owner);
  assert.equal(r2.data.done, 2);
  assert.equal(r2.data.todo.length, 1);
  assert.equal((await call('POST', '/api/ota-sync/todo/done', {}, tok.owner)).status, 400);
  assert.match(await ownerCommandText(await hotel(), 'OTA'), /OTA rate updates to do \(1\)/);
  const doneRow = await db.one(`SELECT done_by, done_at FROM ota_update_tasks WHERE id = $1`, [one.id]);
  assert.ok(doneRow.done_by && doneRow.done_at);
});

test('without the Rate Guard add-on nothing is listed', async () => {
  await call('PATCH', '/api/platform/hotels/1/addons', { rate_guard: false }, platformTok);
  await setCalendar(db, { hotelId: 1, roomTypeId: 1, dates: [addDays(today, 30)], patch: { rate_paise: 199900 } });
  assert.deepEqual(await manualTick(), []);
  await call('PATCH', '/api/platform/hotels/1/addons', { rate_guard: true }, platformTok);
});
