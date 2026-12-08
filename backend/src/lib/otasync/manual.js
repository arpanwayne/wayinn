// OTA rates by hand ("manual" sites): the free way to keep MakeMyTrip, Booking.com… in step with Wayinn without a
// channel manager. When a rate, minimum stay or stop-sell changes in Wayinn (rate calendar, Rate Guard approval),
// Wayinn writes a to-do per manual site: room type, dates, new rate. The owner gets one WhatsApp, the hotel opens the
// site's extranet from Wayinn (with its own login; Wayinn never holds OTA passwords), types the rate and ticks Done.
//
// The first time a site is set to manual, Wayinn takes today's rates as what the site already shows (no to-dos).
import { one, many, tx } from '../../db.js';
import { hotelToday, addDays } from '../dates.js';
import { nightlyRates } from '../rates.js';
import { bus } from '../events.js';
import { rateGuardAddon } from '../rateguard/engine.js';
import { toRanges } from '../google/xml.js';
import { queueToPhones } from '../notify.js';

export const MANUAL_DAYS = 60;            // how far ahead the hotel is asked to keep sites up to date
const ALERT_COOLDOWN_MIN = 10;            // at most one "updates to do" WhatsApp per hotel every 10 minutes
const KEYS = ['rate_paise', 'min_stay', 'stop_sell'];

const inr = (p) => `Rs. ${Math.round(Number(p) / 100).toLocaleString('en-IN')}`;
const short = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
export const dateRange = (a, b) => (a === b ? short(a) : `${short(a)} - ${short(b)}`);
/** "Deluxe 12 Dec - 14 Dec Rs. 2,499 (min 2 nights)" / "… CLOSE (stop-sell)" */
export function taskText(t) {
  const what = t.stop_sell ? 'CLOSE (stop-sell)' : `${inr(t.rate_paise)}${t.min_stay > 1 ? ` (min ${t.min_stay} nights)` : ''}`;
  return `${t.room_name} ${dateRange(t.date_from, t.date_to)} ${what}`;
}

/** What every manual site should show now: rows { room_type_id, date, rate_paise, min_stay, stop_sell }. */
async function desired(hotel) {
  const from = hotelToday(hotel.timezone);
  const types = await many(`SELECT id, base_rate_paise FROM room_types WHERE hotel_id = $1 AND active ORDER BY id`, [hotel.id]);
  const grid = await nightlyRates({ many }, hotel.id, from, addDays(from, MANUAL_DAYS), types);
  const rows = [];
  for (const t of types) {
    for (const n of grid.get(Number(t.id)) || []) {
      rows.push({ room_type_id: String(t.id), date: n.date, rate_paise: Number(n.rate_paise), min_stay: Number(n.min_stay || 1), stop_sell: !!n.stop_sell });
    }
  }
  return { from, rows };
}

