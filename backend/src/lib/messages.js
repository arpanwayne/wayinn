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
  room_checkout_alert: {
    audience: 'staff', subject: (p) => `Room ${p.room} checked out`,
    params: (p) => [p.room, p.hotel, p.note || '-'],
    sample: ['204', 'Hotel Platinum Inn', 'Next guest arrives today.'],
    text: 'Room {{1}} at {{2}} has just checked out. Note: {{3}} Thank you.',
  },
};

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
