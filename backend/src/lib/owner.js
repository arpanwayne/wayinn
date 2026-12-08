// The owner on WhatsApp (Setup → Messages & payments → "Owner on WhatsApp"):
//  A. Live alerts on every event: new booking, check-in, check-out, cancel / no-show, payment, big discount,
//     voids, refunds, urgent maintenance. Each can be switched off so a busy hotel does not flood the phone.
//  B. Morning and day-end summaries at times the owner sets (hotel's own timezone).
//  C. Commands the owner sends to the hotel's WhatsApp number: STATUS, ROOMS, HK, MAINT, KITCHEN, TODAY, CASH.
//
// Alerts are read from audit_logs (every sensitive action already writes there, from every screen, the booking
// page, the channel manager and WhatsApp), so nothing is missed and a rolled-back action never alerts.
// owner_alert_log makes sure each event / summary is sent once, even with several API processes.
import { one, many, query } from '../db.js';
import { tasksText } from './otasync/manual.js';
import { normalizePhone } from './messages.js';
import { queueToPhones } from './notify.js';
import { hotelToday, nightsBetween, stayNights } from './dates.js';
import { stayNightRate } from './rates.js';
import { folioTotals } from './folio.js';
import { dashboardData, computeAlerts } from '../routes/reports.js';

export const OWNER_EVENTS = {
  new_booking: 'New booking (desk, OTA, website)',
  checkin: 'Check-in',
  checkout: 'Check-out',
  cancel: 'Booking cancelled / no-show',
  payment: 'Payment received (advance or final)',
  discount: 'Big discount',
  void: 'Bill line or payment voided',
  refund: 'Refund',
  maintenance: 'Urgent maintenance',
};

const ACTION_EVENT = {
  'booking.created': 'new_booking', 'booking.created_by_channel': 'new_booking', 'booking.requested_online': 'new_booking',
  'stay.checked_in': 'checkin',
  'stay.checked_out': 'checkout',
  'booking.cancelled': 'cancel', 'stay.cancelled': 'cancel', 'booking.cancelled_by_channel': 'cancel', 'stay.no_show': 'cancel',
  'payment.payment': 'payment', 'payment.deposit': 'payment', 'payment.online_received': 'payment',
  'folio.discount': 'discount', 'order.discount': 'discount',
  'folio.line_voided': 'void', 'payment.voided': 'void',
  'payment.refund': 'refund',
};
export const ALERT_ACTIONS = Object.keys(ACTION_EVENT);

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The hotel's owner settings with defaults: every alert on, summaries at 08:00 and 22:00, commands on. */
export function ownerConfig(hotel) {
  const o = hotel?.settings?.owner_alerts || {};
  return {
    phones: [...new Set((Array.isArray(o.phones) ? o.phones : []).map(normalizePhone).filter(Boolean))],
    events: Object.fromEntries(Object.keys(OWNER_EVENTS).map((k) => [k, o.events?.[k] !== false])),
    morning_summary: o.morning_summary !== false,
    morning_time: TIME_RE.test(o.morning_time || '') ? o.morning_time : '08:00',
    night_summary: o.night_summary !== false,
    night_time: TIME_RE.test(o.night_time || '') ? o.night_time : '22:00',
    commands: o.commands !== false,
  };
}

export const isOwnerPhone = (cfg, phone) => {
  const d = String(normalizePhone(phone) || phone || '').replace(/\D/g, '').slice(-10);
  return d.length === 10 && cfg.phones.some((p) => p.slice(-10) === d);
};

// ---------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------
export const rs = (p) => `Rs. ${Math.round(Number(p || 0) / 100).toLocaleString('en-IN')}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const d2 = (d) => { const [, m, day] = String(d).split('-'); return `${day} ${MONTHS[Number(m) - 1]}`; };
const d3 = (d) => `${d2(d)} ${String(d).slice(0, 4)}`;
const nightsText = (n) => `${n} night${n === 1 ? '' : 's'}`;
const stayDates = (ci, co) => `${d2(ci)} to ${d3(co)} (${nightsText(nightsBetween(ci, co))})`;
const ago = (t) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 60000));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.floor(m / 60)} h`;
  return `${Math.floor(m / 1440)} days`;
};
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const words = (s) => String(s || '').replace(/_/g, ' ');

const SOURCE = {
  walk_in: 'Front desk (walk-in)', phone: 'Front desk (phone)', staff: 'Front desk', corporate: 'Corporate', other: 'Other',
  direct_online: 'Website', google: 'Google Hotels', ota: 'OTA', makemytrip: 'MakeMyTrip', goibibo: 'Goibibo', oyo: 'OYO',
  booking_com: 'Booking.com', agoda: 'Agoda', airbnb: 'Airbnb', expedia: 'Expedia', channel_manager: 'OTA (channel manager)',
};
const METHOD = { cash: 'Cash', card: 'Card', upi: 'UPI', online: 'Online', bank_transfer: 'Bank transfer', other: 'Other' };

/** Local time "HH:MM" in the hotel's timezone. */
export const hotelClock = (tz, now = new Date()) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

