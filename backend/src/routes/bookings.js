import { Router } from 'express';
import { z } from 'zod';
import { one, many, tx } from '../db.js';
import { parse, idParam } from '../lib/validate.js';
import { requireStaff, requirePerm, assertPerm, can } from '../middleware/auth.js';
import { notFound, badRequest, conflict } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { nextBookingRef } from '../lib/sequences.js';
import { hotelToday, addDays, DATE_RE, nightsBetween } from '../lib/dates.js';
import { postRoomNights, folioTotals, loadFolio, voidUndeliveredCharges } from '../lib/folio.js';
import { guestSchema, createGuest } from './guests.js';
import { issueInvoice } from './folios.js';
import { queueNotification, queueToPhones } from '../lib/notify.js';
import { normalizePhone } from '../lib/messages.js';
import { upsertHkTask } from '../lib/hk.js';
import { taxOn, taxSettings, roomTaxRate } from '../lib/money.js';
import { nightlyRates, quoteNights, quoteStay, flatRates } from '../lib/rates.js';

export const OTA_SOURCES = ['makemytrip', 'goibibo', 'oyo', 'booking_com', 'agoda', 'airbnb', 'expedia', 'channel_manager'];
export const BOOKING_SOURCES = ['walk_in', 'phone', 'direct_online', 'google', 'staff', 'ota', 'corporate', 'other', ...OTA_SOURCES];

const r = Router();
r.use(['/bookings', '/stays', '/calendar', '/frontdesk', '/availability'], requireStaff);

const date = z.string().regex(DATE_RE, 'Use YYYY-MM-DD');

// ---------------------------------------------------------------
// Availability
// ---------------------------------------------------------------
/**
 * Per room type: sellable rooms, rooms booked in [from,to), and the specific free rooms.
 * Unallocated stays (no room yet) still consume type inventory, preventing overbooking.
 */
export async function availability(db, hotelId, from, to, excludeStayId = null) {
  const types = await db.many(
    `SELECT rt.id, rt.name, rt.base_rate_paise, rt.extra_person_rate_paise, rt.base_occupancy, rt.max_occupancy, rt.amenities, rt.description,
            (SELECT count(*)::int FROM rooms r WHERE r.room_type_id = rt.id AND r.active AND r.hk_status <> 'out_of_order') AS total_rooms,
            (SELECT count(*)::int FROM stays s WHERE s.room_type_id = rt.id AND s.status IN ('reserved','checked_in')
                AND s.check_in_date < $3 AND s.check_out_date > $2 AND ($4::bigint IS NULL OR s.id <> $4)) AS booked
       FROM room_types rt WHERE rt.hotel_id = $1 AND rt.active ORDER BY rt.base_rate_paise`, [hotelId, from, to, excludeStayId]);
  const freeRooms = await db.many(
    `SELECT r.id, r.number, r.floor, r.room_type_id, r.hk_status FROM rooms r
      WHERE r.hotel_id = $1 AND r.active AND r.hk_status <> 'out_of_order'
        AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.room_id = r.id AND s.status IN ('reserved','checked_in')
                         AND s.check_in_date < $3 AND s.check_out_date > $2 AND ($4::bigint IS NULL OR s.id <> $4))
      ORDER BY r.number`, [hotelId, from, to, excludeStayId]);
  // Date-wise price of the stay from the rate calendar (base rate where no date is set).
  const grid = await nightlyRates(db, hotelId, from, to, types);
  return types.map((t) => {
    const q = quoteNights(grid.get(Number(t.id)));
    return {
      ...t,
      available: Math.max(0, t.total_rooms - t.booked),
      free_rooms: freeRooms.filter((x) => x.room_type_id === t.id),
      rate_paise: q.avg_paise, // average per night for these dates
      stay_total_paise: q.total_paise,
      rates_vary: !flatRates(q.nightly_rates),
      nightly: grid.get(Number(t.id)).map((n) => ({ date: n.date, rate_paise: n.rate_paise })),
      closed_reason: q.closed_reason,
    };
  });
}

r.get('/availability', requirePerm('bookings.view'), async (req, res) => {
  const from = parse(date, req.query.from);
  const to = parse(date, req.query.to);
  if (to <= from) throw badRequest('Check-out must be after check-in');
  res.json(await availability({ many }, req.hotelId, from, to));
});

// ---------------------------------------------------------------
// Create booking
// ---------------------------------------------------------------
const stayInput = z.object({
  room_type_id: z.number().int(),
  room_id: z.number().int().nullable().optional(),
  check_in_date: date,
  check_out_date: date,
  adults: z.number().int().min(1).default(1),
  children: z.number().int().min(0).default(0),
  nightly_rate_paise: z.number().int().min(0).optional(),
  guest_id: z.number().int().optional(),
  guest: guestSchema.optional(), // individual guest for group bookings
});

const bookingInput = z.object({
  guest_id: z.number().int().optional(),
  guest: guestSchema.optional(),
  source: z.enum(BOOKING_SOURCES).default('staff'),
  status: z.enum(['requested', 'confirmed']).default('confirmed'),
  special_requests: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  group_name: z.string().optional().nullable(),
  stays: z.array(stayInput).min(1).max(50),
  deposit: z.object({
    amount_paise: z.number().int().positive(),
    method: z.enum(['cash', 'card', 'upi', 'online', 'bank_transfer', 'other']),
    reference: z.string().optional().nullable(),
  }).optional(),
  check_in_now: z.boolean().default(false), // walk-in convenience
}).refine((b) => b.guest_id || b.guest, { message: 'Guest is required', path: ['guest'] });

