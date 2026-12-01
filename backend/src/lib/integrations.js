// Per-hotel keys for WhatsApp, SMS, email, Razorpay and the channel manager.
// Only the super admin can see or change them; hotel staff only ever get "connected / not connected".
import crypto from 'node:crypto';
import { one, query } from '../db.js';

export async function loadIntegrations(hotelId, db = { one }) {
  return (await db.one('SELECT * FROM hotel_integrations WHERE hotel_id = $1', [hotelId])) || { hotel_id: hotelId, sms_templates: {} };
}

export const whatsappReady = (i) => !!(i?.whatsapp_phone_number_id && i?.whatsapp_token);

// ---------------------------------------------------------------
// Wayinn's shared WhatsApp number (platform_integrations, one row). A hotel without its own number sends
// from it, unless the super admin switched that off for the hotel. The hotel's name is in every template,
// so guests and staff still see which hotel the message is about.
// ---------------------------------------------------------------
export async function loadPlatformWhatsApp(db = { one }) {
  return (await db.one('SELECT * FROM platform_integrations WHERE id = 1')) || {};
}

/** The keys a WhatsApp message for this hotel goes out with: { ...keys, via: 'own' | 'shared' } or null. */
export async function whatsappSender(hotelId, integ = null) {
  const own = integ || await loadIntegrations(hotelId);
  if (whatsappReady(own)) return { ...own, via: 'own' };
  if (own.use_shared_whatsapp === false) return null;
  const shared = await loadPlatformWhatsApp();
  return whatsappReady(shared) ? { ...shared, via: 'shared' } : null;
}
export const whatsappInboundReady = (i) => whatsappReady(i) && !!(i?.whatsapp_verify_token && i?.whatsapp_app_secret);
export const smsReady = (i) => !!i?.sms_auth_key;
export const emailReady = (i) => !!(i?.smtp_host && i?.email_from);
export const razorpayReady = (i) => !!(i?.razorpay_key_id && i?.razorpay_key_secret);

/** What hotel staff may see. */
export function integrationStatus(i, shared = null) {
  const own = whatsappReady(i);
  const viaShared = !own && i?.use_shared_whatsapp !== false && whatsappReady(shared);
  return {
    whatsapp: own || viaShared, whatsapp_via: own ? 'own' : viaShared ? 'shared' : null,
    whatsapp_inbound: own ? whatsappInboundReady(i) : viaShared && whatsappInboundReady(shared),
    whatsapp_templates: !!(own ? i?.whatsapp_waba_id : viaShared && shared?.whatsapp_waba_id),
    sms: smsReady(i), email: emailReady(i), razorpay: razorpayReady(i),
    channel_key_hint: i?.channel_key_hint || null, ical_enabled: !!i?.ical_token,
  };
}

const mask = (v) => (v ? `••••${String(v).slice(-4)}` : null);
const SECRET = ['whatsapp_token', 'whatsapp_app_secret', 'whatsapp_verify_token', 'sms_auth_key', 'smtp_pass', 'razorpay_key_secret', 'razorpay_webhook_secret'];
export const WHATSAPP_FIELDS = ['whatsapp_phone_number_id', 'whatsapp_token', 'whatsapp_waba_id', 'whatsapp_language', 'whatsapp_verify_token', 'whatsapp_app_secret'];
export const INTEGRATION_FIELDS = [...WHATSAPP_FIELDS, 'use_shared_whatsapp', 'sms_auth_key', 'sms_templates',
  'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'email_from', 'razorpay_key_id', 'razorpay_key_secret', 'razorpay_webhook_secret'];

/** What the super admin sees: secrets masked to their last 4 characters. */
export function maskedIntegrations(i, shared = null) {
  const out = {};
  for (const k of INTEGRATION_FIELDS) out[k] = SECRET.includes(k) ? mask(i?.[k]) : i?.[k] ?? null;
  out.sms_templates = i?.sms_templates || {};
  out.use_shared_whatsapp = i?.use_shared_whatsapp !== false;
  return { ...out, status: integrationStatus(i, shared) };
}

/** Wayinn's shared number as the super admin sees it (secrets masked). */
export function maskedPlatformWhatsApp(p) {
  const out = {};
  for (const k of WHATSAPP_FIELDS) out[k] = SECRET.includes(k) ? mask(p?.[k]) : p?.[k] ?? null;
  return { ...out, ready: whatsappReady(p), inbound_ready: whatsappInboundReady(p) };
}

export async function savePlatformWhatsApp(patch) {
  const keys = WHATSAPP_FIELDS.filter((k) => patch[k] !== undefined && !(typeof patch[k] === 'string' && patch[k].startsWith('••••')));
  if (!keys.length) return;
  const vals = keys.map((k) => (k === 'whatsapp_language' ? patch[k] || 'en' : patch[k] === '' ? null : patch[k]));
  await query(`UPDATE platform_integrations SET ${keys.map((k, n) => `${k} = $${n + 1}`).join(', ')}, updated_at = now() WHERE id = 1`, vals);
}

/** Save only the fields that were sent. undefined = keep, null or '' = clear. */
export async function saveIntegrations(hotelId, patch) {
  // A masked value sent back unchanged ("••••1234") means "keep the saved secret".
  const keys = INTEGRATION_FIELDS.filter((k) => patch[k] !== undefined && !(typeof patch[k] === 'string' && patch[k].startsWith('••••')));
  await query('INSERT INTO hotel_integrations (hotel_id) VALUES ($1) ON CONFLICT (hotel_id) DO NOTHING', [hotelId]);
  if (!keys.length) return;
  const vals = keys.map((k) => {
    const v = patch[k];
    if (k === 'sms_templates') return JSON.stringify(v || {});
    if (k === 'whatsapp_language') return v || 'en';
    if (k === 'use_shared_whatsapp') return v !== false;
    return v === '' ? null : v;
  });
  await query(`UPDATE hotel_integrations SET ${keys.map((k, n) => `${k} = $${n + 2}`).join(', ')}, updated_at = now() WHERE hotel_id = $1`,
    [hotelId, ...vals]);
}

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('hex');

/** Constant-time compare of two hex/ASCII strings. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export const hmacHex = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
