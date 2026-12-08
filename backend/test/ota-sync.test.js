// OTA rate sync through the channel manager (Channex): rates / restrictions / availability out, OTA bookings in,
// "watch only" sites (OYO, Treebo) with owner alerts. Channex is answered by a fake fetch; nothing leaves the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { hotelToday, addDays } from '../src/lib/dates.js';
import { setCalendar } from '../src/lib/rates.js';
import { otaKey } from '../src/lib/rateguard/rules.js';
import { TEMPLATES } from '../src/lib/messages.js';
import { money, toPaise } from '../src/lib/otasync/channex.js';
import { bookingSource, revisionToBooking, restrictionValues, otaSyncTick, otaBookingsTick, syncHotel } from '../src/lib/otasync/sync.js';
import { checkWatched } from '../src/lib/otasync/channels.js';
import { loadConfig } from '../src/lib/rateguard/engine.js';

const CM = 'https://cm.test/api/v1';
const PROP = '11111111-2222-3333-4444-555555555555';
const ROOMS = { 1: { rt: 'cm-std', rp: 'rp-std' }, 3: { rt: 'cm-suite', rp: 'rp-suite' } };
const OWNER_WA = '919811122299';
const RUN = Date.now().toString(36); // OTA codes unique per test run (old test bookings stay in the dev database)
const code = (n) => `OTA-T${RUN}-${n}`;
const today = hotelToday('Asia/Kolkata');
const realFetch = globalThis.fetch;
let server, base, platformTok, settingsBefore, otherHotel;
const tok = {};
const cm = { calls: [], feed: [], acked: [], warnings: [], fail: null };

function fakeChannex(url, opts = {}) {
  const u = new URL(url);
  const path = u.pathname.replace('/api/v1', '');
  const body = opts.body ? JSON.parse(opts.body) : null;
  cm.calls.push({ method: opts.method || 'GET', path, query: u.search, body, key: opts.headers?.['user-api-key'] });
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (cm.fail) return json(cm.fail, { errors: { code: 'x', title: 'Fail' } });
  if (path === '/restrictions' || path === '/availability') {
    return json(200, { data: cm.warnings.length ? [] : [{ id: 't1', type: 'task' }], meta: { message: 'Success', warnings: cm.warnings } });
  }
  if (path === '/room_types') return json(200, { data: [{ id: 'cm-std', attributes: { title: 'Standard Room' } }, { id: 'cm-suite', attributes: { title: 'Suite' } }] });
  if (path === '/rate_plans') return json(200, { data: [{ id: 'rp-std', attributes: { title: 'BAR', room_type_id: 'cm-std' } }] });
  if (path === '/booking_revisions/feed') return json(200, { data: cm.feed.map((r) => ({ id: r.id, type: 'booking_revision', attributes: r })) });
  const ack = /^\/booking_revisions\/([^/]+)\/ack$/.exec(path);
  if (ack) { cm.acked.push(ack[1]); cm.feed = cm.feed.filter((r) => r.id !== ack[1]); return json(200, { meta: { message: 'Success' } }); }
  return json(404, { errors: { code: 'not_found' } });
}