const BAL = `COALESCE((SELECT SUM(amount_paise + tax_paise) FROM folio_lines l WHERE l.folio_id = f.id AND l.voided_at IS NULL),0)
           - COALESCE((SELECT SUM(CASE WHEN kind = 'refund' THEN -amount_paise ELSE amount_paise END) FROM payments p WHERE p.folio_id = f.id AND p.voided_at IS NULL),0)`;

async function actorName(a) {
  if (a.actor_type === 'staff' && a.actor_id) {
    const u = await one('SELECT name FROM users WHERE id = $1', [a.actor_id]);
    return `${u?.name || 'Staff'}${a.data?.via_support ? ' (Wayne E Solutions support)' : ''}`;
  }
  if (a.actor_type === 'guest') return 'Guest (online)';
  if (a.actor_type === 'platform') return 'Wayne E Solutions';
  return a.data?.via === 'whatsapp' ? 'Staff on WhatsApp' : 'Wayinn (automatic)';
}

/** Whose bill: { guest, detail } e.g. { 'Rahul Sharma', 'room 204, booking WI-1042' } or a restaurant bill. */
async function billOf(folioId) {
  const f = await one(
    `SELECT f.kind, f.bill_to_name, g.full_name, r.number, b.ref, s.status AS stay_status,
            (SELECT o.order_no FROM orders o WHERE o.folio_id = f.id ORDER BY o.id LIMIT 1) AS order_no
       FROM folios f LEFT JOIN guests g ON g.id = f.guest_id LEFT JOIN stays s ON s.id = f.stay_id
       LEFT JOIN rooms r ON r.id = s.room_id LEFT JOIN bookings b ON b.id = f.booking_id WHERE f.id = $1`, [folioId]);
  if (!f) return { guest: 'Guest', detail: 'bill' };
  if (f.kind === 'restaurant') return { guest: f.full_name || f.bill_to_name || 'Restaurant guest', detail: `restaurant bill${f.order_no ? ` ${f.order_no}` : ''}`, stay_status: null };
  const detail = [f.number ? `room ${f.number}` : null, f.ref ? `booking ${f.ref}` : null].filter(Boolean).join(', ') || 'room bill';
  return { guest: f.full_name || 'Guest', detail, stay_status: f.stay_status };
}

/** `asOf`: count only payments made up to that moment (the alert describes the booking as it was at the event).
 *  JS dates keep milliseconds and Postgres microseconds, hence the 1 ms margin. */
async function bookingInfo(hotelId, bookingId, asOf = null) {
  const b = await one(
    `SELECT b.*, g.full_name AS guest FROM bookings b JOIN guests g ON g.id = b.guest_id WHERE b.id = $1 AND b.hotel_id = $2`, [bookingId, hotelId]);
  if (!b) return null;
  b.stays = await many(
    `SELECT s.*, rt.name AS room_type, r.number AS room_number FROM stays s JOIN room_types rt ON rt.id = s.room_type_id
       LEFT JOIN rooms r ON r.id = s.room_id WHERE s.booking_id = $1 ORDER BY s.id`, [bookingId]);
  b.paid = (await one(
    `SELECT COALESCE(SUM(CASE WHEN p.kind = 'refund' THEN -p.amount_paise ELSE p.amount_paise END),0) AS n
       FROM payments p JOIN folios f ON f.id = p.folio_id
      WHERE f.booking_id = $1 AND p.voided_at IS NULL AND ($2::timestamptz IS NULL OR p.created_at < $2::timestamptz + interval '1 millisecond')`, [bookingId, asOf])).n;
  const live = b.stays.filter((s) => s.status !== 'cancelled');
  const list = live.length ? live : b.stays;
  b.check_in = list.map((s) => s.check_in_date).sort()[0];
  b.check_out = list.map((s) => s.check_out_date).sort().at(-1);
  b.amount = live.reduce((sum, s) => sum + stayNights(s.check_in_date, s.check_out_date)
    .reduce((a, night) => a + stayNightRate(s, night) + Number(s.extra_person_paise || 0), 0), 0);
  const types = new Map();
  for (const s of live) {
    const t = types.get(s.room_type) || { n: 0, rooms: [] };
    t.n += 1; if (s.room_number) t.rooms.push(s.room_number);
    types.set(s.room_type, t);
  }
  b.rooms_text = [...types.entries()].map(([name, t]) => `${t.n} x ${name}${t.rooms.length ? ` (room ${t.rooms.join(', ')})` : ''}`).join(', ') || '-';
  return b;
}

async function stayInfo(hotelId, stayId) {
  return one(
    `SELECT s.*, g.full_name AS guest, r.number AS room_number, b.ref, b.source, f.id AS folio_id
       FROM stays s JOIN guests g ON g.id = s.guest_id LEFT JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id LEFT JOIN folios f ON f.stay_id = s.id WHERE s.id = $1 AND s.hotel_id = $2`, [stayId, hotelId]);
}