/**
 * Validate one stay against room type/room and compute pricing. Throws on problems.
 * Price: the rate calendar, night by night, unless a nightly rate is typed in (needs rates.override).
 * With checkRate = false only the room / availability checks run (confirming a request, moving a room).
 */
async function prepareStay(db, req, s, excludeStayId = null, { checkRate = true } = {}) {
  if (s.check_out_date <= s.check_in_date) throw badRequest('Check-out must be after check-in');
  if (nightsBetween(s.check_in_date, s.check_out_date) > 90) throw badRequest('Stays longer than 90 nights are not supported');
  const rt = await db.one('SELECT * FROM room_types WHERE id = $1 AND hotel_id = $2 AND active', [s.room_type_id, req.hotelId]);
  if (!rt) throw badRequest('Unknown room type');
  if (s.adults + (s.children || 0) > rt.max_occupancy) throw badRequest(`${rt.name} allows max ${rt.max_occupancy} guests`);
  if (s.room_id) {
    const room = await db.one('SELECT * FROM rooms WHERE id = $1 AND hotel_id = $2 AND active', [s.room_id, req.hotelId]);
    if (!room) throw badRequest('Unknown room');
    if (room.room_type_id !== rt.id) throw badRequest(`Room ${room.number} is not a ${rt.name}`);
    if (room.hk_status === 'out_of_order') throw conflict(`Room ${room.number} is out of order`);
    const clash = await db.one(
      `SELECT s.id, b.ref FROM stays s JOIN bookings b ON b.id = s.booking_id
        WHERE s.room_id = $1 AND s.status IN ('reserved','checked_in') AND s.check_in_date < $3 AND s.check_out_date > $2
          AND ($4::bigint IS NULL OR s.id <> $4) LIMIT 1`, [s.room_id, s.check_in_date, s.check_out_date, excludeStayId]);
    if (clash) throw conflict(`Room ${room.number} is already booked on these dates (booking ${clash.ref})`);
  } else {
    const avail = await availability(db, req.hotelId, s.check_in_date, s.check_out_date, excludeStayId);
    const t = avail.find((a) => a.id === rt.id);
    if (!t || t.available < 1) throw conflict(`No ${rt.name} rooms available for these dates`);
  }
  const extraPersons = Math.max(0, s.adults - rt.base_occupancy);
  const extra = extraPersons * rt.extra_person_rate_paise;
  if (!checkRate) return { rt, rate: s.nightly_rate_paise, nightly_rates: s.nightly_rates ?? null, extra, warnings: [] };
  const q = await quoteStay(db, req.hotelId, rt, s.check_in_date, s.check_out_date);
  const flat = flatRates(q.nightly_rates);
  const warnings = q.closed_reason ? [`${rt.name}: ${q.closed_reason} (booked by staff anyway)`] : [];
  // A typed rate equal to the calendar's (flat) rate is not an override.
  if (s.nightly_rate_paise === undefined || s.nightly_rate_paise === null || (flat && s.nightly_rate_paise === q.avg_paise)) {
    return { rt, rate: q.avg_paise, nightly_rates: flat ? null : q.nightly_rates, extra, warnings };
  }
  assertPerm(req, 'rates.override', 'You are not allowed to change the room rate');
  return { rt, rate: s.nightly_rate_paise, nightly_rates: null, extra, warnings };
}

r.post('/bookings', requirePerm('bookings.create'), async (req, res) => {
  const b = parse(bookingInput, req.body);
  const today = hotelToday(req.hotel.timezone);
  const result = await tx(async (db) => {
    let guestId = b.guest_id;
    if (guestId) {
      if (!(await db.one('SELECT id FROM guests WHERE id = $1 AND hotel_id = $2', [guestId, req.hotelId]))) throw badRequest('Unknown guest');
    } else {
      guestId = (await createGuest(db, req.hotelId, b.guest)).id;
    }
    // Same room requested twice in one booking with overlapping dates
    const seen = b.stays.filter((s) => s.room_id);
    for (let i = 0; i < seen.length; i++) for (let j = i + 1; j < seen.length; j++) {
      if (seen[i].room_id === seen[j].room_id && seen[i].check_in_date < seen[j].check_out_date && seen[j].check_in_date < seen[i].check_out_date) {
        throw conflict('The same room is selected twice for overlapping dates');
      }
    }
    const ref = await nextBookingRef(db, req.hotelId);
    const booking = await db.one(
      `INSERT INTO bookings (hotel_id, ref, guest_id, source, status, special_requests, notes, group_name, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [req.hotelId, ref, guestId, b.source, b.status, b.special_requests, b.notes, b.group_name, req.user.id]);
    const stays = [];
    const warnings = [];
    for (const s of b.stays) {
      const { rate, extra, nightly_rates, warnings: w } = await prepareStay(db, req, s);
      warnings.push(...w);
      let stayGuest = s.guest_id || guestId;
      if (s.guest) stayGuest = (await createGuest(db, req.hotelId, s.guest)).id;
      const stay = await db.one(
        `INSERT INTO stays (hotel_id, booking_id, guest_id, room_type_id, room_id, check_in_date, check_out_date,
                            adults, children, nightly_rate_paise, extra_person_paise, status, nightly_rates)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [req.hotelId, booking.id, stayGuest, s.room_type_id, s.room_id || null, s.check_in_date, s.check_out_date,
          s.adults, s.children, rate, extra, b.status === 'requested' ? 'tentative' : 'reserved', nightly_rates ? JSON.stringify(nightly_rates) : null]);
      const folio = await db.one(
        `INSERT INTO folios (hotel_id, kind, stay_id, booking_id, guest_id) VALUES ($1,'stay',$2,$3,$4) RETURNING id`,
        [req.hotelId, stay.id, booking.id, stayGuest]);
      stays.push({ ...stay, folio_id: folio.id });
    }
    if (b.deposit) {
      assertPerm(req, 'payments.record');
      await db.query(
        `INSERT INTO payments (hotel_id, folio_id, kind, method, amount_paise, reference, received_by)
         VALUES ($1,$2,'deposit',$3,$4,$5,$6)`,
        [req.hotelId, stays[0].folio_id, b.deposit.method, b.deposit.amount_paise, b.deposit.reference, req.user.id]);
    }
    await audit(req, 'booking.created', 'booking', booking.id,
      { ref, stays: stays.length, source: b.source, deposit_paise: b.deposit?.amount_paise || 0 }, db);
    return { booking, stays, warnings };
  });

  const warnings = [...result.warnings];
  if (b.check_in_now && b.status === 'confirmed') {
    for (const s of result.stays) {
      if (s.check_in_date !== today || !s.room_id) continue;
      try { await checkIn(req, s.id, {}); } catch (e) { warnings.push(`Booking saved but check-in failed: ${e.message}`); }
    }
  }
  const g = await one('SELECT full_name, phone, email FROM guests WHERE id = $1', [result.booking.guest_id]);
  if (b.status === 'confirmed') {
    await queueNotification(req.hotelId, g, 'booking_confirmation', {
      ref: result.booking.ref, hotel: req.hotel.name, check_in: result.stays[0].check_in_date, check_out: result.stays[0].check_out_date,
    });
  }
  // Advance taken with the booking: the guest gets a receipt message too (same as an online advance).
  if (b.deposit?.amount_paise > 0) {
    await queueNotification(req.hotelId, g, 'deposit_received', { amount_paise: b.deposit.amount_paise, ref: result.booking.ref, hotel: req.hotel.name });
  }
  res.status(201).json({ ...(await loadBooking(req.hotelId, result.booking.id)), warnings });
});