async function call(method, path, body, token) {
  const res = await realFetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const hotel = async () => (await pool.query('SELECT * FROM hotels WHERE id = 1')).rows[0];
const login = async (email) => (await call('POST', '/api/auth/login', { email, password: 'Wayinn@123' })).data.token;

async function reset() {
  for (const t of ['ota_sync_state', 'ota_sync_log', 'ota_sync_rooms', 'ota_booking_imports', 'ota_channels', 'ota_watch_alerts', 'ota_sync',
    'rate_observations', 'rate_changes', 'rate_calendar', 'rate_guard_rooms', 'rate_guard_config']) await pool.query(`DELETE FROM ${t} WHERE hotel_id = 1`);
  await pool.query(`UPDATE stays SET status = 'cancelled' WHERE hotel_id = 1 AND booking_id IN (SELECT id FROM bookings WHERE hotel_id = 1 AND external_ref LIKE 'OTA-T%')`);
  await pool.query(`UPDATE bookings SET status = 'cancelled' WHERE hotel_id = 1 AND external_ref LIKE 'OTA-T%'`);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
}

const rev = (over = {}) => ({
  id: `rev-${Math.random().toString(36).slice(2, 8)}`, property_id: PROP, booking_id: 'cmb-1', ota_name: 'Booking.com', ota_reservation_code: code(1),
  status: 'new', arrival_date: addDays(today, 20), departure_date: addDays(today, 22), payment_collect: 'ota', amount: '6000.00', currency: 'INR',
  customer: { name: 'Riya', surname: 'Kapoor', phone: '+919876500011', mail: 'riya@example.com' },
  rooms: [{ room_type_id: 'cm-std', rate_plan_id: 'rp-std', occupancy: { adults: 2, children: 0 }, days: { [addDays(today, 20)]: '3000.00', [addDays(today, 21)]: '3000.00' } }],
  ...over,
});

before(async () => {
  process.env.CHANNEX_API_KEY = 'test-cm-key';
  process.env.CHANNEX_API_BASE = CM;
  globalThis.fetch = (url, opts) => (String(url).startsWith(CM) ? fakeChannex(String(url), opts) : realFetch(url, opts));
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  tok.owner = await login('owner@demo-hotel.in');
  tok.frontdesk = await login('frontdesk@demo-hotel.in');
  platformTok = (await call('POST', '/api/platform/auth/login', { email: 'admin@wayinn.app', password: 'Wayinn@123' })).data.token;
  settingsBefore = (await hotel()).settings;
  await reset();
  await pool.query(`UPDATE hotels SET settings = settings - 'addons' WHERE id = 1`);
});

after(async () => {
  globalThis.fetch = realFetch;
  delete process.env.CHANNEX_API_KEY;
  delete process.env.CHANNEX_API_BASE;
  await reset();
  if (otherHotel) await pool.query('DELETE FROM hotels WHERE id = $1', [otherHotel]);
  await pool.query('UPDATE hotels SET settings = $1 WHERE id = 1', [JSON.stringify(settingsBefore)]);
  server.close(); await pool.end();
});

test('helpers: money as rupee strings, OTA names, booking sources, templates', () => {
  assert.equal(money(294900), '2949.00');
  assert.equal(money(294950), '2949.50');
  assert.equal(toPaise('2,949.50'), 294950);
  assert.equal(otaKey('Treebo Hotels'), 'treebo');
  assert.equal(bookingSource('Booking.com'), 'booking_com');
  assert.equal(bookingSource('MakeMyTrip'), 'makemytrip');
  assert.equal(bookingSource('Some Small Site'), 'channel_manager');
  for (const k of ['ota_watch_low', 'ota_booking_attention']) {
    const t = TEMPLATES[k];
    assert.ok(!/^\{\{/.test(t.text) && !/\}\}\.?$/.test(t.text.trim()), `${k}: no variable at start or end`);
    const nums = [...t.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
    assert.deepEqual(nums, nums.map((_, i) => i + 1), `${k}: variables once and in order`);
    assert.equal(t.sample.length, nums.length);
  }
  const vals = restrictionValues(PROP, [
    { room_type_id: '1', date: '2027-01-01', cm_rate_plan_id: 'rp', rate_paise: 100000, min_stay: 1, stop_sell: false },
    { room_type_id: '1', date: '2027-01-02', cm_rate_plan_id: 'rp', rate_paise: 100000, min_stay: 1, stop_sell: false },
    { room_type_id: '1', date: '2027-01-03', cm_rate_plan_id: 'rp', rate_paise: 120000, min_stay: 1, stop_sell: false },
  ]);
  assert.deepEqual(vals.map((v) => [v.date_from, v.date_to, v.rate]), [['2027-01-01', '2027-01-02', '1000.00'], ['2027-01-03', '2027-01-03', '1200.00']]);
});

test('setup: only the super admin links the property (one hotel each); owner maps rooms and lists channels; OYO / Treebo stay watch-only', async () => {
  const first = await call('GET', '/api/ota-sync', undefined, tok.owner);
  assert.equal(first.status, 200);
  assert.equal(first.data.addon, false);
  assert.match(first.data.blocked, /add-on/);
  assert.equal((await call('GET', '/api/ota-sync', undefined, tok.frontdesk)).status, 403);
  // Switching on needs the add-on.
  assert.equal((await call('PUT', '/api/ota-sync', { enabled: true }, tok.owner)).status, 402);
  assert.equal((await call('PATCH', '/api/platform/hotels/1/addons', { rate_guard: true }, platformTok)).status, 200);

  assert.equal((await call('PUT', '/api/ota-sync', { import_bookings: false }, tok.owner)).status, 400, 'room counts need booking import');
  // The owner can never set the property id: one hotel must not point Wayinn at another hotel's property.
  const own = await call('PUT', '/api/ota-sync', { property_id: PROP, enabled: true }, tok.owner);
  assert.equal(own.status, 200);
  assert.equal(own.data.property_id, null);
  assert.equal(own.data.status, 'draft');
  assert.equal((await call('GET', '/api/ota-sync/catalog', undefined, tok.owner)).status, 400, 'no property linked yet');

  // Only the super admin links it, and one property belongs to one hotel.
  assert.equal((await call('PATCH', '/api/platform/hotels/1/ota-sync', { property_id: 'bad id!' }, platformTok)).status, 400);
  assert.equal((await call('PATCH', '/api/platform/hotels/1/ota-sync', { status: 'live' }, platformTok)).status, 409, 'no property yet');
  const plans = (await call('GET', '/api/platform/plans', undefined, platformTok)).data;
  const slug = `ota-other-${Date.now().toString(36)}`;
  const other = await call('POST', '/api/platform/hotels', { name: 'Other Inn', slug, plan_id: plans[0].id, owner: { name: 'O Owner', email: `${slug}@x.in`, password: 'Password1' } }, platformTok);
  assert.equal(other.status, 201, JSON.stringify(other.data));
  otherHotel = other.data.id ?? other.data.hotel?.id;
  assert.equal((await call('PATCH', `/api/platform/hotels/${otherHotel}/ota-sync`, { property_id: PROP }, platformTok)).status, 200);
  const taken = await call('PATCH', '/api/platform/hotels/1/ota-sync', { property_id: PROP }, platformTok);
  assert.equal(taken.status, 409);
  assert.match(taken.data.error, /Other Inn/);
  assert.equal((await call('PATCH', `/api/platform/hotels/${otherHotel}/ota-sync`, { property_id: null }, platformTok)).status, 200);
  const linked = await call('PATCH', '/api/platform/hotels/1/ota-sync', { property_id: PROP }, platformTok);
  assert.equal(linked.status, 200);
  assert.equal(linked.data.property_id, PROP);
  assert.equal(linked.data.status, 'draft');
  assert.equal((await call('PATCH', '/api/platform/hotels/1/ota-sync', { status: 'live' }, platformTok)).status, 409, 'no rooms mapped yet');

  const cat = await call('GET', '/api/ota-sync/catalog', undefined, tok.owner);
  assert.equal(cat.status, 200);
  assert.deepEqual(cat.data.room_types.map((x) => x.id), ['cm-std', 'cm-suite']);
  assert.equal(cat.data.rate_plans[0].room_type_id, 'cm-std');

  const dup = await call('PUT', '/api/ota-sync/rooms', [
    { room_type_id: 1, cm_room_type_id: 'cm-std', cm_rate_plan_id: 'rp-std' }, { room_type_id: 3, cm_room_type_id: 'cm-std', cm_rate_plan_id: 'rp-suite' }], tok.owner);
  assert.equal(dup.status, 400);
  const map = await call('PUT', '/api/ota-sync/rooms', Object.entries(ROOMS).map(([id, m]) => ({ room_type_id: Number(id), cm_room_type_id: m.rt, cm_rate_plan_id: m.rp })), tok.owner);
  assert.equal(map.status, 200);
  assert.equal(map.data.filter((m) => m.cm_rate_plan_id).length, 2);

  const ch = await call('PUT', '/api/ota-sync/channels', [
    { channel: 'makemytrip', name: 'MakeMyTrip', mode: 'auto' }, { channel: 'booking_com', name: 'Booking.com', mode: 'auto' },
    { channel: 'oyo', name: 'OYO', mode: 'auto' }, { channel: 'treebo', name: 'Treebo', mode: 'watch' }], tok.owner);
  assert.equal(ch.status, 200);
  assert.equal(ch.data.find((c) => c.channel === 'oyo').mode, 'watch', 'OYO sets its own price');

  // Not live yet: nothing is sent, and "sync now" says why.
  const blocked = await call('POST', '/api/ota-sync/sync', {}, tok.owner);
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /Wayne E Solutions/);
  const preview = await call('POST', '/api/ota-sync/preview', {}, tok.owner);
  assert.equal(preview.data.dry_run, true);
  assert.ok(preview.data.rates.nights >= 2 * 365);
  assert.equal(cm.calls.filter((c) => c.method === 'POST').length, 0);
});

test('platform: live needs a property and mapped rooms; then rates and room counts go out, only changes after that', async () => {
  const list = await call('GET', '/api/platform/ota-sync', undefined, platformTok);
  assert.equal(list.status, 200);
  assert.equal(list.data.hotels.find((h) => h.id === 1).rooms_mapped, 2);
  assert.equal((await call('PATCH', '/api/platform/hotels/1/ota-sync', { status: 'live' }, platformTok)).status, 200);

  cm.calls = [];
  const r1 = await call('POST', '/api/ota-sync/sync', {}, tok.owner);
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.dry_run, false);
  assert.equal(r1.data.rates.error, null);
  const restr = cm.calls.filter((c) => c.path === '/restrictions').flatMap((c) => c.body.values);
  const avail = cm.calls.filter((c) => c.path === '/availability').flatMap((c) => c.body.values);
  assert.ok(cm.calls.every((c) => c.key === 'test-cm-key'));
  assert.ok(restr.length >= 2 && avail.length >= 2);
  assert.ok(restr.every((v) => v.property_id === PROP && ['rp-std', 'rp-suite'].includes(v.rate_plan_id)));
  const std = restr.find((v) => v.rate_plan_id === 'rp-std' && v.date_from === today);
  assert.equal(std.rate, '2500.00', 'base rate, in rupees, before GST');
  assert.equal(std.stop_sell, false);
  assert.ok(avail.every((v) => ['cm-std', 'cm-suite'].includes(v.room_type_id) && Number.isInteger(v.availability)));
  assert.ok(!restr.some((v) => v.date_from < today), 'never a past date');

  cm.calls = [];
  const r2 = await call('POST', '/api/ota-sync/sync', {}, tok.owner);
  assert.equal(r2.data.rates.items, 0);
  assert.equal(cm.calls.length, 0, 'nothing changed, nothing sent');

  // One rate change in Wayinn → within the minute only that night goes to every OTA.
  const d = addDays(today, 10);
  const db = { one: async (q, p) => (await pool.query(q, p)).rows[0], many: async (q, p) => (await pool.query(q, p)).rows, query: (q, p) => pool.query(q, p) };
  await setCalendar(db, { hotelId: 1, roomTypeId: 1, dates: [d], patch: { rate_paise: 289900, stop_sell: false, min_stay: 2 } });
  cm.calls = [];
  const tick = await otaSyncTick();
  assert.equal(tick.length, 1);
  const sent = cm.calls.filter((c) => c.path === '/restrictions').flatMap((c) => c.body.values);
  assert.deepEqual(sent, [{ property_id: PROP, rate_plan_id: 'rp-std', date_from: d, date_to: d, rate: '2899.00', min_stay_arrival: 2, stop_sell: false }]);
  assert.equal(cm.calls.filter((c) => c.path === '/availability').length, 0);
});