// ---------------------------------------------------------------
// A. One alert per event → [template, payload], or null when nothing should be sent
// ---------------------------------------------------------------
export async function buildAlert(hotel, a) {
  const d = a.data || {};
  const H = hotel.name;
  switch (a.action) {
    case 'booking.created': case 'booking.created_by_channel': case 'booking.requested_online': {
      const b = await bookingInfo(hotel.id, a.entity_id, a.created_at);
      if (!b) return null;
      let source = SOURCE[b.source] || cap(words(b.source));
      if (a.action === 'booking.created_by_channel') source = SOURCE[d.channel] || cap(words(d.channel)) || source;
      if (b.status === 'requested') source += a.action === 'booking.requested_online' ? ' (request, confirm it in Wayinn)' : ' (request, not confirmed yet)';
      const prepaidOta = a.action === 'booking.created_by_channel' && Number(d.paid_to_ota_paise) > 0;
      return ['owner_new_booking', {
        hotel: H, guest: b.guest, dates: stayDates(b.check_in, b.check_out), rooms: b.rooms_text,
        amount: `${rs(b.amount)} + GST`, advance: b.paid > 0 ? `${rs(b.paid)} received${prepaidOta ? ' (prepaid at the OTA)' : ''}` : 'none yet',
        source, ref: b.ref,
      }];
    }
    case 'stay.checked_in': {
      const s = await stayInfo(hotel.id, a.entity_id);
      if (!s) return null;
      const paid = s.folio_id ? (await one(
        `SELECT COALESCE(SUM(CASE WHEN kind = 'refund' THEN -amount_paise ELSE amount_paise END),0) AS n FROM payments
          WHERE folio_id = $1 AND voided_at IS NULL AND created_at < $2::timestamptz + interval '1 millisecond'`, [s.folio_id, a.created_at])).n : 0;
      return ['owner_checkin_alert', {
        hotel: H, guest: s.guest, room: s.room_number || d.room || '-', nights: `${nightsText(nightsBetween(s.check_in_date, s.check_out_date))}, till ${d3(s.check_out_date)}`,
        advance: paid > 0 ? `${rs(paid)} received` : 'no advance received', ref: s.ref,
      }];
    }
    case 'stay.checked_out': {
      const s = await stayInfo(hotel.id, a.entity_id);
      if (!s?.folio_id) return null;
      const t = await folioTotals({ one }, s.folio_id);
      const balance = t.balance_paise > 0 ? `${rs(t.balance_paise)} NOT PAID` : t.balance_paise < 0 ? `none (${rs(-t.balance_paise)} to refund to the guest)` : 'none, fully paid';
      return ['owner_checkout_alert', {
        hotel: H, guest: s.guest, room: s.room_number || d.room || '-', total: rs(t.total_paise), paid: rs(t.paid_paise - t.refunded_paise), balance,
      }];
    }
    case 'booking.cancelled': case 'booking.cancelled_by_channel': case 'stay.cancelled': case 'stay.no_show': {
      const isStay = a.action.startsWith('stay.');
      const stay = isStay ? await stayInfo(hotel.id, a.entity_id) : null;
      const b = await bookingInfo(hotel.id, isStay ? stay?.booking_id ?? d.booking_id : a.entity_id);
      if (!b) return null;
      const ci = stay?.check_in_date || b.check_in; const co = stay?.check_out_date || b.check_out;
      let what = 'cancelled';
      if (a.action === 'booking.cancelled_by_channel') what = `cancelled by ${SOURCE[d.channel] || words(d.channel) || 'the OTA'}`;
      if (a.action === 'stay.cancelled' && b.stays.length > 1) what = `cancelled for one room${stay?.room_number ? ` (${stay.room_number})` : ''}`;
      if (a.action === 'stay.no_show') what = `marked as no-show${d.charged ? ', first night charged' : ', no charge'}`;
      let reason = d.reason || (a.action === 'stay.no_show' ? 'guest did not arrive' : '-');
      if (Number(d.cancellation_fee_paise) > 0) reason += `. Cancellation charge ${rs(d.cancellation_fee_paise)}`;
      if (b.paid > 0) reason += `. Advance held: ${rs(b.paid)}`;
      return ['owner_booking_cancelled', { hotel: H, ref: b.ref, guest: stay?.guest || b.guest, dates: stayDates(ci, co), what, reason }];
    }
    case 'payment.payment': case 'payment.deposit': case 'payment.online_received': {
      if (a.action === 'payment.online_received') {
        const b = await bookingInfo(hotel.id, a.entity_id);
        if (!b) return null;
        return ['owner_payment_alert', {
          hotel: H, amount: rs(d.amount_paise), kind: 'advance', guest: b.guest, detail: `booking ${b.ref}, ${stayDates(b.check_in, b.check_out)}`,
          method: 'Online (Razorpay, booking page)', by: d.confirmed ? 'Guest online, booking confirmed automatically' : 'Guest online, booking needs your confirmation',
        }];
      }
      const bill = await billOf(a.entity_id);
      let kind = a.action === 'payment.deposit' ? 'advance' : 'payment';
      if (d.settle) kind = 'final settlement';
      else if (kind === 'payment' && ['reserved', 'tentative'].includes(bill.stay_status)) kind = 'advance';
      return ['owner_payment_alert', {
        hotel: H, amount: rs(d.amount_paise), kind, guest: bill.guest, detail: bill.detail, method: METHOD[d.method] || cap(words(d.method)), by: await actorName(a),
      }];
    }
    case 'folio.discount': case 'order.discount': {
      const limit = Number(hotel.settings?.discount_alert_pct ?? 20);
      if (!(Number(d.percent) >= limit) || !(Number(d.amount_paise) > 0)) return null; // small discounts are not "big"
      let whose;
      if (a.action === 'order.discount') {
        const o = await one('SELECT order_no, customer_name FROM orders WHERE id = $1', [a.entity_id]);
        whose = `restaurant order ${o?.order_no || a.entity_id}${o?.customer_name ? ` (${o.customer_name})` : ''}`;
      } else {
        const bill = await billOf(a.entity_id);
        whose = `the bill of ${bill.guest}, ${bill.detail}`;
      }
      return ['owner_attention_alert', { hotel: H, what: `${d.percent}% discount (${rs(d.amount_paise)}) on ${whose}. Reason: ${d.reason || '-'}`, by: await actorName(a) }];
    }
    case 'folio.line_voided': {
      const bill = await billOf(a.entity_id);
      return ['owner_attention_alert', {
        hotel: H, what: `Bill line voided: "${d.description || 'charge'}" of ${rs(Math.abs(d.amount_paise))} on the bill of ${bill.guest}, ${bill.detail}. Reason: ${d.reason || '-'}`,
        by: await actorName(a),
      }];
    }
    case 'payment.voided': {
      const bill = await billOf(a.entity_id);
      const p = d.payment_id ? await one('SELECT kind, method FROM payments WHERE id = $1', [d.payment_id]) : null;
      return ['owner_attention_alert', {
        hotel: H, what: `${p?.kind === 'refund' ? 'Refund' : 'Payment'} of ${rs(d.amount_paise)}${p ? ` (${METHOD[p.method] || p.method})` : ''} voided on the bill of ${bill.guest}, ${bill.detail}. Reason: ${d.reason || '-'}`,
        by: await actorName(a),
      }];
    }
    case 'payment.refund': {
      const bill = await billOf(a.entity_id);
      const p = d.payment_id ? await one('SELECT notes, reference FROM payments WHERE id = $1', [d.payment_id]) : null;
      return ['owner_attention_alert', {
        hotel: H, what: `Refund of ${rs(d.amount_paise)} (${METHOD[d.method] || words(d.method)}) given to ${bill.guest}, ${bill.detail}. Note: ${p?.notes || p?.reference || '-'}`,
        by: await actorName(a),
      }];
    }
    default: return null;
  }
}

