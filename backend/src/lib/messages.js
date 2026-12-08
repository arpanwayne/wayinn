// Message templates. WhatsApp business messages must use templates approved by Meta. Wayinn creates them on
// the WhatsApp Business Account itself (Platform → hotel → "Create templates"), from `text` and `sample` below.
// Meta's rules, kept by every template here: the text may not start or end with a {{n}}, each {{n}} is used
// once and in order. `text` is also the body used for SMS fallback and email.

const fmt = (d) => {
  if (!d) return '';
  const x = new Date(String(d).length === 10 ? `${d}T00:00:00Z` : d);
  return x.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
};
const rs = (p) => `Rs. ${(Number(p || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export const TEMPLATES = {
  booking_confirmation: {
    audience: 'guest', subject: (p) => `Booking ${p.ref} confirmed — ${p.hotel}`,
    params: (p) => [p.guest_name, p.hotel, p.ref, fmt(p.check_in), fmt(p.check_out)],
    sample: ['Rahul Sharma', 'Hotel Platinum Inn', 'WI-1042', '05 Dec 2026', '07 Dec 2026'],
    text: 'Dear {{1}}, your booking at {{2}} is confirmed. Booking ID: {{3}}. Check-in: {{4}}. Check-out: {{5}}. We look forward to hosting you.',
  },
  // Meta rejected checkin_welcome (portal PIN) and checkin_welcome_v2 (portal sign-in hint) as "incorrect
  // category" for Utility, and rejected templates cannot be edited. This one is a plain transaction
  // confirmation, written like booking_confirmation (which Meta approved): no greeting copy, no login details.
  checkin_confirmation: {
    audience: 'guest', subject: (p) => `Check-in confirmed — ${p.hotel}`,
    params: (p) => [p.guest_name, p.hotel, p.room, p.ref, fmt(p.check_out)],
    sample: ['Rahul Sharma', 'Hotel Platinum Inn', '204', 'WI-1042', '07 Dec 2026'],
    text: 'Dear {{1}}, your check-in at {{2}} is confirmed. Room: {{3}}. Booking ID: {{4}}. Check-out: {{5}}. For any help during your stay, please contact the front desk.',
  },
  deposit_received: {
    audience: 'guest', subject: (p) => `Payment received — ${p.ref}`,
    params: (p) => [p.guest_name, rs(p.amount_paise), p.ref, p.hotel],
    sample: ['Rahul Sharma', 'Rs. 2,500', 'WI-1042', 'Hotel Platinum Inn'],
    text: 'Dear {{1}}, we have received your advance payment of {{2}} for booking {{3}} at {{4}}. Thank you.',
  },
  checkin_documents_request: {
    audience: 'guest', subject: (p) => `Your ID for check-in — ${p.hotel}`,
    params: (p) => [p.guest_name, p.hotel],
    sample: ['Rahul Sharma', 'Hotel Platinum Inn'],
    text: 'Dear {{1}}, welcome to {{2}}. To complete your check-in, please send a clear photo of your ID (Aadhaar, passport, driving licence or voter ID) as a reply on this WhatsApp chat. Thank you.',
  },
  // _v2: the hk_task_alert / maintenance_alert on the shared Meta account were made from older text with a
  // different number of values (#132000), and an approved template's body cannot be changed in place.
  hk_task_alert_v2: {
    audience: 'staff', subject: (p) => `Housekeeping: room ${p.room}`,
    params: (p) => [p.task, p.room, p.hotel, p.priority, p.note || '-', p.room],
    sample: ['cleaning', '204', 'Hotel Platinum Inn', 'normal', 'Guest checked out', '204'],
    text: 'Housekeeping: {{1}} for room {{2}} at {{3}}. Priority: {{4}}. Note: {{5}}. Reply DONE {{6}} when finished.',
  },
  maintenance_alert_v2: {
    audience: 'staff', subject: (p) => `Maintenance: ${p.title}`,
    params: (p) => [p.title, p.room, p.hotel, p.priority, p.id],
    sample: ['AC not cooling', 'room 204', 'Hotel Platinum Inn', 'high', '12'],
    text: 'Maintenance: {{1}} in {{2}} at {{3}}. Priority: {{4}}. Reply FIXED {{5}} when resolved.',
  },
  rate_alert: {
    audience: 'staff', subject: (p) => `Rate Guard: ${p.ota} ${p.ota_rate} for ${fmt(p.date)}`,
    params: (p) => [p.hotel, p.ota, p.ota_rate, p.room_type, fmt(p.date), p.suggested, p.code, p.code],
    sample: ['Hotel Platinum Inn', 'MakeMyTrip', 'Rs. 2,899', 'Deluxe', '12 Dec 2026', 'Rs. 2,799', 'K7P2', 'K7P2'],
    text: 'Rate Guard, {{1}}: {{2}} now shows {{3}} for {{4}} on {{5}}. Suggested direct rate {{6}} + GST. Reply YES {{7}} to approve or NO {{8}} to skip.',
  },
  rate_alert_summary: {
    audience: 'staff', subject: (p) => `Rate Guard: ${p.count} new rate suggestions`,
    params: (p) => [p.hotel, p.count, fmt(p.from), fmt(p.to)],
    sample: ['Hotel Platinum Inn', '4', '10 Dec 2026', '20 Dec 2026'],
    text: 'Rate Guard, {{1}}: {{2}} new rate suggestions for {{3}} to {{4}}. Open Wayinn, Rates, Rate Guard to review them, or reply YES ALL to approve all.',
  },
  ota_watch_low: {
    audience: 'staff', subject: (p) => `Rate Guard: ${p.channel} below your minimum on ${fmt(p.date)}`,
    params: (p) => [p.hotel, p.channel, p.rate, fmt(p.date), p.floor],
    sample: ['Hotel Platinum Inn', 'OYO', 'Rs. 1,199', '12 Dec 2026', 'Rs. 1,499'],
    text: 'Rate Guard, {{1}}: {{2}} is selling your hotel at {{3}} (before GST) for {{4}}, below your minimum of {{5}}. Please raise the price in the partner app.',
  },
  ota_update_todo: {
    audience: 'staff', subject: (p) => `${p.count} OTA rate updates to do`,
    params: (p) => [p.hotel, String(p.count), p.sites],
    sample: ['Hotel Platinum Inn', '3', 'MakeMyTrip, Booking.com'],
    text: 'Wayinn, {{1}}: there are {{2}} OTA rate updates to make on {{3}}. Reply OTA to see each rate, or open Wayinn, Rates, OTA sync.',
  },
  ota_booking_attention: {
    audience: 'staff', subject: (p) => `OTA booking ${p.code} needs attention`,
    params: (p) => [p.hotel, p.ota, p.code, p.problem],
    sample: ['Hotel Platinum Inn', 'Booking.com', 'BDC-4412', 'no Deluxe room is free on 12 Dec 2026 (overbooked)'],
    text: 'Wayinn alert for {{1}}: the {{2}} booking {{3}} needs attention. Details: {{4}}. Please open Wayinn, Bookings to fix it.',
  },
  room_checkout_alert: {
    audience: 'staff', subject: (p) => `Room ${p.room} checked out`,
    params: (p) => [p.room, p.hotel, p.note || '-'],
    sample: ['204', 'Hotel Platinum Inn', 'Next guest arrives today.'],
    text: 'Room {{1}} at {{2}} has just checked out. Note: {{3}} Thank you.',
  },

  // ---- Owner (Setup → Messages & payments → Owner on WhatsApp). Sent to the owner numbers only. ----
  owner_new_booking: {
    audience: 'staff', subject: (p) => `New booking ${p.ref} — ${p.hotel}`,
    params: (p) => [p.hotel, p.guest, p.dates, p.rooms, p.amount, p.advance, p.source, p.ref],
    sample: ['Hotel Platinum Inn', 'Rahul Sharma', '05 Dec to 07 Dec 2026 (2 nights)', '1 x Deluxe', 'Rs. 5,000 + GST', 'Rs. 1,000 received', 'Front desk (walk-in)', 'WI-1042'],
    text: 'New booking at {{1}}. Guest: {{2}}. Stay: {{3}}. Rooms: {{4}}. Amount: {{5}}. Advance: {{6}}. Source: {{7}}. Booking ID: {{8}}. Open Bookings in Wayinn for the details.',
  },
  owner_checkin_alert: {
    audience: 'staff', subject: (p) => `Check-in: room ${p.room} — ${p.hotel}`,
    params: (p) => [p.hotel, p.guest, p.room, p.nights, p.advance, p.ref],
    sample: ['Hotel Platinum Inn', 'Rahul Sharma', '204', '2 nights', 'Rs. 1,000 received', 'WI-1042'],
    text: 'Check-in at {{1}}: {{2}} has checked in to room {{3}} for {{4}}. Advance: {{5}}. Booking ID: {{6}}. Sent by Wayinn.',
  },
  owner_checkout_alert: {
    audience: 'staff', subject: (p) => `Check-out: room ${p.room} — ${p.hotel}`,
    params: (p) => [p.hotel, p.guest, p.room, p.total, p.paid, p.balance],
    sample: ['Hotel Platinum Inn', 'Rahul Sharma', '204', 'Rs. 5,600', 'Rs. 5,600', 'Rs. 0 (fully paid)'],
    text: 'Check-out at {{1}}: {{2}} has checked out of room {{3}}. Bill total: {{4}}. Paid: {{5}}. Balance due: {{6}}. Sent by Wayinn.',
  },
  owner_booking_cancelled: {
    audience: 'staff', subject: (p) => `Booking ${p.ref} ${p.what} — ${p.hotel}`,
    params: (p) => [p.hotel, p.ref, p.guest, p.dates, p.what, p.reason],
    sample: ['Hotel Platinum Inn', 'WI-1042', 'Rahul Sharma', '05 Dec to 07 Dec 2026', 'cancelled', 'Plans changed'],
    text: 'Booking update at {{1}}: booking {{2}} for {{3}} ({{4}}) has been {{5}}. Reason: {{6}}. Sent by Wayinn.',
  },
  owner_payment_alert: {
    audience: 'staff', subject: (p) => `Payment ${p.amount} — ${p.hotel}`,
    params: (p) => [p.hotel, p.amount, p.kind, p.guest, p.detail, p.method, p.by],
    sample: ['Hotel Platinum Inn', 'Rs. 2,500', 'advance', 'Rahul Sharma', 'room 204, booking WI-1042', 'UPI', 'Reception'],
    text: 'Payment received at {{1}}: {{2}} as {{3}} from {{4}} ({{5}}). Method: {{6}}. Recorded by: {{7}}. Sent by Wayinn.',
  },
  owner_attention_alert: {
    audience: 'staff', subject: (p) => `Attention: ${p.what}`,
    params: (p) => [p.hotel, p.what, p.by],
    sample: ['Hotel Platinum Inn', '25% discount (Rs. 1,250) on the bill of Rahul Sharma, room 204. Reason: regular guest', 'Reception'],
    text: 'Attention needed at {{1}}: {{2}}. Done by: {{3}}. Please review this in Wayinn.',
  },
  owner_morning_summary: {
    audience: 'staff', subject: (p) => `Morning report — ${p.hotel}`,
    params: (p) => [p.hotel, fmt(p.date), p.arrivals, p.departures, p.ready, p.to_clean, p.hk, p.maint],
    sample: ['Hotel Platinum Inn', '05 Dec 2026', '4 (1 already checked in)', '3', '6', '2', '3', '1 (1 urgent)'],
    text: 'Morning report for {{1}}, {{2}}. Arrivals today: {{3}}. Departures today: {{4}}. Vacant rooms ready: {{5}}. Vacant rooms to clean: {{6}}. Pending housekeeping tasks: {{7}}. Open maintenance: {{8}}. Reply TODAY for the guest list or STATUS for the full summary.',
  },
  owner_night_summary: {
    audience: 'staff', subject: (p) => `Day-end report — ${p.hotel}`,
    params: (p) => [p.hotel, fmt(p.date), p.revenue, p.rooms, p.food, p.other, p.collected, p.unpaid, p.occupancy, p.orders, p.attention],
    sample: ['Hotel Platinum Inn', '05 Dec 2026', 'Rs. 24,500', 'Rs. 19,000', 'Rs. 4,500', 'Rs. 1,000', 'Rs. 21,000', 'Rs. 3,200 (2 bills)', '75% (9 of 12 rooms)', '18 (1 cancelled)', '2 items, e.g. Room 105 checked out with Rs. 1,200 unpaid'],
    text: 'Day-end report for {{1}}, {{2}}. Revenue before GST: {{3}} (rooms {{4}}, food {{5}}, other {{6}}). Collected today: {{7}}. Unpaid bills: {{8}}. Occupancy: {{9}}. Restaurant orders: {{10}}. Needs attention: {{11}}. Reply CASH or STATUS for details.',
  },
};

/** Template values may not contain new lines, tabs or more than 4 spaces in a row (Meta error #132018). */
export const paramText = (v) => String(v ?? '-').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, 900) || '-';

/** The body Meta expects for POST /{waba-id}/message_templates. */
export function templateCreateBody(name, language = 'en') {
  const t = TEMPLATES[name];
  return {
    name, language, category: 'UTILITY',
    components: [{ type: 'BODY', text: t.text, example: { body_text: [t.sample] } }],
  };
}

export function renderText(template, payload) {
  const t = TEMPLATES[template];
  if (!t) return null;
  const vals = t.params(payload);
  return t.text.replace(/\{\{(\d+)\}\}/g, (_m, n) => String(vals[Number(n) - 1] ?? ''));
}

/** Indian mobile numbers to the 91XXXXXXXXXX form WhatsApp and MSG91 expect. Other countries need a + prefix. */
export function normalizePhone(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let d = s.replace(/\D/g, '');
  if (s.startsWith('+')) return d.length >= 8 ? d : null;
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10 && /^[6-9]/.test(d)) return `91${d}`;
  if (d.length === 12 && d.startsWith('91')) return d;
  return null;
}