test('refused values and server errors are logged and sent again on the next pass', async () => {
  const d = addDays(today, 11);
  const db = { one: async (q, p) => (await pool.query(q, p)).rows[0], many: async (q, p) => (await pool.query(q, p)).rows, query: (q, p) => pool.query(q, p) };
  await setCalendar(db, { hotelId: 1, roomTypeId: 3, dates: [d], patch: { rate_paise: 799900 } });
  cm.warnings = [{ warning: { rate: ['must be greater than 0'] } }];
  const r1 = await syncHotel(await hotel());
  assert.match(r1.rates.error, /Refused by the channel manager/);
  cm.warnings = [];
  cm.fail = 500;
  const r2 = await syncHotel(await hotel());
  assert.match(r2.rates.error, /error 500/);
  cm.fail = null;
  cm.calls = [];
  const r3 = await syncHotel(await hotel());
  assert.equal(r3.rates.error, null);
  assert.ok(cm.calls.flatMap((c) => c.body?.values || []).some((v) => v.date_from === d && v.rate === '7999.00'));
  const logs = (await pool.query(`SELECT status FROM ota_sync_log WHERE hotel_id = 1 AND kind = 'rates' ORDER BY id`)).rows.map((x) => x.status);
  assert.ok(logs.includes('failed') && logs[logs.length - 1] === 'sent');
  const st = await call('GET', '/api/ota-sync', undefined, tok.owner);
  assert.equal(st.data.blocked, null);
  assert.equal(st.data.sync.last_error, null);
});