function maintenanceAlert(hotel, m) {
  return ['owner_attention_alert', {
    hotel: hotel.name,
    what: `${m.priority === 'urgent' ? 'Urgent' : 'High priority'} maintenance #${m.id}: ${m.title} in ${m.room ? `room ${m.room}` : 'a common area'}${m.description ? ` (${m.description.slice(0, 150)})` : ''}`,
    by: m.service_request_id ? `Guest in ${m.room ? `room ${m.room}` : 'the hotel'} (room QR)` : m.by_name || 'Staff',
  }];
}

async function claim(hotelId, key) {
  const r = await one(`INSERT INTO owner_alert_log (hotel_id, key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING key`, [hotelId, key]);
  return !!r;
}
const markQueued = (hotelId, key, n) => query('UPDATE owner_alert_log SET queued = $3 WHERE hotel_id = $1 AND key = $2', [hotelId, key, n]);

/** Hotels with at least one owner number. */
const ownerHotels = () => many(
  `SELECT * FROM hotels WHERE subscription_status NOT IN ('suspended','cancelled')
      AND jsonb_typeof(settings->'owner_alerts'->'phones') = 'array' AND jsonb_array_length(settings->'owner_alerts'->'phones') > 0`);

/**
 * Send owner alerts for events of the last `windowMin` minutes that were not sent yet. Runs every 30 s.
 * Events from before the owner added a number, or older than the window, are never sent.
 */