// ---------------------------------------------------------------
// Read
// ---------------------------------------------------------------
/** What the booking is really doing, from its stays: the stored status only knows requested/confirmed/cancelled. */
export function bookingDisplayStatus(status, stayStatuses) {
  if (status === 'cancelled' || status === 'requested') return status;
  const live = stayStatuses.filter((x) => x !== 'cancelled');
  if (!live.length) return status;
  if (live.includes('checked_in')) return 'checked_in';
  if (live.every((x) => x === 'checked_out')) return 'checked_out';
  if (live.every((x) => x === 'no_show')) return 'no_show';
  if (live.includes('checked_out')) return 'checked_in'; // part of the group has left, the rest are still to come
  return status;
}

async function loadBooking(hotelId, id) {
  const booking = await one(
    `SELECT b.*, g.full_name AS guest_name, g.phone AS guest_phone, g.email AS guest_email, u.name AS created_by_name
       FROM bookings b JOIN guests g ON g.id = b.guest_id LEFT JOIN users u ON u.id = b.created_by
      WHERE b.id = $1 AND b.hotel_id = $2`, [id, hotelId]);
  if (!booking) return null;
  booking.stays = await many(
    `SELECT s.*, rt.name AS room_type, r.number AS room_number, r.hk_status, g.full_name AS guest_name, f.id AS folio_id, f.status AS folio_status
       FROM stays s JOIN room_types rt ON rt.id = s.room_type_id LEFT JOIN rooms r ON r.id = s.room_id
       JOIN guests g ON g.id = s.guest_id LEFT JOIN folios f ON f.stay_id = s.id
      WHERE s.booking_id = $1 ORDER BY s.id`, [id]);
  for (const s of booking.stays) if (s.folio_id) s.folio_totals = await folioTotals({ one }, s.folio_id);
  booking.display_status = bookingDisplayStatus(booking.status, booking.stays.map((s) => s.status));
  return booking;
}