test('OTA bookings come in: new (prepaid), changed dates, cancelled; acknowledged only once saved', async () => {
  await pool.query(`INSERT INTO rate_guard_config (hotel_id, alert_phones) VALUES (1, $1)`, [[OWNER_WA]]);
  cm.feed = [rev({ id: 'rev-new' })];
  const out = (await otaBookingsTick())[0];
  assert.equal(out.imported, 1);
  assert.deepEqual(cm.acked, ['rev-new']);
  const bk = (await pool.query(`SELECT * FROM bookings WHERE hotel_id = 1 AND external_ref = $1`, [code(1)])).rows[0];
  assert.equal(bk.source, 'booking_com');
  assert.equal(bk.status, 'confirmed');
  const stay = (await pool.query(`SELECT * FROM stays WHERE booking_id = $1`, [bk.id])).rows[0];
  assert.equal(Number(stay.room_type_id), 1);
  assert.equal(Number(stay.nightly_rate_paise), 300000);
  const g = (await pool.query(`SELECT * FROM guests WHERE id = $1`, [bk.guest_id])).rows[0];
  assert.equal(g.full_name, 'Riya Kapoor');
  const pay = (await pool.query(`SELECT * FROM payments p JOIN folios f ON f.id = p.folio_id WHERE f.booking_id = $1`, [bk.id])).rows;
  assert.equal(Number(pay[0].amount_paise), 600000, 'prepaid at the OTA: the desk does not collect again');

  // The same revision again (Channex re-sends until acknowledged) does not make a second booking.
  cm.feed = [rev({ id: 'rev-new-again' })];
  await otaBookingsTick();
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM bookings WHERE hotel_id = 1 AND external_ref = $1`, [code(1)])).rows[0].n, 1);

  // Guest changes dates on the OTA.
  cm.feed = [rev({ id: 'rev-mod', status: 'modified', arrival_date: addDays(today, 25), departure_date: addDays(today, 27) })];
  await otaBookingsTick();
  const moved = (await pool.query(`SELECT check_in_date::text AS ci FROM stays WHERE booking_id = $1`, [bk.id])).rows[0];
  assert.equal(moved.ci, addDays(today, 25));

  // …and cancels.
  cm.feed = [rev({ id: 'rev-cxl', status: 'cancelled' })];
  await otaBookingsTick();
  assert.equal((await pool.query(`SELECT status FROM bookings WHERE id = $1`, [bk.id])).rows[0].status, 'cancelled');

  // A room type that is not linked: kept in the feed (not acknowledged) and shown as waiting.
  cm.acked = [];
  cm.feed = [rev({ id: 'rev-unmapped', booking_id: 'cmb-2', ota_reservation_code: code(2), rooms: [{ room_type_id: 'cm-unknown', occupancy: { adults: 2 }, days: {} }] })];
  const w = (await otaBookingsTick())[0];
  assert.equal(w.waiting, 1);
  assert.deepEqual(cm.acked, []);
  const st = await call('GET', '/api/ota-sync', undefined, tok.owner);
  assert.equal(st.data.imports.find((i) => i.revision_id === 'rev-unmapped').status, 'waiting');
  cm.feed = [];
});

test('an OTA booking is never lost: overbooked bookings are saved, flagged and the owner is told', async () => {
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  const day = addDays(today, 40);
  const suites = Array.from({ length: 3 }, () => ({ room_type_id: 'cm-suite', occupancy: { adults: 2 }, days: { [day]: '9000.00' } }));
  cm.feed = [rev({ id: 'rev-over', booking_id: 'cmb-3', ota_reservation_code: code(3), ota_name: 'MakeMyTrip', arrival_date: day, departure_date: addDays(day, 1), rooms: suites })];
  const out = (await otaBookingsTick())[0];
  assert.equal(out.attention, 1);
  const bk = (await pool.query(`SELECT * FROM bookings WHERE hotel_id = 1 AND external_ref = $1`, [code(3)])).rows[0];
  assert.equal(bk.source, 'makemytrip');
  assert.match(bk.notes, /OVERBOOKED/);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM stays WHERE booking_id = $1`, [bk.id])).rows[0].n, 3);
  const msg = (await pool.query(`SELECT * FROM notifications_outbox WHERE hotel_id = 1 AND template = 'ota_booking_attention'`)).rows;
  assert.equal(msg.length, 1);
  assert.match(msg[0].payload.problem, /overbooked/);
  assert.ok(cm.acked.includes('rev-over'));
});