export async function ownerAlertsTick({ windowMin = 15 } = {}) {
  const out = { queued: 0, events: 0 };
  for (const hotel of await ownerHotels()) {
    const cfg = ownerConfig(hotel);
    if (!cfg.phones.length) continue;
    const since = hotel.settings.owner_alerts.enabled_at;
    const events = await many(
      `SELECT a.* FROM audit_logs a WHERE a.hotel_id = $1 AND a.created_at > now() - ($2 || ' minutes')::interval
          AND ($4::timestamptz IS NULL OR a.created_at >= $4::timestamptz) AND a.action = ANY($3)
          AND NOT EXISTS (SELECT 1 FROM owner_alert_log l WHERE l.hotel_id = a.hotel_id AND l.key = 'audit:' || a.id)
        ORDER BY a.id LIMIT 100`, [hotel.id, String(windowMin), ALERT_ACTIONS, since || null]);
    for (const a of events) {
      const key = `audit:${a.id}`;
      if (!(await claim(hotel.id, key))) continue;
      out.events++;
      if (!cfg.events[ACTION_EVENT[a.action]]) continue;
      try {
        const msg = await buildAlert(hotel, a);
        if (!msg) continue;
        const n = await queueToPhones(hotel.id, cfg.phones, ...msg);
        await markQueued(hotel.id, key, n);
        out.queued += n;
      } catch (e) { console.error(`owner alert ${a.action} #${a.id} failed:`, e.message); }
    }
    if (cfg.events.maintenance) {
      const reqs = await many(
        `SELECT m.*, r.number AS room, u.name AS by_name FROM maintenance_requests m LEFT JOIN rooms r ON r.id = m.room_id
           LEFT JOIN users u ON u.id = m.created_by
          WHERE m.hotel_id = $1 AND m.priority IN ('high','urgent') AND m.created_at > now() - ($2 || ' minutes')::interval
            AND ($3::timestamptz IS NULL OR m.created_at >= $3::timestamptz)
            AND NOT EXISTS (SELECT 1 FROM owner_alert_log l WHERE l.hotel_id = m.hotel_id AND l.key = 'maint:' || m.id)
          ORDER BY m.id LIMIT 50`, [hotel.id, String(windowMin), since || null]);
      for (const m of reqs) {
        const key = `maint:${m.id}`;
        if (!(await claim(hotel.id, key))) continue;
        out.events++;
        try {
          const n = await queueToPhones(hotel.id, cfg.phones, ...maintenanceAlert(hotel, m));
          await markQueued(hotel.id, key, n);
          out.queued += n;
        } catch (e) { console.error(`owner maintenance alert #${m.id} failed:`, e.message); }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------
// B. Morning and day-end summaries
// ---------------------------------------------------------------
const reportReq = (hotel) => ({ hotel, hotelId: hotel.id, perms: new Set(['reports.view', 'reports.financial']) });
const discountText = (rev) => (Number(rev.discount) < 0 ? `, discounts minus ${rs(-rev.discount)}` : '');
const sumCollections = (rows) => (rows || []).reduce((a, x) => a + Number(x.amount_paise), 0);

export async function summaryMessage(hotel, kind) {
  const req = reportReq(hotel);
  const d = await dashboardData(req);
  if (kind === 'morning') {
    const arr = d.arrivals.pending + d.arrivals.done;
    const dep = d.departures.pending + d.departures.done;
    return ['owner_morning_summary', {
      hotel: hotel.name, date: d.today,
      arrivals: `${arr}${d.arrivals.done ? ` (${d.arrivals.done} already checked in)` : ''}`,
      departures: `${dep}${d.departures.done ? ` (${d.departures.done} already left)` : ''}`,
      ready: String(d.rooms.available), to_clean: String(d.rooms.vacant_not_ready), hk: String(d.housekeeping.pending),
      maint: `${d.maintenance.open}${d.maintenance.urgent ? ` (${d.maintenance.urgent} high or urgent)` : ''}`,
    }];
  }
  const alerts = await computeAlerts(req);
  const sellable = d.rooms.total - d.rooms.out_of_order;
  let unpaid = `${rs(d.outstanding.amount_paise)} (${d.outstanding.folios} bill${d.outstanding.folios === 1 ? '' : 's'})`;
  if (d.in_house_balance.amount_paise > 0) unpaid += `, plus ${rs(d.in_house_balance.amount_paise)} on running bills of guests in house`;
  const top = alerts.slice(0, 2).map((x) => x.message).join('; ');
  return ['owner_night_summary', {
    hotel: hotel.name, date: d.today, revenue: rs(d.revenue_today.total),
    rooms: rs(d.revenue_today.room), food: rs(d.revenue_today.food), other: `${rs(d.revenue_today.other)}${discountText(d.revenue_today)}`,
    collected: rs(sumCollections(d.collections_today)), unpaid,
    occupancy: `${d.rooms.occupancy_pct}% (${d.rooms.occupied} of ${sellable} rooms)`,
    orders: `${d.restaurant_today.orders}${d.restaurant_today.cancelled ? ` (${d.restaurant_today.cancelled} cancelled)` : ''}`,
    attention: alerts.length ? `${alerts.length} item${alerts.length === 1 ? '' : 's'}, e.g. ${top}`.slice(0, 400) : 'nothing',
  }];
}

/** Every minute: send each hotel's morning / day-end summary once a day, at (or up to 2 hours after) its set time. */
export async function ownerSummaryTick(now = new Date()) {
  let queued = 0;
  for (const hotel of await ownerHotels()) {
    const cfg = ownerConfig(hotel);
    if (!cfg.phones.length) continue;
    const cur = minutes(hotelClock(hotel.timezone, now));
    const today = hotelToday(hotel.timezone, now);
    for (const kind of ['morning', 'night']) {
      if (!cfg[`${kind}_summary`]) continue;
      const at = minutes(cfg[`${kind}_time`]);
      if (cur < at || cur > at + 120) continue;
      const key = `summary:${kind}:${today}`;
      if (!(await claim(hotel.id, key))) continue;
      try {
        const n = await queueToPhones(hotel.id, cfg.phones, ...(await summaryMessage(hotel, kind)));
        await markQueued(hotel.id, key, n);
        queued += n;
      } catch (e) { console.error(`owner ${kind} summary for hotel ${hotel.id} failed:`, e.message); }
    }
  }
  return queued;
}

// ---------------------------------------------------------------
// C. Commands from the owner's phone (free-form replies: the owner just wrote, so WhatsApp's 24-hour window is open)
// ---------------------------------------------------------------
const ALIASES = {
  STATUS: 'STATUS', SUMMARY: 'STATUS', REPORT: 'STATUS', ROOMS: 'ROOMS', ROOM: 'ROOMS', HK: 'HK', HOUSEKEEPING: 'HK', CLEANING: 'HK',
  MAINT: 'MAINT', MAINTENANCE: 'MAINT', KITCHEN: 'KITCHEN', FOOD: 'KITCHEN', ORDERS: 'KITCHEN', RESTAURANT: 'KITCHEN',
  TODAY: 'TODAY', ARRIVALS: 'TODAY', DEPARTURES: 'TODAY', CASH: 'CASH', COLLECTION: 'CASH', PAYMENTS: 'CASH', HELP: 'HELP', MENU: 'HELP', COMMANDS: 'HELP',
  OTA: 'OTA', OTAS: 'OTA', RATES: 'OTA',
};
/** "status", "Rooms?", " HK " → the command, or null for any other text. */
export function parseOwnerCommand(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 30 || t.split(/\s+/).length > 2) return null;
  return ALIASES[t.split(/\s+/)[0].toUpperCase().replace(/[^A-Z]/g, '')] || null;
}

const HELP = 'Send one word:\n*STATUS* full live summary\n*ROOMS* occupied, ready, to clean, out of order\n*HK* pending cleaning and who has it\n*MAINT* open maintenance (urgent first)\n*KITCHEN* today\'s orders\n*TODAY* arrivals and departures\n*CASH* today\'s collection and unpaid bills\n*OTA* OTA rate updates to make by hand';
const PRIO = `CASE %s WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;
const list = (rows, empty, max = 25) => (rows.length ? rows.slice(0, max).join('\n') + (rows.length > max ? `\n… and ${rows.length - max} more` : '') : empty);

export async function ownerCommandText(hotel, cmd, now = new Date()) {
  const tz = hotel.timezone || 'Asia/Kolkata';
  const today = hotelToday(tz, now);
  const head = `*${hotel.name}* — ${d3(today)}, ${hotelClock(tz, now)}`;
  const h = hotel.id;

  if (cmd === 'HELP') return `${head}\n${HELP}`;

  if (cmd === 'OTA') return `${head}\n${await tasksText(hotel)}`;

  if (cmd === 'STATUS') {
    const req = reportReq(hotel);
    const d = await dashboardData(req);
    const alerts = await computeAlerts(req);
    const sellable = d.rooms.total - d.rooms.out_of_order;
    const lines = [head,
      `*Rooms:* ${d.rooms.occupied} occupied, ${d.rooms.available} vacant ready, ${d.rooms.vacant_not_ready} vacant to clean, ${d.rooms.out_of_order} out of order. Occupancy ${d.rooms.occupancy_pct}% (${d.rooms.occupied}/${sellable}).`,
      `*Arrivals:* ${d.arrivals.done} checked in, ${d.arrivals.pending} still to come. *Departures:* ${d.departures.done} done, ${d.departures.pending} still to leave.`,
      `*Revenue today* (before GST): ${rs(d.revenue_today.total)} — rooms ${rs(d.revenue_today.room)}, food ${rs(d.revenue_today.food)}, other ${rs(d.revenue_today.other)}${discountText(d.revenue_today)}.`,
      `*Collected today:* ${rs(sumCollections(d.collections_today))}. Month so far: ${rs(d.revenue_month.total)}.`,
      `*Unpaid:* ${rs(d.outstanding.amount_paise)} after checkout (${d.outstanding.folios} bills). Running bills in house: ${rs(d.in_house_balance.amount_paise)}.`,
      `*Restaurant:* ${d.restaurant_today.orders} orders, ${d.restaurant_today.active} in progress, ${d.restaurant_today.cancelled} cancelled.`,
      `*Housekeeping:* ${d.housekeeping.pending} pending. *Maintenance:* ${d.maintenance.open} open (${d.maintenance.urgent} high/urgent).`,
    ];
    if (alerts.length) lines.push('', `*Needs attention (${alerts.length}):*`, ...alerts.slice(0, 8).map((x) => `• ${x.message}`));
    lines.push('', 'More: ROOMS, HK, MAINT, KITCHEN, TODAY, CASH');
    return lines.join('\n');
  }

  if (cmd === 'ROOMS') {
    const rooms = await many(
      `SELECT r.number, r.hk_status, r.out_of_order_reason, s.check_out_date, g.full_name AS guest
         FROM rooms r LEFT JOIN stays s ON s.room_id = r.id AND s.status = 'checked_in' LEFT JOIN guests g ON g.id = s.guest_id
        WHERE r.hotel_id = $1 AND r.active
        ORDER BY NULLIF(regexp_replace(r.number, '\\D', '', 'g'), '')::numeric NULLS LAST, r.number`, [h]);
    const occ = rooms.filter((r) => r.guest);
    const free = rooms.filter((r) => !r.guest && r.hk_status !== 'out_of_order');
    const ready = free.filter((r) => ['ready', 'inspected'].includes(r.hk_status));
    const dirty = free.filter((r) => ['dirty', 'cleaning'].includes(r.hk_status));
    const ooo = rooms.filter((r) => r.hk_status === 'out_of_order');
    return [head,
      `*Occupied (${occ.length}):*`, list(occ.map((r) => `• ${r.number} ${r.guest}, till ${d2(r.check_out_date)}${r.check_out_date <= today ? ' (leaves today)' : ''}`), '—'),
      `*Vacant, ready (${ready.length}):* ${ready.map((r) => r.number).join(', ') || '—'}`,
      `*Vacant, to clean (${dirty.length}):* ${dirty.map((r) => `${r.number}${r.hk_status === 'cleaning' ? ' (being cleaned)' : ''}`).join(', ') || '—'}`,
      `*Out of order (${ooo.length}):*`, list(ooo.map((r) => `• ${r.number}${r.out_of_order_reason ? ` — ${r.out_of_order_reason}` : ''}`), '—'),
    ].join('\n');
  }

  if (cmd === 'HK') {
    const tasks = await many(
      `SELECT t.task_type, t.priority, t.status, t.created_at, r.number, COALESCE(t.assignee_name, u.name) AS who, t.notes
         FROM hk_tasks t JOIN rooms r ON r.id = t.room_id LEFT JOIN users u ON u.id = t.assigned_to
        WHERE t.hotel_id = $1 AND t.status IN ('pending','in_progress')
        ORDER BY ${PRIO.replace('%s', 't.priority')}, t.created_at`, [h]);
    const byWho = new Map();
    for (const t of tasks) byWho.set(t.who || 'Not assigned', (byWho.get(t.who || 'Not assigned') || 0) + 1);
    return [head, `*Pending housekeeping (${tasks.length}):*`,
      list(tasks.map((t) => `• Room ${t.number} — ${words(t.task_type)}${['high', 'urgent'].includes(t.priority) ? `, ${t.priority.toUpperCase()}` : ''}${t.status === 'in_progress' ? ', in progress' : ''} — ${t.who || 'not assigned'} (${ago(t.created_at)})`), 'Nothing pending. All clean.'),
      ...(tasks.length ? ['', `*By staff:* ${[...byWho.entries()].map(([w, n]) => `${w} ${n}`).join(', ')}`] : []),
    ].join('\n');
  }

  if (cmd === 'MAINT') {
    const reqs = await many(
      `SELECT m.id, m.title, m.priority, m.status, m.created_at, r.number, COALESCE(m.assignee_name, u.name) AS who, m.service_request_id
         FROM maintenance_requests m LEFT JOIN rooms r ON r.id = m.room_id LEFT JOIN users u ON u.id = m.assigned_to
        WHERE m.hotel_id = $1 AND m.status IN ('open','in_progress')
        ORDER BY ${PRIO.replace('%s', 'm.priority')}, m.created_at`, [h]);
    return [head, `*Open maintenance (${reqs.length}):*`,
      list(reqs.map((m) => `• #${m.id} ${m.title} — ${m.number ? `room ${m.number}` : 'common area'} — ${m.priority.toUpperCase()}${m.status === 'in_progress' ? ', in progress' : ''} — ${m.who || 'not assigned'}${m.service_request_id ? ', reported by guest' : ''} (${ago(m.created_at)})`), 'No open maintenance.'),
    ].join('\n');
  }

  if (cmd === 'KITCHEN') {
    const orders = await many(
      `SELECT o.order_no, o.order_type, o.status, o.total_paise, o.table_label, o.cancel_reason, o.status_changed_at, o.settlement, r.number AS room
         FROM orders o LEFT JOIN rooms r ON r.id = o.room_id
        WHERE o.hotel_id = $1 AND (o.created_at AT TIME ZONE $2)::date = $3 ORDER BY o.id`, [h, tz, today]);
    const live = orders.filter((o) => o.status !== 'cancelled');
    const active = live.filter((o) => o.status !== 'delivered');
    const cancelled = orders.filter((o) => o.status === 'cancelled');
    const where = (o) => (o.room ? `room ${o.room}` : o.table_label ? `table ${o.table_label}` : words(o.order_type));
    return [head,
      `*Orders today:* ${live.length} (${rs(live.reduce((a, o) => a + Number(o.total_paise), 0))}), ${live.length - active.length} delivered, ${active.length} in progress, ${cancelled.length} cancelled.`,
      `*In progress (${active.length}):*`, list(active.map((o) => `• ${o.order_no} ${where(o)} — ${words(o.status)} — ${rs(o.total_paise)} (${ago(o.status_changed_at)})`), '—'),
      `*Cancelled (${cancelled.length}):*`, list(cancelled.map((o) => `• ${o.order_no} ${where(o)} — ${rs(o.total_paise)}${o.cancel_reason ? ` — ${o.cancel_reason}` : ''}`), '—'),
    ].join('\n');
  }

  if (cmd === 'TODAY') {
    const arrivals = await many(
      `SELECT s.status, s.check_in_date, s.check_out_date, g.full_name, g.phone, r.number, rt.name AS room_type, b.ref, b.source
         FROM stays s JOIN guests g ON g.id = s.guest_id LEFT JOIN rooms r ON r.id = s.room_id JOIN room_types rt ON rt.id = s.room_type_id
         JOIN bookings b ON b.id = s.booking_id
        WHERE s.hotel_id = $1 AND ((s.status IN ('reserved','tentative') AND s.check_in_date <= $2)
                                  OR (s.status IN ('checked_in','checked_out') AND (s.checked_in_at AT TIME ZONE $3)::date = $2))
        ORDER BY (s.status IN ('checked_in','checked_out')), s.check_in_date, g.full_name`, [h, today, tz]);
    const departures = await many(
      `SELECT s.status, g.full_name, r.number, b.ref, ${BAL} AS balance
         FROM stays s JOIN guests g ON g.id = s.guest_id LEFT JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
         LEFT JOIN folios f ON f.stay_id = s.id
        WHERE s.hotel_id = $1 AND ((s.status = 'checked_in' AND s.check_out_date <= $2)
                                  OR (s.status = 'checked_out' AND (s.checked_out_at AT TIME ZONE $3)::date = $2))
        ORDER BY (s.status = 'checked_out'), r.number`, [h, today, tz]);
    const arrLine = (s) => {
      const st = ['checked_in', 'checked_out'].includes(s.status) ? 'checked in' : s.status === 'tentative' ? 'request, not confirmed'
        : s.check_in_date < today ? `LATE, was due ${d2(s.check_in_date)}` : 'to come';
      return `• ${s.full_name} — ${s.number ? `room ${s.number}` : `${s.room_type}, no room yet`} — ${nightsText(nightsBetween(s.check_in_date, s.check_out_date))} — ${st} (${s.ref}, ${SOURCE[s.source] || words(s.source)})`;
    };
    const depLine = (s) => `• ${s.full_name} — room ${s.number || '-'} — ${s.status === 'checked_out' ? 'left' : 'still in room'}${Number(s.balance) > 0 ? `, ${rs(s.balance)} due` : ''} (${s.ref})`;
    return [head, `*Arrivals (${arrivals.length}):*`, list(arrivals.map(arrLine), 'No arrivals today.'),
      '', `*Departures (${departures.length}):*`, list(departures.map(depLine), 'No departures today.')].join('\n');
  }

  if (cmd === 'CASH') {
    const pays = await many(
      `SELECT kind, method, count(*)::int AS n, SUM(amount_paise) AS amount_paise FROM payments
        WHERE hotel_id = $1 AND voided_at IS NULL AND (created_at AT TIME ZONE $2)::date = $3 GROUP BY kind, method`, [h, tz, today]);
    const byMethod = new Map();
    let inflow = 0; let refunds = 0;
    for (const p of pays) {
      if (p.kind === 'refund') { refunds += Number(p.amount_paise); continue; }
      inflow += Number(p.amount_paise);
      byMethod.set(p.method, (byMethod.get(p.method) || 0) + Number(p.amount_paise));
    }
    const advances = pays.filter((p) => p.kind === 'deposit').reduce((a, p) => a + Number(p.amount_paise), 0);
    const inHouse = await many(
      `SELECT * FROM (SELECT g.full_name, r.number, ${BAL} AS bal FROM folios f JOIN stays s ON s.id = f.stay_id
          LEFT JOIN guests g ON g.id = f.guest_id LEFT JOIN rooms r ON r.id = s.room_id
         WHERE f.hotel_id = $1 AND s.status = 'checked_in') x WHERE bal > 0 ORDER BY bal DESC`, [h]);
    const owed = await many(
      `SELECT * FROM (SELECT COALESCE(g.full_name, f.bill_to_name, 'Restaurant') AS full_name, r.number, f.kind, s.checked_out_at, ${BAL} AS bal
          FROM folios f LEFT JOIN stays s ON s.id = f.stay_id LEFT JOIN guests g ON g.id = f.guest_id LEFT JOIN rooms r ON r.id = s.room_id
         WHERE f.hotel_id = $1 AND (s.status IN ('checked_out','no_show','cancelled') OR f.kind = 'restaurant')) x WHERE bal > 0 ORDER BY bal DESC`, [h]);
    const sum = (rows) => rows.reduce((a, x) => a + Number(x.bal), 0);
    return [head,
      `*Collected today:* ${rs(inflow - refunds)}${refunds ? ` (${rs(inflow)} received, ${rs(refunds)} refunded)` : ''}`,
      list([...byMethod.entries()].sort((a, b) => b[1] - a[1]).map(([m, v]) => `• ${METHOD[m] || m}: ${rs(v)}`), '• Nothing collected yet.'),
      ...(advances ? [`Of this, advances: ${rs(advances)}`] : []),
      '', `*Running bills, guests in house (${inHouse.length}):* ${rs(sum(inHouse))}`,
      list(inHouse.map((x) => `• Room ${x.number} ${x.full_name}: ${rs(x.bal)}`), '—', 15),
      '', `*Unpaid after checkout / restaurant (${owed.length}):* ${rs(sum(owed))}`,
      list(owed.map((x) => `• ${x.full_name}${x.number ? `, room ${x.number}` : x.kind === 'restaurant' ? ' (restaurant)' : ''}: ${rs(x.bal)}${x.checked_out_at ? `, left ${d2(hotelToday(tz, new Date(x.checked_out_at)))}` : ''}`), '—', 15),
    ].join('\n');
  }
  return HELP;
}