r.get('/bookings', requirePerm('bookings.view'), async (req, res) => {
  const { status, from, to, q, source } = req.query;
  const vals = [req.hotelId];
  const conds = ['b.hotel_id = $1'];
  // In house / checked out / no-show come from the stays (the stored status only knows requested/confirmed/cancelled).
  if (status === 'checked_in') conds.push(`b.status = 'confirmed' AND EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = b.id AND s.status = 'checked_in')`);
  else if (status === 'checked_out' || status === 'no_show') {
    vals.push(status);
    conds.push(`b.status = 'confirmed' AND EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = b.id AND s.status <> 'cancelled')
                AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = b.id AND s.status NOT IN ('cancelled', $${vals.length}))`);
  } else if (status) { vals.push(status); conds.push(`b.status = $${vals.length}`); }
  if (source) { vals.push(source); conds.push(`b.source = $${vals.length}`); }
  if (from) { vals.push(from); conds.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = b.id AND s.check_out_date > $${vals.length})`); }
  if (to) { vals.push(to); conds.push(`EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = b.id AND s.check_in_date < $${vals.length})`); }
  if (q) {
    vals.push(`%${String(q).toLowerCase()}%`);
    const digits = String(q).replace(/\D/g, '');
    vals.push(digits.length >= 3 ? `%${digits}%` : null);
    conds.push(`(lower(b.ref) LIKE $${vals.length - 1} OR lower(g.full_name) LIKE $${vals.length - 1} OR g.phone LIKE $${vals.length - 1}
                 OR ($${vals.length}::text IS NOT NULL AND regexp_replace(COALESCE(g.phone,''), '\\D', '', 'g') LIKE $${vals.length}))`);
  }
  const rows = await many(
    `SELECT b.*, g.full_name AS guest_name, g.phone AS guest_phone,
            min(s.check_in_date) AS check_in_date, max(s.check_out_date) AS check_out_date, count(s.id)::int AS room_count,
            string_agg(DISTINCT r.number, ', ') AS rooms, string_agg(DISTINCT s.status, ',') AS stay_statuses
       FROM bookings b JOIN guests g ON g.id = b.guest_id
       LEFT JOIN stays s ON s.booking_id = b.id LEFT JOIN rooms r ON r.id = s.room_id
      WHERE ${conds.join(' AND ')}
      GROUP BY b.id, g.full_name, g.phone ORDER BY min(s.check_in_date) DESC NULLS LAST, b.id DESC LIMIT 200`, vals);
  res.json(rows.map((b) => ({ ...b, display_status: bookingDisplayStatus(b.status, (b.stay_statuses || '').split(',')) })));
});

r.get('/bookings/:id', requirePerm('bookings.view'), async (req, res) => {
  const b = await loadBooking(req.hotelId, idParam(req.params.id));
  if (!b) throw notFound();
  res.json(b);
});

r.patch('/bookings/:id', requirePerm('bookings.modify'), async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({
    special_requests: z.string().nullable().optional(), notes: z.string().nullable().optional(),
    group_name: z.string().nullable().optional(), source: z.enum(BOOKING_SOURCES).optional(),
  }), req.body);
  const keys = Object.keys(b);
  if (keys.length) {
    const row = await one(`UPDATE bookings SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}
      WHERE id = $${keys.length + 1} AND hotel_id = $${keys.length + 2} RETURNING id`, [...keys.map((k) => b[k]), id, req.hotelId]);
    if (!row) throw notFound();
    await audit(req, 'booking.updated', 'booking', id, { changed: keys });
  }
  res.json(await loadBooking(req.hotelId, id));
});

// Confirm an online booking request: tentative stays become reserved (overlap constraint enforced here)
r.post('/bookings/:id/confirm', requirePerm('bookings.create'), async (req, res) => {
  const id = idParam(req.params.id);
  await tx(async (db) => {
    const bk = await db.one(`SELECT * FROM bookings WHERE id = $1 AND hotel_id = $2 FOR UPDATE`, [id, req.hotelId]);
    if (!bk) throw notFound();
    if (bk.status !== 'requested') throw badRequest('Only requested bookings can be confirmed');
    const stays = await db.many(`SELECT * FROM stays WHERE booking_id = $1 AND status = 'tentative'`, [id]);
    for (const s of stays) {
      await prepareStay(db, req, { ...s, nightly_rate_paise: s.nightly_rate_paise, children: s.children }, s.id, { checkRate: false });
      await db.query(`UPDATE stays SET status = 'reserved' WHERE id = $1`, [s.id]);
    }
    await db.query(`UPDATE bookings SET status = 'confirmed' WHERE id = $1`, [id]);
    await audit(req, 'booking.confirmed', 'booking', id, {}, db);
  });
  const bk = await loadBooking(req.hotelId, id);
  await queueNotification(req.hotelId, { phone: bk.guest_phone, email: bk.guest_email, full_name: bk.guest_name }, 'booking_confirmation',
    { ref: bk.ref, hotel: req.hotel.name, check_in: bk.stays[0]?.check_in_date, check_out: bk.stays[0]?.check_out_date });
  res.json(bk);
});

r.post('/bookings/:id/cancel', requirePerm('bookings.cancel'), async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ reason: z.string().min(2), cancellation_fee_paise: z.number().int().min(0).default(0) }), req.body);
  await tx(async (db) => {
    const bk = await db.one(`SELECT * FROM bookings WHERE id = $1 AND hotel_id = $2 FOR UPDATE`, [id, req.hotelId]);
    if (!bk) throw notFound();
    if (bk.status === 'cancelled') throw badRequest('Booking is already cancelled');
    const live = await db.one(`SELECT count(*)::int AS n FROM stays WHERE booking_id = $1 AND status IN ('checked_in','checked_out')`, [id]);
    if (live.n) throw conflict('Booking has stays already checked in; check out or cancel individual reserved rooms instead');
    const cancelled = await db.many(`UPDATE stays SET status = 'cancelled' WHERE booking_id = $1 AND status IN ('tentative','reserved') RETURNING id`, [id]);
    await db.query(`UPDATE bookings SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2 WHERE id = $1`, [id, b.reason]);
    const voided = { lines: 0, amount_paise: 0 };
    for (const st of cancelled) {
      const v = await voidUndeliveredCharges(db, st.id, req.user.id, 'Booking cancelled before check-in');
      voided.lines += v.lines; voided.amount_paise += v.amount_paise;
    }
    if (b.cancellation_fee_paise > 0) {
      const f = await db.one(`SELECT f.id FROM folios f JOIN stays s ON s.id = f.stay_id WHERE s.booking_id = $1 ORDER BY f.id LIMIT 1`, [id]);
      const ts = taxSettings(req.hotel);
      await db.query(
        `INSERT INTO folio_lines (hotel_id, folio_id, category, description, hsn_sac, unit_price_paise, amount_paise, tax_rate, tax_paise,
                                  business_date, source_type, created_by)
         VALUES ($1,$2,'service','Cancellation charge',$3,$4,$4,$5,$6,$7,'cancellation_fee',$8)`,
        [req.hotelId, f.id, ts.service_sac, b.cancellation_fee_paise, ts.service_rate, taxOn(b.cancellation_fee_paise, ts.service_rate),
          hotelToday(req.hotel.timezone), req.user.id]);
    }
    await audit(req, 'booking.cancelled', 'booking', id, { ...b, voided_charges: voided }, db);
  });
  res.json(await loadBooking(req.hotelId, id));
});

// ---------------------------------------------------------------
// Stay operations
// ---------------------------------------------------------------
async function loadStay(db, hotelId, id, lock = false) {
  return db.one(
    `SELECT s.*, r.number AS room_number, f.id AS folio_id FROM stays s
       LEFT JOIN rooms r ON r.id = s.room_id LEFT JOIN folios f ON f.stay_id = s.id
      WHERE s.id = $1 AND s.hotel_id = $2 ${lock ? 'FOR UPDATE OF s' : ''}`, [id, hotelId]);
}

r.patch('/stays/:id', requirePerm('bookings.modify'), async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({
    room_id: z.number().int().nullable().optional(),
    room_type_id: z.number().int().optional(),
    check_in_date: date.optional(),
    check_out_date: date.optional(),
    adults: z.number().int().min(1).optional(),
    children: z.number().int().min(0).optional(),
    nightly_rate_paise: z.number().int().min(0).optional(),
    reason: z.string().optional(),
  }), req.body);
  const today = hotelToday(req.hotel.timezone);
  await tx(async (db) => {
    const s = await loadStay(db, req.hotelId, id, true);
    if (!s) throw notFound();
    if (!['tentative', 'reserved', 'checked_in'].includes(s.status)) throw badRequest(`Cannot modify a ${s.status} stay`);
    if (s.status === 'checked_in' && b.check_in_date && b.check_in_date !== s.check_in_date) throw badRequest('Guest is already checked in; check-in date cannot change');
    if (s.status === 'checked_in' && b.check_out_date && b.check_out_date < today) throw badRequest('Check-out date cannot be in the past');
    const next = {
      room_type_id: b.room_type_id ?? s.room_type_id,
      room_id: b.room_id !== undefined ? b.room_id : s.room_id,
      check_in_date: b.check_in_date ?? s.check_in_date,
      check_out_date: b.check_out_date ?? s.check_out_date,
      adults: b.adults ?? s.adults,
      children: b.children ?? s.children,
      nightly_rate_paise: b.nightly_rate_paise ?? (b.room_type_id && b.room_type_id !== s.room_type_id ? undefined : s.nightly_rate_paise),
    };
    if (s.status === 'checked_in' && !next.room_id) throw badRequest('A checked-in guest must have a room');
    // Price: a typed rate (needs rates.override) fixes every night. Otherwise a new room type is priced from the
    // rate calendar; new dates keep the nights already agreed and take calendar rates only for added nights.
    const typeChanged = next.room_type_id !== s.room_type_id;
    const datesChanged = next.check_in_date !== s.check_in_date || next.check_out_date !== s.check_out_date;
    const rateTyped = b.nightly_rate_paise !== undefined && b.nightly_rate_paise !== s.nightly_rate_paise;
    if (rateTyped) assertPerm(req, 'rates.override', 'You are not allowed to change the room rate');
    const checked = await prepareStay(db, req, { ...next, nightly_rate_paise: undefined }, id);
    let rateForCheck = s.nightly_rate_paise;
    let nightly = s.nightly_rates;
    if (rateTyped) {
      rateForCheck = b.nightly_rate_paise; nightly = null;
    } else if (typeChanged) {
      rateForCheck = checked.rate; nightly = checked.nightly_rates;
    } else if (datesChanged && s.nightly_rates) {
      const fresh = (await quoteStay(db, req.hotelId, checked.rt, next.check_in_date, next.check_out_date)).nightly_rates;
      nightly = Object.fromEntries(Object.keys(fresh).map((d) => [d, s.nightly_rates[d] ?? fresh[d]]));
      const vals = Object.values(nightly);
      rateForCheck = Math.round(vals.reduce((a, x) => a + x, 0) / vals.length);
      if (flatRates(nightly)) nightly = null;
    }
    const extra = checked.extra;
    await db.query(
      `UPDATE stays SET room_type_id=$1, room_id=$2, check_in_date=$3, check_out_date=$4, adults=$5, children=$6,
              nightly_rate_paise=$7, extra_person_paise=$8, nightly_rates=$10 WHERE id = $9`,
      [next.room_type_id, next.room_id, next.check_in_date, next.check_out_date, next.adults, next.children, rateForCheck, extra, id,
        nightly ? JSON.stringify(nightly) : null]);
    // Room move while in house: old room needs cleaning
    if (s.status === 'checked_in' && s.room_id && next.room_id !== s.room_id) {
      await db.query(`UPDATE rooms SET hk_status = 'dirty' WHERE id = $1`, [s.room_id]);
      await upsertHkTask(db, { hotelId: req.hotelId, roomId: s.room_id, priority: 'normal', trigger: 'system', notes: 'Room change — guest moved out', createdBy: req.user.id });
    }
    // Shortened stay: void room-night charges posted for nights that no longer exist
    if (next.check_out_date < s.check_out_date) {
      await db.query(
        `UPDATE folio_lines SET voided_at = now(), voided_by = $1, void_reason = 'Stay shortened'
          WHERE source_type = 'stay_night' AND source_id = $2 AND business_date >= $3 AND voided_at IS NULL`,
        [req.user.id, id, next.check_out_date]);
    }
    await audit(req, 'stay.modified', 'stay', id, {
      booking_id: s.booking_id, reason: b.reason,
      from: { room_id: s.room_id, check_in: s.check_in_date, check_out: s.check_out_date, rate: s.nightly_rate_paise },
      to: { room_id: next.room_id, check_in: next.check_in_date, check_out: next.check_out_date, rate: rateForCheck },
    }, db);
  });
  res.json(await loadStay({ one }, req.hotelId, id));
});

export async function checkIn(req, stayId, opts) {
  const today = hotelToday(req.hotel.timezone);
  return tx(async (db) => {
    const s = await loadStay(db, req.hotelId, stayId, true);
    if (!s) throw notFound();
    if (s.status !== 'reserved') throw badRequest(s.status === 'tentative' ? 'Confirm the booking first' : `Stay is ${s.status}`);
    if (s.check_in_date > today) throw badRequest(`This stay starts on ${s.check_in_date}. Change the dates to check in early.`);
    if (s.check_out_date <= today) throw badRequest('Stay dates are in the past; modify the dates first');
    let roomId = opts.room_id || s.room_id;
    if (!roomId) throw badRequest('Assign a room before check-in');
    if (opts.room_id && opts.room_id !== s.room_id) {
      await prepareStay(db, req, { ...s, room_id: opts.room_id }, s.id, { checkRate: false });
      await db.query('UPDATE stays SET room_id = $1 WHERE id = $2', [opts.room_id, s.id]);
    }
    const room = await db.one('SELECT * FROM rooms WHERE id = $1', [roomId]);
    if (!['ready', 'inspected'].includes(room.hk_status) && !opts.force) {
      throw conflict(`Room ${room.number} is ${room.hk_status.replace('_', ' ')}. Mark it ready or check in anyway.`, { needs_force: true });
    }
    const occupied = await db.one(`SELECT id FROM stays WHERE room_id = $1 AND status = 'checked_in' AND id <> $2`, [roomId, s.id]);
    if (occupied) throw conflict(`Room ${room.number} still has a guest checked in`);
    const guest = await db.one('SELECT * FROM guests WHERE id = $1', [s.guest_id]);
    if (req.hotel.settings?.require_id_at_checkin !== false && !guest.id_number && !opts.skip_id) {
      throw badRequest('Guest ID details are required at check-in', { needs_id: true });
    }
    const pin = String(Math.floor(1000 + Math.random() * 9000));
    await db.query(
      `UPDATE stays SET status = 'checked_in', checked_in_at = now(), checked_in_by = $1, portal_pin = $2, early_check_in = $3 WHERE id = $4`,
      [req.user.id, pin, !!opts.early, s.id]);
    const fresh = { ...s, room_id: roomId, room_number: room.number };
    await postRoomNights(db, req.hotel, fresh, s.folio_id, today, req.user.id);
    await audit(req, 'stay.checked_in', 'stay', s.id, { booking_id: s.booking_id, room: room.number, forced: !!opts.force }, db);
    return { ...fresh, portal_pin: pin, status: 'checked_in' };
  });
}

r.post('/stays/:id/checkin', requirePerm('bookings.checkin'), async (req, res) => {
  const b = parse(z.object({
    room_id: z.number().int().optional(), force: z.boolean().default(false), early: z.boolean().default(false), skip_id: z.boolean().default(false),
  }), req.body || {});
  const stay = await checkIn(req, idParam(req.params.id), b);
  const g = await one('SELECT full_name, phone, email FROM guests WHERE id = $1', [stay.guest_id]);
  const bk = await one('SELECT ref FROM bookings WHERE id = $1', [stay.booking_id]);
  await queueNotification(req.hotelId, g, 'checkin_confirmation', { hotel: req.hotel.name, room: stay.room_number, ref: bk?.ref, check_out: stay.check_out_date });
  res.json(stay);
});

r.post('/stays/:id/checkout', requirePerm('bookings.checkout'), async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({
    allow_balance: z.boolean().default(false), late: z.boolean().default(false), issue_invoice: z.boolean().default(true),
  }), req.body || {});
  const today = hotelToday(req.hotel.timezone);
  const out = await tx(async (db) => {
    const s = await loadStay(db, req.hotelId, id, true);
    if (!s) throw notFound();
    if (s.status !== 'checked_in') throw badRequest(`Stay is ${s.status}`);
    // Early departure: shorten the stay to today (min 1 night)
    let checkOutDate = s.check_out_date;
    if (today < s.check_out_date) {
      checkOutDate = today > s.check_in_date ? today : addDays(s.check_in_date, 1);
      if (checkOutDate !== s.check_out_date) {
        await db.query('UPDATE stays SET check_out_date = $1 WHERE id = $2', [checkOutDate, id]);
        await db.query(
          `UPDATE folio_lines SET voided_at = now(), voided_by = $1, void_reason = 'Early departure'
            WHERE source_type = 'stay_night' AND source_id = $2 AND business_date >= $3 AND voided_at IS NULL`, [req.user.id, id, checkOutDate]);
      }
    }
    await postRoomNights(db, req.hotel, { ...s, check_out_date: checkOutDate }, s.folio_id, addDays(checkOutDate, -1), req.user.id);
    const pendingOrders = await db.many(
      `SELECT order_no, status FROM orders WHERE stay_id = $1 AND status <> 'cancelled' AND settlement = 'unsettled'`, [id]);
    if (pendingOrders.length) {
      throw conflict(`Unsettled food orders: ${pendingOrders.map((o) => o.order_no).join(', ')}. Post them to the room or settle them first.`,
        { pending_orders: pendingOrders });
    }
    const totals = await folioTotals(db, s.folio_id);
    if (totals.balance_paise > 0 && !b.allow_balance) {
      throw conflict(`Pending balance of ₹${(totals.balance_paise / 100).toFixed(2)}. Collect payment before checkout.`,
        { balance_paise: totals.balance_paise });
    }
    if (totals.balance_paise > 0) assertPerm(req, 'payments.refund', 'Only a manager can check out with an unpaid balance');
    // Food already charged to this room but never marked delivered by the kitchen: the guest is leaving and the
    // charge is on the bill, so close the order instead of leaving it "in progress" on the front desk forever.
    const closedOrders = await db.many(
      `UPDATE orders SET status = 'delivered', status_changed_at = now()
        WHERE stay_id = $1 AND settlement = 'room_posted' AND status NOT IN ('delivered','cancelled')
        RETURNING id, order_no`, [id]);
    if (closedOrders.length) {
      await db.query(`UPDATE kots SET status = 'delivered' WHERE order_id = ANY($1::bigint[]) AND status NOT IN ('delivered','cancelled')`,
        [closedOrders.map((o) => o.id)]);
    }
    await db.query(
      `UPDATE stays SET status = 'checked_out', checked_out_at = now(), checked_out_by = $1, late_check_out = $2, portal_pin = NULL WHERE id = $3`,
      [req.user.id, b.late, id]);
    await db.query(`UPDATE rooms SET hk_status = 'dirty' WHERE id = $1`, [s.room_id]);
    const arrivingToday = await db.one(
      `SELECT id FROM stays WHERE room_id = $1 AND status = 'reserved' AND check_in_date = $2`, [s.room_id, today]);
    const hk = await upsertHkTask(db, {
      hotelId: req.hotelId, roomId: s.room_id, priority: arrivingToday ? 'urgent' : 'high', trigger: 'checkout',
      notes: arrivingToday ? 'Checkout clean — arrival expected today' : 'Checkout clean', createdBy: req.user.id,
    });
    let invoice = null;
    if (b.issue_invoice && totals.balance_paise <= 0) invoice = await issueInvoice(db, req, s.folio_id);
    await audit(req, 'stay.checked_out', 'stay', id,
      { booking_id: s.booking_id, room: s.room_number, balance_paise: totals.balance_paise, early: checkOutDate !== s.check_out_date,
        closed_orders: closedOrders.map((o) => o.order_no) }, db);
    return { stay_id: id, totals, invoice, closed_orders: closedOrders.map((o) => o.order_no), room_id: s.room_id, room_number: s.room_number, arriving_today: !!arrivingToday, hk_task: hk.task };
  });
  // Tell housekeeping / maintenance (no login) on their phones that the room is free to clean and check.
  if (req.hotel.settings?.checkout_alert !== false) {
    const open = await one(`SELECT count(*)::int AS n FROM maintenance_requests WHERE room_id = $1 AND status IN ('open','in_progress')`, [out.room_id]);
    const note = [
      out.arriving_today ? 'A guest arrives in this room today, please clean it first.' : 'Please clean the room and check that everything works.',
      open.n ? `${open.n} open maintenance issue(s) on this room.` : '',
    ].filter(Boolean).join(' ');
    // 1) The cleaning job goes to the housekeeping team numbers from Setup, with "Reply DONE <room>" so they can close
    //    it from WhatsApp (previously only the general staff numbers were told, so hotels that use team numbers got nothing).
    // 2) The general staff numbers still get the checkout notice (with any open maintenance), skipping anyone already told.
    const st = req.hotel.settings || {};
    const last10 = (p) => String(normalizePhone(p) || '').slice(-10);
    const hkPhones = st.team_alerts === false ? [] : [...new Set((st.staff_contacts || []).filter((c) => c.team === 'housekeeping').map((c) => normalizePhone(c.phone)).filter(Boolean))];
    const hkPayload = { task: 'cleaning', room: out.room_number, hotel: req.hotel.name, priority: out.hk_task?.priority || 'high', note };
    const channel = st.staff_alert_channel === 'sms' ? 'sms' : 'whatsapp';
    let told = await queueToPhones(req.hotelId, hkPhones, 'hk_task_alert_v2', hkPayload, channel);
    const others = (st.staff_alert_phones || []).filter((p) => !hkPhones.some((h) => last10(h) === last10(p)));
    if (others.length) told += await queueToPhones(req.hotelId, others, 'room_checkout_alert', { room: out.room_number, hotel: req.hotel.name, note }, channel);
    out.staff_alerted = told;
  }
  res.json({ ...out, folio: await loadFolio({ one, many }, req.hotelId, (await one('SELECT id FROM folios WHERE stay_id = $1', [id])).id) });
});

r.post('/stays/:id/cancel', requirePerm('bookings.cancel'), async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ reason: z.string().min(2) }), req.body);
  const s = await tx(async (db) => {
    const st = await db.one(`UPDATE stays SET status = 'cancelled' WHERE id = $1 AND hotel_id = $2 AND status IN ('tentative','reserved') RETURNING *`, [id, req.hotelId]);
    if (!st) throw badRequest('Only reserved stays can be cancelled');
    const voided = await voidUndeliveredCharges(db, id, req.user.id, 'Booking cancelled before check-in');
    const remaining = await db.one(`SELECT count(*)::int AS n FROM stays WHERE booking_id = $1 AND status <> 'cancelled'`, [st.booking_id]);
    if (!remaining.n) await db.query(`UPDATE bookings SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2 WHERE id = $1`, [st.booking_id, b.reason]);
    await audit(req, 'stay.cancelled', 'stay', id, { booking_id: st.booking_id, reason: b.reason, voided_charges: voided }, db);
    return st;
  });
  res.json(s);
});

r.post('/stays/:id/no-show', requirePerm('bookings.cancel'), async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ charge_first_night: z.boolean().default(false) }), req.body || {});
  const today = hotelToday(req.hotel.timezone);
  const s = await tx(async (db) => {
    const st = await loadStay(db, req.hotelId, id, true);
    if (!st || st.status !== 'reserved') throw badRequest('Only reserved stays can be marked no-show');
    if (st.check_in_date > today) throw badRequest('Arrival date has not come yet');
    await db.query(`UPDATE stays SET status = 'no_show' WHERE id = $1`, [id]);
    const voided = await voidUndeliveredCharges(db, id, req.user.id, 'Guest did not arrive (no-show)');
    if (b.charge_first_night) {
      // A forfeited first night is taxed like the room tariff it replaces.
      const ts = taxSettings(req.hotel);
      const tariff = Number(st.nightly_rate_paise) + Number(st.extra_person_paise || 0);
      const rate = roomTaxRate(req.hotel, tariff);
      await db.query(
        `INSERT INTO folio_lines (hotel_id, folio_id, category, description, hsn_sac, unit_price_paise, amount_paise, tax_rate, tax_paise,
                                  business_date, source_type, created_by)
         VALUES ($1,$2,'service','No-show charge',$3,$4,$4,$5,$6,$7,'no_show_fee',$8)`,
        [req.hotelId, st.folio_id, ts.room_sac, tariff, rate, taxOn(tariff, rate), today, req.user.id]);
    }
    await audit(req, 'stay.no_show', 'stay', id, { booking_id: st.booking_id, charged: b.charge_first_night, voided_charges: voided }, db);
    return st;
  });
  res.json({ ...s, status: 'no_show' });
});

// ---------------------------------------------------------------
// Calendar & front desk
// ---------------------------------------------------------------
r.get('/calendar', requirePerm('bookings.view'), async (req, res) => {
  const from = parse(date, req.query.from || hotelToday(req.hotel.timezone));
  const to = parse(date, req.query.to || addDays(from, 14));
  const rooms = await many(
    `SELECT r.id, r.number, r.floor, r.hk_status, rt.id AS room_type_id, rt.name AS room_type
       FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id WHERE r.hotel_id = $1 AND r.active ORDER BY rt.base_rate_paise, r.number`, [req.hotelId]);
  const stays = await many(
    `SELECT s.id, s.booking_id, b.ref, s.room_id, s.room_type_id, s.check_in_date, s.check_out_date, s.status, s.adults, s.children,
            g.full_name AS guest_name, b.source
       FROM stays s JOIN bookings b ON b.id = s.booking_id JOIN guests g ON g.id = s.guest_id
      WHERE s.hotel_id = $1 AND s.status IN ('tentative','reserved','checked_in','checked_out')
        AND s.check_in_date < $3 AND s.check_out_date > $2 ORDER BY s.check_in_date`, [req.hotelId, from, to]);
  res.json({ from, to, rooms, stays: stays.filter((s) => s.room_id), unallocated: stays.filter((s) => !s.room_id && s.status !== 'checked_out') });
});

r.get('/frontdesk', requirePerm('bookings.view'), async (req, res) => {
  const today = hotelToday(req.hotel.timezone);
  const base = `SELECT s.id, s.booking_id, b.ref, s.room_id, s.room_type_id, s.guest_id, r.number AS room_number, r.hk_status, rt.name AS room_type,
                       s.check_in_date, s.check_out_date, s.status, s.adults, s.children, g.full_name AS guest_name, g.phone AS guest_phone,
                       b.special_requests, f.id AS folio_id
                  FROM stays s JOIN bookings b ON b.id = s.booking_id JOIN guests g ON g.id = s.guest_id
                  JOIN room_types rt ON rt.id = s.room_type_id LEFT JOIN rooms r ON r.id = s.room_id
                  LEFT JOIN folios f ON f.stay_id = s.id WHERE s.hotel_id = $1`;
  const [arrivals, departures, inHouse, requested] = await Promise.all([
    many(`${base} AND s.status = 'reserved' AND s.check_in_date <= $2 ORDER BY s.check_in_date, g.full_name`, [req.hotelId, today]),
    many(`${base} AND s.status = 'checked_in' AND s.check_out_date <= $2 ORDER BY r.number`, [req.hotelId, today]),
    many(`${base} AND s.status = 'checked_in' ORDER BY r.number`, [req.hotelId]),
    many(`SELECT b.id, b.ref, b.created_at, g.full_name AS guest_name, g.phone AS guest_phone, min(s.check_in_date) AS check_in_date,
                 max(s.check_out_date) AS check_out_date, count(s.id)::int AS room_count
            FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN stays s ON s.booking_id = b.id
           WHERE b.hotel_id = $1 AND b.status = 'requested' GROUP BY b.id, g.full_name, g.phone ORDER BY b.created_at`, [req.hotelId]),
  ]);
  for (const d of departures) d.balance_paise = (await folioTotals({ one }, d.folio_id)).balance_paise;
  const rooms = await many(`SELECT hk_status, count(*)::int AS n FROM rooms WHERE hotel_id = $1 AND active GROUP BY hk_status`, [req.hotelId]);
  const totalRooms = rooms.reduce((a, x) => a + x.n, 0);
  res.json({
    today, arrivals, departures, in_house: inHouse, requested,
    counts: {
      total_rooms: totalRooms,
      occupied: inHouse.length,
      vacant: totalRooms - inHouse.length - (rooms.find((x) => x.hk_status === 'out_of_order')?.n || 0),
      out_of_order: rooms.find((x) => x.hk_status === 'out_of_order')?.n || 0,
      dirty: rooms.find((x) => x.hk_status === 'dirty')?.n || 0,
      arrivals_pending: arrivals.length,
      departures_pending: departures.length,
      unallocated_arrivals: arrivals.filter((a) => !a.room_id).length,
    },
  });
});

export default r;