test('watch-only sites: owner is told once when OYO sells below the minimum, again only if it drops further', async () => {
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  await pool.query(`INSERT INTO rate_guard_rooms (room_type_id, hotel_id, floor_paise, ceiling_paise) VALUES (1, 1, 200000, 400000)`);
  const d = addDays(today, 5);
  const obs = (ota, pretax) => pool.query(
    `INSERT INTO rate_observations (hotel_id, stay_date, ota, ota_name, rate_paise, pretax_paise, provider) VALUES (1,$1,$2,$3,$4,$4,'manual')`, [d, ota, ota.toUpperCase(), pretax]);
  await obs('oyo', 189900);
  await obs('makemytrip', 150000); // auto site: Rate Guard suggestions handle it, no watch alert
  const h = await hotel();
  const cfg = await loadConfig(1);
  const a1 = await checkWatched(h, cfg, d);
  assert.deepEqual(a1.map((a) => [a.channel, a.pretax_paise]), [['oyo', 189900]]);
  assert.equal((await checkWatched(h, cfg, d)).length, 0, 'same price: no second message');
  await obs('oyo', 179900);
  assert.equal((await checkWatched(h, cfg, d)).length, 1, 'cheaper again: told again');
  const msgs = (await pool.query(`SELECT payload FROM notifications_outbox WHERE hotel_id = 1 AND template = 'ota_watch_low' ORDER BY id`)).rows;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].payload.channel, 'OYO');
  assert.equal(msgs[1].payload.rate, 'Rs. 1,799');
  const st = await call('GET', '/api/ota-sync', undefined, tok.owner);
  assert.ok(st.data.prices.some((p) => p.ota === 'oyo'));
  assert.equal(st.data.watch_alerts.length, 1);
});

test('paused or switched off: nothing is sent and no bookings are fetched', async () => {
  assert.equal((await call('PATCH', '/api/platform/hotels/1/ota-sync', { status: 'paused' }, platformTok)).status, 200);
  cm.calls = [];
  assert.deepEqual(await otaSyncTick({ all: true }), []);
  assert.deepEqual(await otaBookingsTick(), []);
  assert.equal(cm.calls.length, 0);
  const s = await call('GET', '/api/ota-sync', undefined, tok.owner);
  assert.match(s.data.blocked, /Paused/);
});
