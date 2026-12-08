// OTA rate sync: what Wayinn sends to the channel manager, and the OTA bookings it gets back.
//
// Out (per mapped room type and night, for the next `sync_days` days):
//   rate (before GST), minimum stay on arrival, stop-sell  → /restrictions  (the room's rate plan)
//   rooms left to sell                                     → /availability  (the room type)
// Only what changed since the last successful push is sent (ota_sync_state). A rate change (rate calendar,
// Rate Guard approval) triggers a push within a minute; new bookings are picked up by the regular pass.
//
// In: booking revisions (new / modified / cancelled) from every connected OTA. Each one is saved as a Wayinn
// booking first, then acknowledged, so a revision is never lost. A booking the guest made on an OTA is always
// saved, even if Wayinn thinks the hotel is full (it is marked OVERBOOKED and the owner is told).
//
// Nothing is sent while CHANNEX_API_KEY is missing, the hotel's status is not "live", or the owner switched it off.
import { one, many, tx } from '../../db.js';
import { hotelToday, addDays, nightsBetween } from '../dates.js';
import { nightlyRates } from '../rates.js';
import { dailyAvailability, createChannelBooking, modifyChannelBooking, cancelChannelBooking } from '../../routes/channel.js';
import { OTA_SOURCES } from '../../routes/bookings.js';
import { bus } from '../events.js';
import { rateGuardAddon } from '../rateguard/engine.js';
import { otaKey } from '../rateguard/rules.js';
import { toRanges } from '../google/xml.js';
import { queueToPhones } from '../notify.js';
import * as channex from './channex.js';

const BATCH = 200; // values per request

export const DEFAULT_SYNC = { enabled: false, status: 'draft', provider: 'channex', property_id: null, push_availability: true, import_bookings: true, sync_days: 365 };

export async function loadSync(hotelId, db = { one }) {
  const row = await db.one('SELECT * FROM ota_sync WHERE hotel_id = $1', [hotelId]);
  return { ...DEFAULT_SYNC, hotel_id: hotelId, ...(row || {}) };
}

export async function loadMapping(hotelId, db = { many }) {
  return db.many(
    `SELECT rt.id AS room_type_id, rt.name, m.cm_room_type_id, m.cm_rate_plan_id
       FROM room_types rt LEFT JOIN ota_sync_rooms m ON m.room_type_id = rt.id
      WHERE rt.hotel_id = $1 AND rt.active ORDER BY rt.base_rate_paise`, [hotelId]);
}

const billable = (hotel) => ['trial', 'active', 'past_due'].includes(hotel.subscription_status);

/** Why nothing would be sent for this hotel right now (null = it will be sent). */
export function blockedReason(hotel, s) {
  if (!channex.apiKey()) return 'The channel manager key is not set on the server (CHANNEX_API_KEY).';
  if (!rateGuardAddon(hotel)) return 'The Rate Guard add-on is off for this hotel.';
  if (!billable(hotel)) return 'The hotel subscription is not active.';
  if (!s.property_id) return 'No channel manager property is linked yet.';
  if (s.status !== 'live') return s.status === 'paused' ? 'Paused by Wayne E Solutions.' : 'Waiting for Wayne E Solutions to switch it live.';
  if (!s.enabled) return 'Switched off by the hotel.';
  return null;
}
export const canPush = (hotel, s) => blockedReason(hotel, s) === null;