/** Compare with what each manual site was told; write to-dos for the changes. Returns the number of new to-dos. */
export async function refreshHotel(hotel) {
  const channels = await many(`SELECT channel FROM ota_channels WHERE hotel_id = $1 AND mode = 'manual'`, [hotel.id]);
  if (!channels.length) return 0;
  const { from, rows } = await desired(hotel);
  let created = 0;
  await tx(async (db) => {
    await db.query('SELECT id FROM hotels WHERE id = $1 FOR UPDATE', [hotel.id]); // one refresh per hotel at a time
    await db.query('DELETE FROM ota_manual_state WHERE hotel_id = $1 AND date < $2', [hotel.id, from]);
    await db.query(`UPDATE ota_update_tasks SET status = 'replaced' WHERE hotel_id = $1 AND status = 'open' AND date_to < $2`, [hotel.id, from]);
    for (const { channel } of channels) {
      const told = new Map((await db.many(
        `SELECT room_type_id::text AS room_type_id, date::text AS date, rate_paise, min_stay, stop_sell FROM ota_manual_state WHERE hotel_id = $1 AND channel = $2`,
        [hotel.id, channel])).map((r) => [`${r.room_type_id}|${r.date}`, r]));
      const firstTime = told.size === 0;
      const changed = rows.filter((x) => {
        const p = told.get(`${x.room_type_id}|${x.date}`);
        return !p || Number(p.rate_paise) !== x.rate_paise || Number(p.min_stay) !== x.min_stay || p.stop_sell !== x.stop_sell;
      });
      if (!changed.length) continue;
      // First time for this site: what it shows today is taken as correct (no to-do list of 60 days).
      // Later: a night that was never told (a new date coming into the 60-day window) only needs a to-do if it differs
      // from the night before it, which the site already shows; plain new nights at the same rate are just recorded.
      const todo = firstTime ? [] : changed.filter((x) => told.has(`${x.room_type_id}|${x.date}`) || !sameAsDayBefore(x, told));
      for (const g of toRanges(todo, KEYS)) {
        // A newer to-do for the same site, room and dates replaces an older one still open.
        await db.query(
          `UPDATE ota_update_tasks SET status = 'replaced'
            WHERE hotel_id = $1 AND channel = $2 AND room_type_id = $3 AND status = 'open' AND date_from >= $4 AND date_to <= $5`,
          [hotel.id, channel, g.room_type_id, g.start, g.end]);
        await db.query(
          `INSERT INTO ota_update_tasks (hotel_id, channel, room_type_id, date_from, date_to, rate_paise, min_stay, stop_sell)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [hotel.id, channel, g.room_type_id, g.start, g.end, g.rate_paise, g.min_stay, g.stop_sell]);
        created++;
      }
      for (const x of changed) {
        await db.query(
          `INSERT INTO ota_manual_state (hotel_id, channel, room_type_id, date, rate_paise, min_stay, stop_sell, told_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now())
           ON CONFLICT (hotel_id, channel, room_type_id, date) DO UPDATE SET rate_paise = $5, min_stay = $6, stop_sell = $7, told_at = now()`,
          [hotel.id, channel, x.room_type_id, x.date, x.rate_paise, x.min_stay, x.stop_sell]);
      }
    }
  });
  return created;
}

function sameAsDayBefore(x, told) {
  const p = told.get(`${x.room_type_id}|${addDays(x.date, -1)}`);
  return p && Number(p.rate_paise) === x.rate_paise && Number(p.min_stay) === x.min_stay && p.stop_sell === x.stop_sell;
}

/** Open to-dos with room and site names, oldest first. */
export async function openTasks(hotelId) {
  return many(
    `SELECT t.id, t.channel, COALESCE(c.name, t.channel) AS channel_name, c.extranet_url, t.room_type_id, rt.name AS room_name,
            t.date_from::text AS date_from, t.date_to::text AS date_to, t.rate_paise, t.min_stay, t.stop_sell, t.created_at
       FROM ota_update_tasks t JOIN room_types rt ON rt.id = t.room_type_id
       LEFT JOIN ota_channels c ON c.hotel_id = t.hotel_id AND c.channel = t.channel
      WHERE t.hotel_id = $1 AND t.status = 'open' ORDER BY COALESCE(c.name, t.channel), t.date_from, rt.base_rate_paise, t.id`, [hotelId]);
}

/** Mark to-dos done (by id, or every open one of a site). Returns how many. */
export async function markDone(hotelId, { ids = null, channel = null, userId = null } = {}) {
  const rows = await many(
    `UPDATE ota_update_tasks SET status = 'done', done_at = now(), done_by = $4
      WHERE hotel_id = $1 AND status = 'open' AND (($2::bigint[] IS NOT NULL AND id = ANY($2::bigint[])) OR ($3::text IS NOT NULL AND channel = $3))
      RETURNING id`, [hotelId, ids, channel, userId]);
  return rows.length;
}

/** One WhatsApp to the owner (Rate Guard alert numbers) when there are new to-dos, at most every 10 minutes. */
export async function alertOwner(hotel) {
  const s = await one('SELECT last_todo_alert_at FROM ota_sync WHERE hotel_id = $1', [hotel.id]);
  const since = s?.last_todo_alert_at || new Date(0);
  if (Date.now() - new Date(since).getTime() < ALERT_COOLDOWN_MIN * 60_000) return 0;
  const fresh = await many(
    `SELECT DISTINCT COALESCE(c.name, t.channel) AS name FROM ota_update_tasks t
       LEFT JOIN ota_channels c ON c.hotel_id = t.hotel_id AND c.channel = t.channel
      WHERE t.hotel_id = $1 AND t.status = 'open' AND t.created_at > $2 ORDER BY 1`, [hotel.id, since]);
  if (!fresh.length) return 0;
  const count = await one(`SELECT count(*)::int AS n FROM ota_update_tasks WHERE hotel_id = $1 AND status = 'open'`, [hotel.id]);
  const cfg = await one('SELECT alert_phones FROM rate_guard_config WHERE hotel_id = $1', [hotel.id]);
  await one(
    `INSERT INTO ota_sync (hotel_id, last_todo_alert_at) VALUES ($1, now())
     ON CONFLICT (hotel_id) DO UPDATE SET last_todo_alert_at = now() RETURNING hotel_id`, [hotel.id]);
  if (!cfg?.alert_phones?.length) return 0;
  return queueToPhones(hotel.id, cfg.alert_phones, 'ota_update_todo', { hotel: hotel.name, count: count.n, sites: fresh.map((f) => f.name).join(', ') });
}

/** Text for the owner's WhatsApp command OTA. */
export async function tasksText(hotel) {
  const tasks = await openTasks(hotel.id);
  if (!tasks.length) return 'No OTA rate updates to do. All sites match Wayinn.';
  const lines = [];
  let site = null;
  for (const t of tasks.slice(0, 30)) {
    if (t.channel_name !== site) { site = t.channel_name; lines.push('', `*${site}*${t.extranet_url ? ` ${t.extranet_url}` : ''}`); }
    lines.push(`• ${taskText(t)}`);
  }
  if (tasks.length > 30) lines.push(`… and ${tasks.length - 30} more`);
  lines.push('', 'Rates are before GST. Tick them done in Wayinn, Rates, OTA sync.');
  return [`*OTA rate updates to do (${tasks.length}):*`, ...lines].join('\n');
}

// ---------------------------------------------------------------
// Background: hotels whose rates changed (every minute) and every hotel with manual sites (every 10 minutes,
// which also picks up a new date coming into the 60-day window).
// ---------------------------------------------------------------
const soon = new Set();
bus.on('rates.changed', ({ hotelId }) => soon.add(Number(hotelId)));

export async function manualTick({ all = false } = {}) {
  const ids = all ? null : [...soon];
  soon.clear();
  if (ids && !ids.length) return [];
  const hotels = await many(
    `SELECT DISTINCT h.* FROM hotels h JOIN ota_channels c ON c.hotel_id = h.id AND c.mode = 'manual'
      WHERE h.subscription_status IN ('trial','active','past_due') ${ids ? 'AND h.id = ANY($1::bigint[])' : ''}`, ids ? [ids] : []);
  const out = [];
  for (const h of hotels.filter((x) => rateGuardAddon(x))) {
    try {
      const created = await refreshHotel(h);
      const alerted = await alertOwner(h);
      out.push({ hotel_id: h.id, created, alerted });
    } catch (e) { console.error(`ota manual refresh failed for hotel ${h.id}:`, e.message); }
  }
  return out;
}