async function log(hotelId, kind, status, items, error = null) {
  await one(`INSERT INTO ota_sync_log (hotel_id, kind, status, items, error) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [hotelId, kind, status, items, error ? String(error).slice(0, 500) : null]);
}

/** What the OTAs should show now, for mapped room types: Map("rt|date" → state). */
export async function desiredState(hotel, s, mapping) {
  const from = hotelToday(hotel.timezone);
  const to = addDays(from, s.sync_days || 365);
  const mapped = mapping.filter((m) => m.cm_room_type_id && m.cm_rate_plan_id);
  const types = mapped.length ? await many(`SELECT id, base_rate_paise FROM room_types WHERE id = ANY($1::bigint[])`, [mapped.map((m) => m.room_type_id)]) : [];
  const grid = await nightlyRates({ many }, hotel.id, from, to, types);
  const avail = Object.fromEntries((await dailyAvailability(hotel.id, from, to)).map((t) => [t.room_type_id, t.nights]));
  const out = new Map();
  for (const m of mapped) {
    const free = Object.fromEntries((avail[m.room_type_id] || []).map((n) => [n.date, n.available]));
    for (const n of grid.get(Number(m.room_type_id)) || []) {
      out.set(`${m.room_type_id}|${n.date}`, {
        room_type_id: String(m.room_type_id), date: n.date, cm_room_type_id: m.cm_room_type_id, cm_rate_plan_id: m.cm_rate_plan_id,
        rate_paise: n.rate_paise, min_stay: n.min_stay || 1, stop_sell: !!n.stop_sell, available: free[n.date] ?? 0,
      });
    }
  }
  return { from, state: out };
}

/** Channex values for changed nights, merged into date ranges. */
export function restrictionValues(propertyId, rows) {
  const byRoom = new Map(rows.map((r) => [r.room_type_id, r]));
  return toRanges(rows, ['rate_paise', 'min_stay', 'stop_sell']).map((g) => ({
    property_id: propertyId, rate_plan_id: byRoom.get(g.room_type_id).cm_rate_plan_id, date_from: g.start, date_to: g.end,
    rate: channex.money(g.rate_paise), min_stay_arrival: g.min_stay, stop_sell: g.stop_sell,
  }));
}
export function availabilityValues(propertyId, rows) {
  const byRoom = new Map(rows.map((r) => [r.room_type_id, r]));
  return toRanges(rows, ['available']).map((g) => ({
    property_id: propertyId, room_type_id: byRoom.get(g.room_type_id).cm_room_type_id, date_from: g.start, date_to: g.end, availability: g.available,
  }));
}

/**
 * Push what changed. force = send everything again. dryRun = work out what would be sent, send nothing.
 * Returns { dry_run, blocked, rates: { nights, items, sent, error }, availability: {…} }.
 */
export async function syncHotel(hotel, { force = false, dryRun = null, fetchImpl } = {}) {
  const s = await loadSync(hotel.id);
  const blocked = blockedReason(hotel, s);
  const dry = dryRun ?? blocked !== null;
  const mapping = await loadMapping(hotel.id);
  const { from, state } = await desiredState(hotel, s, mapping);
  const sent = force ? new Map() : new Map((await many(
    `SELECT room_type_id::text AS room_type_id, date::text AS date, rate_paise, min_stay, stop_sell, available
       FROM ota_sync_state WHERE hotel_id = $1 AND date >= $2`, [hotel.id, from])).map((r) => [`${r.room_type_id}|${r.date}`, r]));
  const changed = { rates: [], availability: [] };
  for (const [k, x] of state) {
    const p = sent.get(k);
    if (!p || p.rate_paise === null || Number(p.rate_paise) !== x.rate_paise || Number(p.min_stay) !== x.min_stay || p.stop_sell !== x.stop_sell) changed.rates.push(x);
    if (s.push_availability && (!p || p.available === null || Number(p.available) !== x.available)) changed.availability.push(x);
  }
  const build = { rates: restrictionValues, availability: availabilityValues };
  const push = { rates: channex.pushRestrictions, availability: channex.pushAvailability };
  const cols = { rates: ['rate_paise', 'min_stay', 'stop_sell'], availability: ['available'] };
  const result = { dry_run: dry, blocked, property_id: s.property_id };
  for (const kind of ['rates', 'availability']) {
    const values = s.property_id ? build[kind](s.property_id, changed[kind]) : [];
    result[kind] = { nights: changed[kind].length, items: values.length, sent: 0, error: null };
    if (!values.length || dry) continue;
    for (let i = 0; i < values.length; i += BATCH) {
      const part = values.slice(i, i + BATCH);
      try {
        const r = await push[kind](part, fetchImpl);
        if (r.warnings.length) throw new Error(`Refused by the channel manager: ${r.warnings.slice(0, 3).join(' | ')}`);
        await log(hotel.id, kind, 'sent', part.length);
        result[kind].sent += part.length;
      } catch (e) {
        await log(hotel.id, kind, 'failed', part.length, e.message);
        result[kind].error = e.message;
        break;
      }
    }
    if (result[kind].error) continue; // keep the old state: the next pass sends these nights again
    await tx(async (db) => {
      for (const x of changed[kind]) {
        await db.query(
          `INSERT INTO ota_sync_state (hotel_id, room_type_id, date, ${cols[kind].join(', ')}, sent_at)
           VALUES ($1,$2,$3,${cols[kind].map((_, n) => `$${n + 4}`).join(',')}, now())
           ON CONFLICT (room_type_id, date) DO UPDATE SET ${cols[kind].map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, sent_at = now()`,
          [hotel.id, x.room_type_id, x.date, ...cols[kind].map((c) => x[c])]);
      }
    });
  }
  if (!dry) {
    await many(`DELETE FROM ota_sync_state WHERE hotel_id = $1 AND date < $2 RETURNING date`, [hotel.id, from]);
    const err = result.rates.error || result.availability.error || null;
    await one(`UPDATE ota_sync SET last_sync_at = now(), last_error = $2 WHERE hotel_id = $1 RETURNING hotel_id`, [hotel.id, err]);
  }
  return result;
}

// ---------------------------------------------------------------
// Bookings from the OTAs
// ---------------------------------------------------------------
/** Channel key for a booking source (must be one of bookings.source). */
export function bookingSource(otaName) {
  const k = otaKey(otaName);
  return OTA_SOURCES.includes(k) ? k : 'channel_manager';
}

/** A Channex booking revision as Wayinn booking input. Returns { input } or { error }. */
export function revisionToBooking(rev, mapping) {
  const byCm = new Map(mapping.filter((m) => m.cm_room_type_id).map((m) => [m.cm_room_type_id, m]));
  const rooms = [];
  for (const rm of rev.rooms || []) {
    const m = byCm.get(rm.room_type_id);
    if (!m) return { error: `Room type ${rm.room_type_id || '(none)'} from the OTA is not linked to a Wayinn room type` };
    const days = rm.days || {};
    const nightly = Object.fromEntries(Object.entries(days).map(([d, v]) => [d, channex.toPaise(v)]));
    const vals = Object.values(nightly);
    const total = vals.length ? vals.reduce((a, v) => a + v, 0) : channex.toPaise(rm.amount);
    const nights = vals.length || Math.max(1, nightsBetween(rev.arrival_date, rev.departure_date));
    rooms.push({
      room_type_id: Number(m.room_type_id), adults: Math.max(1, Number(rm.occupancy?.adults) || 1), children: Math.max(0, Number(rm.occupancy?.children) || 0),
      nightly_rate_paise: Math.round(total / nights), nightly_rates: vals.length ? nightly : null,
    });
  }
  if (!rooms.length) return { error: 'The booking has no rooms' };
  const c = rev.customer || {};
  const name = [c.name, c.surname].filter(Boolean).join(' ').trim() || 'OTA guest';
  return {
    input: {
      channel: bookingSource(rev.ota_name),
      external_ref: String(rev.ota_reservation_code || rev.unique_id || rev.booking_id).slice(0, 80),
      guest: { full_name: name.length >= 2 ? name : 'OTA guest', phone: c.phone ? String(c.phone).slice(0, 20) : null, email: c.mail || null },
      rooms, check_in_date: rev.arrival_date, check_out_date: rev.departure_date,
      paid_to_ota_paise: rev.payment_collect === 'ota' ? channex.toPaise(rev.amount) : 0,
      special_requests: rev.notes ? String(rev.notes).slice(0, 1000) : null,
    },
  };
}

async function record(hotelId, rev, fields) {
  await one(
    `INSERT INTO ota_booking_imports (revision_id, hotel_id, cm_booking_id, booking_id, ota, ota_code, action, status, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (revision_id) DO UPDATE SET booking_id = COALESCE(EXCLUDED.booking_id, ota_booking_imports.booking_id), status = EXCLUDED.status,
       note = EXCLUDED.note, attempts = ota_booking_imports.attempts + 1, updated_at = now()
     RETURNING revision_id`,
    [rev.id, hotelId, String(rev.booking_id || rev.id), fields.booking_id || null, rev.ota_name || null, rev.ota_reservation_code || null,
      rev.status || 'new', fields.status, fields.note ? String(fields.note).slice(0, 500) : null]);
}

/** The Wayinn booking made from an earlier revision of the same OTA booking. */
async function bookingFor(db, hotelId, cmBookingId) {
  const row = await db.one(
    `SELECT booking_id FROM ota_booking_imports WHERE hotel_id = $1 AND cm_booking_id = $2 AND booking_id IS NOT NULL ORDER BY created_at LIMIT 1`, [hotelId, cmBookingId]);
  return row ? db.one('SELECT * FROM bookings WHERE id = $1', [row.booking_id]) : null;
}

const inr = (p) => `Rs. ${Math.round(Number(p) / 100).toLocaleString('en-IN')}`;

async function tellOwner(hotel, payload) {
  const cfg = await one('SELECT alert_phones FROM rate_guard_config WHERE hotel_id = $1', [hotel.id]);
  if (!cfg?.alert_phones?.length) return 0;
  return queueToPhones(hotel.id, cfg.alert_phones, 'ota_booking_attention', { hotel: hotel.name, ...payload });
}

/**
 * Save one revision in Wayinn. Returns 'imported' (ack it), 'needs_attention' (ack it; the hotel must fix it by
 * hand) or 'waiting' (do not ack: e.g. a room type is not linked yet, it will be tried again).
 */
export async function importRevision(hotel, rev, mapping) {
  const cmId = String(rev.booking_id || rev.id);
  const action = rev.status || 'new';
  if (action === 'cancelled') {
    try {
      const id = await tx(async (db) => {
        const bk = await bookingFor(db, hotel.id, cmId);
        if (!bk) return null;
        await cancelChannelBooking(db, hotel.id, bk, `Cancelled on ${rev.ota_name || 'the OTA'}`);
        return bk.id;
      });
      await record(hotel.id, rev, { booking_id: id, status: 'imported', note: id ? 'Cancelled' : 'Cancellation of a booking Wayinn never had' });
      return 'imported';
    } catch (e) {
      const bk = await bookingFor({ one }, hotel.id, cmId);
      await record(hotel.id, rev, { booking_id: bk?.id, status: 'needs_attention', note: `Cancel failed: ${e.message}` });
      await tellOwner(hotel, { ota: rev.ota_name || 'OTA', code: rev.ota_reservation_code || cmId, problem: `it was cancelled on the OTA, but Wayinn could not cancel it (${e.message})` });
      return 'needs_attention';
    }
  }
  const mapped = revisionToBooking(rev, mapping);
  if (mapped.error) {
    await record(hotel.id, rev, { status: 'waiting', note: mapped.error });
    return 'waiting';
  }
  const b = mapped.input;
  if (action === 'modified') {
    const existing = await bookingFor({ one }, hotel.id, cmId);
    if (existing) {
      try {
        await tx(async (db) => {
          await db.query('SELECT id FROM hotels WHERE id = $1 FOR UPDATE', [hotel.id]);
          const bk = await db.one('SELECT * FROM bookings WHERE id = $1', [existing.id]);
          await modifyChannelBooking(db, hotel.id, bk, { check_in_date: b.check_in_date, check_out_date: b.check_out_date, special_requests: b.special_requests });
        });
        await record(hotel.id, rev, { booking_id: existing.id, status: 'imported', note: `Dates now ${b.check_in_date} to ${b.check_out_date}` });
        return 'imported';
      } catch (e) {
        await record(hotel.id, rev, { booking_id: existing.id, status: 'needs_attention', note: `Change not applied: ${e.message}` });
        await tellOwner(hotel, { ota: rev.ota_name || 'OTA', code: b.external_ref, problem: `the guest changed the dates to ${b.check_in_date} - ${b.check_out_date}, but Wayinn could not apply it (${e.message})` });
        return 'needs_attention';
      }
    }
    // A change to a booking Wayinn never saw (e.g. made before the hotel was connected): save it as new.
  }
  try {
    const made = await tx(async (db) => {
      await db.query('SELECT id FROM hotels WHERE id = $1 FOR UPDATE', [hotel.id]); // same lock as createChannelBooking: no double import
      const dup = await db.one(`SELECT id, ref FROM bookings WHERE hotel_id = $1 AND source = $2 AND external_ref = $3`, [hotel.id, b.channel, b.external_ref]);
      if (dup) return { id: dup.id, ref: dup.ref, duplicate: true };
      return createChannelBooking(db, hotel.id, b, { allowOverbook: true });
    });
    if (made.duplicate) {
      await record(hotel.id, rev, { booking_id: made.id, status: 'imported', note: 'Already in Wayinn' });
      return 'imported';
    }
    await record(hotel.id, rev, { booking_id: made.id, status: made.overbooked ? 'needs_attention' : 'imported', note: made.overbooked ? 'Overbooked: no room of this type was free' : `Booking ${made.ref}` });
    if (made.overbooked) {
      await tellOwner(hotel, { ota: rev.ota_name || 'OTA', code: b.external_ref, problem: `no free room of that type for ${b.check_in_date} (overbooked), saved as ${made.ref} at ${inr(b.rooms.reduce((a, r) => a + r.nightly_rate_paise, 0))} a night` });
    }
    return made.overbooked ? 'needs_attention' : 'imported';
  } catch (e) {
    await record(hotel.id, rev, { status: 'waiting', note: `Not saved yet: ${e.message}` });
    return 'waiting';
  }
}

/** Fetch and save new OTA bookings for one hotel. Returns { revisions, imported, attention, waiting }. */
export async function pollBookings(hotel, { fetchImpl } = {}) {
  const s = await loadSync(hotel.id);
  const out = { revisions: 0, imported: 0, attention: 0, waiting: 0 };
  if (!canPush(hotel, s) || !s.import_bookings) return out;
  let revs;
  try {
    revs = await channex.bookingFeed(s.property_id, fetchImpl);
  } catch (e) {
    await log(hotel.id, 'bookings', 'failed', 0, e.message);
    return { ...out, error: e.message };
  }
  const mapping = await loadMapping(hotel.id);
  for (const rev of revs) {
    out.revisions++;
    const r = await importRevision(hotel, rev, mapping);
    if (r === 'waiting') { out.waiting++; continue; }
    if (r === 'imported') out.imported++; else out.attention++;
    try { await channex.ackRevision(rev.id, fetchImpl); } catch (e) { await log(hotel.id, 'bookings', 'failed', 1, `Saved, but acknowledge failed: ${e.message}`); }
  }
  await one(`UPDATE ota_sync SET last_booking_poll_at = now() WHERE hotel_id = $1 RETURNING hotel_id`, [hotel.id]);
  if (out.revisions) {
    await log(hotel.id, 'bookings', 'sent', out.revisions, out.waiting ? `${out.waiting} waiting (see OTA bookings)` : null);
    bus.emit('rates.changed', { hotelId: hotel.id }); // availability changed: tell the other OTAs soon
  }
  return out;
}

// ---------------------------------------------------------------
// Background
// ---------------------------------------------------------------
const soon = new Set();
bus.on('rates.changed', ({ hotelId }) => soon.add(Number(hotelId)));

async function liveHotels(ids = null) {
  const rows = await many(
    `SELECT h.* FROM hotels h JOIN ota_sync s ON s.hotel_id = h.id
      WHERE s.enabled AND s.status = 'live' AND s.property_id IS NOT NULL AND h.subscription_status IN ('trial','active','past_due')
            ${ids ? 'AND h.id = ANY($1::bigint[])' : ''}`, ids ? [ids] : []);
  return rows.filter((h) => rateGuardAddon(h));
}

/** Push rates: hotels whose rates just changed (every minute) or every live hotel (every few minutes). */
export async function otaSyncTick({ all = false, fetchImpl } = {}) {
  if (!channex.apiKey()) { soon.clear(); return []; }
  const ids = all ? null : [...soon];
  soon.clear();
  if (ids && !ids.length) return [];
  const out = [];
  for (const h of await liveHotels(ids)) {
    try { out.push({ hotel_id: h.id, ...(await syncHotel(h, { fetchImpl })) }); } catch (e) { console.error(`ota sync failed for hotel ${h.id}:`, e.message); }
  }
  return out;
}

/** New OTA bookings for every live hotel. Run every minute. */
export async function otaBookingsTick({ fetchImpl } = {}) {
  if (!channex.apiKey()) return [];
  const out = [];
  for (const h of await liveHotels()) {
    try { out.push({ hotel_id: h.id, ...(await pollBookings(h, { fetchImpl })) }); } catch (e) { console.error(`ota bookings failed for hotel ${h.id}:`, e.message); }
  }
  return out;
}
