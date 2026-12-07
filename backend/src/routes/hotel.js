import { Router } from 'express';
import express from 'express';
import { sniffMime } from '../lib/idcheck.js';
import { z } from 'zod';
import { one, many } from '../db.js';
import { parse } from '../lib/validate.js';
import { requireStaff, requirePerm } from '../middleware/auth.js';
import { PERMISSIONS, ROLE_PERMISSIONS } from '../lib/permissions.js';
import { taxSettings } from '../lib/money.js';
import { audit } from '../lib/audit.js';
import { badRequest, forbidden } from '../lib/errors.js';
import { loadIntegrations, integrationStatus, randomToken, sha256, loadPlatformWhatsApp, whatsappSender, whatsappReady,
  maskedIntegrations, saveIntegrations, WHATSAPP_FIELDS } from '../lib/integrations.js';
import { sendWhatsAppHello, whatsAppTemplateStatus, createWhatsAppTemplates, ProviderError } from '../lib/providers.js';
import { TEMPLATES, normalizePhone } from '../lib/messages.js';
import { query } from '../db.js';
import { publicUrl } from '../config.js';
import { OWNER_EVENTS, TIME_RE, ownerConfig, summaryMessage } from '../lib/owner.js';
import { queueToPhones } from '../lib/notify.js';

const r = Router();
r.use('/hotel', requireStaff);

r.get('/hotel', async (req, res) => {
  const h = req.hotel;
  const plan = h.plan_id ? await one('SELECT code, name, max_rooms, max_staff FROM plans WHERE id = $1', [h.plan_id]) : null;
  const logo = await one('SELECT updated_at FROM hotel_logos WHERE hotel_id = $1', [h.id]);
  res.json({ ...h, tax: taxSettings(h), plan, has_logo: !!logo, logo_updated_at: logo?.updated_at || null });
});

// ---------------------------------------------------------------
// Hotel logo (Setup → Hotel & tax). Printed on invoices. Saved as a PNG of at most 800 × 400 px.
// ---------------------------------------------------------------
r.get('/hotel/logo', async (req, res) => {
  const l = await one('SELECT mime_type, data FROM hotel_logos WHERE hotel_id = $1', [req.hotelId]);
  if (!l) return res.status(404).json({ error: 'No logo' });
  res.set({ 'content-type': l.mime_type, 'cache-control': 'private, no-cache' });
  res.send(l.data);
});

r.put('/hotel/logo', requirePerm('hotel.settings'), express.raw({ type: () => true, limit: 5 * 1024 * 1024 }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('The file is empty');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(sniffMime(req.body))) throw badRequest('Upload the logo as a PNG, JPG or WebP picture');
  const sharp = (await import('sharp')).default;
  let png;
  try {
    png = await sharp(req.body, { failOn: 'none' }).rotate().resize({ width: 800, height: 400, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  } catch { throw badRequest('This picture could not be read. Try another file.'); }
  await one(`INSERT INTO hotel_logos (hotel_id, mime_type, data) VALUES ($1,'image/png',$2)
             ON CONFLICT (hotel_id) DO UPDATE SET mime_type = EXCLUDED.mime_type, data = EXCLUDED.data, updated_at = now() RETURNING hotel_id`, [req.hotelId, png]);
  await audit(req, 'hotel.logo_updated', 'hotel', req.hotelId, { bytes: png.length });
  res.json({ ok: true, has_logo: true });
});

r.delete('/hotel/logo', requirePerm('hotel.settings'), async (req, res) => {
  await query('DELETE FROM hotel_logos WHERE hotel_id = $1', [req.hotelId]);
  await audit(req, 'hotel.logo_removed', 'hotel', req.hotelId);
  res.json({ ok: true, has_logo: false });
});

const settingsSchema = z.object({
  name: z.string().min(2).optional(),
  legal_name: z.string().nullable().optional(),
  gstin: z.string().regex(/^[0-9A-Z]{15}$/, 'GSTIN must be 15 characters').nullable().optional().or(z.literal('')),
  address: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  state_code: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  currency: z.string().length(3).optional(),
  timezone: z.string().optional(),
  checkin_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  checkout_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  invoice_prefix: z.string().max(6).optional(),
  settings: z.object({
    tax: z.object({
      room_slabs: z.array(z.object({ upto_paise: z.number().int().nullable(), rate: z.number().min(0).max(40) })).optional(),
      food_rate: z.number().min(0).max(40).optional(),
      service_rate: z.number().min(0).max(40).optional(),
      room_sac: z.string().optional(),
      food_sac: z.string().optional(),
      service_sac: z.string().optional(),
    }).optional(),
    qr_orders_require_accept: z.boolean().optional(),
    qr_show_bill: z.boolean().optional(),
    discount_alert_pct: z.number().min(0).max(100).optional(),
    registration_fields: z.array(z.object({ key: z.string(), label: z.string(), required: z.boolean().default(false) })).optional(),
    invoice_footer: z.string().optional(),
    // Kitchen timings (hotel's local time). null = kitchen open all day. Guest QR food orders are refused outside them.
    kitchen_hours: z.object({ open: z.string().regex(TIME_RE, 'Time like 07:00'), close: z.string().regex(TIME_RE, 'Time like 23:00') })
      .refine((k) => k.open !== k.close, 'Kitchen opening and closing time cannot be the same').nullable(),
    // Guest messages: which channels the hotel pays for (keys are added by Wayne E Solutions).
    notifications: z.object({ whatsapp: z.boolean().default(false), sms: z.boolean().default(false), email: z.boolean().default(false) }).optional(),
    // Staff without a login (housekeeping, maintenance) get alerts on these numbers.
    staff_alert_phones: z.array(z.string().trim().regex(/^\+?[0-9 -]{8,16}$/, 'Phone numbers only')).max(10).optional(),
    staff_alert_channel: z.enum(['whatsapp', 'sms']).optional(),
    checkout_alert: z.boolean().optional(),
    // Housekeeping / maintenance people with a WhatsApp number but no login: new tasks go to their team, and they can reply DONE / FIXED.
    staff_contacts: z.array(z.object({
      name: z.string().trim().min(1).max(60), phone: z.string().trim().regex(/^\+?[0-9 -]{8,16}$/, 'Phone numbers only'),
      team: z.enum(['housekeeping', 'maintenance']),
    })).max(20).optional(),
    team_alerts: z.boolean().optional(),
    // Owner on WhatsApp: live alerts (each can be switched off), morning / day-end summaries, and commands.
    owner_alerts: z.object({
      phones: z.array(z.string().trim().regex(/^\+?[0-9 -]{8,16}$/, 'Phone numbers only')).max(5).default([]),
      events: z.object(Object.fromEntries(Object.keys(OWNER_EVENTS).map((k) => [k, z.boolean()]))).partial().default({}),
      morning_summary: z.boolean().default(true), morning_time: z.string().regex(TIME_RE, 'Time like 08:00').default('08:00'),
      night_summary: z.boolean().default(true), night_time: z.string().regex(TIME_RE, 'Time like 22:00').default('22:00'),
      commands: z.boolean().default(true),
    }).optional(),
    // Advance payment on the public booking page (Razorpay).
    online_deposit: z.object({ mode: z.enum(['off', 'first_night', 'percent', 'full']), percent: z.number().int().min(1).max(100).default(25) }).optional(),
  }).partial().optional(),
});

r.put('/hotel', requirePerm('hotel.settings'), async (req, res) => {
  const body = parse(settingsSchema, req.body);
  // GST state code is the first two digits of the GSTIN; CGST/SGST vs IGST depends on it.
  const gstin = body.gstin !== undefined ? body.gstin || null : req.hotel.gstin;
  const gstState = gstin && /^\d{2}/.test(gstin) ? gstin.slice(0, 2) : null;
  if (body.state_code !== undefined && body.state_code !== null && body.state_code !== '') {
    body.state_code = String(body.state_code).trim().padStart(2, '0');
    if (!/^\d{2}$/.test(body.state_code)) throw badRequest('GST state code must be 2 digits');
    if (gstState && body.state_code !== gstState) throw badRequest(`GST state code must be ${gstState} to match the GSTIN`);
  } else if (gstState && (body.gstin !== undefined || body.state_code !== undefined || !req.hotel.state_code)) {
    body.state_code = gstState;
  }
  const { settings, ...cols } = body;
  if (settings?.owner_alerts) {
    const o = settings.owner_alerts;
    const bad = o.phones.find((p) => !normalizePhone(p));
    if (bad) throw badRequest(`Owner WhatsApp number "${bad}" is not a valid mobile number`);
    o.phones = [...new Set(o.phones.map(normalizePhone))];
    // Alerts start from the moment numbers are added: older events are never sent.
    const before = req.hotel.settings?.owner_alerts || {};
    o.enabled_at = o.phones.length ? (before.phones?.length && before.enabled_at ? before.enabled_at : new Date().toISOString()) : null;
  }
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(cols)) { vals.push(v === '' ? null : v); sets.push(`${k} = $${vals.length}`); }
  if (settings) {
    const merged = { ...req.hotel.settings, ...settings, tax: { ...(req.hotel.settings.tax || {}), ...(settings.tax || {}) } };
    vals.push(JSON.stringify(merged)); sets.push(`settings = $${vals.length}`);
  }
  if (!sets.length) return res.json(req.hotel);
  vals.push(req.hotelId);
  const updated = await one(`UPDATE hotels SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  await audit(req, 'hotel.settings_updated', 'hotel', req.hotelId, { changed: Object.keys(body) });
  res.json(updated);
});

// Which outside services are connected (no keys, only yes/no), and the hotel's channel-manager / iCal links.
r.get('/hotel/integrations', requirePerm('hotel.settings'), async (req, res) => {
  const i = await loadIntegrations(req.hotelId);
  const types = await many('SELECT id, name FROM room_types WHERE hotel_id = $1 AND active ORDER BY base_rate_paise', [req.hotelId]);
  const apiBase = publicUrl('/api');
  res.json({
    ...integrationStatus(i, await loadPlatformWhatsApp()),
    channel_api_base: `${apiBase}/channel/v1`,
    ical_links: i.ical_token ? types.map((t) => ({ room_type: t.name, url: `${apiBase}/channel/ical/${i.ical_token}/${t.id}.ics` })) : [],
  });
});

// ---------------------------------------------------------------
// The hotel's own WhatsApp number, connected by the owner (the super admin can do the same from Platform).
// Secrets are never sent back: only the last 4 characters. Without its own number the hotel uses Wayinn's
// shared number, if Wayne E Solutions has set it up.
// ---------------------------------------------------------------
const ownerOnly = (req, _res, next) => next(req.user.role === 'owner' ? undefined : forbidden('Only the owner can change the WhatsApp connection'));
const ownWhatsApp = async (hotelId) => {
  const m = maskedIntegrations(await loadIntegrations(hotelId), await loadPlatformWhatsApp());
  return { ...Object.fromEntries(WHATSAPP_FIELDS.map((k) => [k, m[k]])), status: m.status, webhook_url: publicUrl(`/api/webhooks/whatsapp/${hotelId}`) };
};
const providerCall = async (fn) => {
  try { return await fn(); } catch (e) { if (e instanceof ProviderError) throw badRequest(e.message); throw e; }
};
const digits = (msg) => z.string().trim().regex(/^\d{6,20}$/, msg).nullable().optional().or(z.literal(''));
r.get('/hotel/whatsapp', requirePerm('hotel.settings'), ownerOnly, async (req, res) => res.json(await ownWhatsApp(req.hotelId)));
r.put('/hotel/whatsapp', requirePerm('hotel.settings'), ownerOnly, async (req, res) => {
  const opt = z.string().trim().max(500).nullable().optional();
  const b = parse(z.object({
    whatsapp_phone_number_id: digits('Phone number ID is digits only (WhatsApp Manager → API setup)'),
    whatsapp_waba_id: digits('WhatsApp Business Account ID is digits only (WhatsApp Manager → Account tools)'),
    whatsapp_token: opt, whatsapp_verify_token: opt, whatsapp_app_secret: opt, whatsapp_language: z.string().trim().max(10).optional(),
  }), req.body);
  await saveIntegrations(req.hotelId, b);
  await audit(req, 'hotel.whatsapp_updated', 'hotel', req.hotelId, { fields: Object.keys(b) });
  res.json(await ownWhatsApp(req.hotelId));
});
r.post('/hotel/whatsapp/test', requirePerm('hotel.settings'), ownerOnly, async (req, res) => {
  const to = normalizePhone(parse(z.object({ to: z.string() }), req.body).to);
  if (!to) throw badRequest('Enter a valid mobile number');
  const keys = await whatsappSender(req.hotelId);
  if (!keys) throw badRequest('WhatsApp is not connected yet');
  const out = await providerCall(() => sendWhatsAppHello(keys, to));
  res.json({ ok: true, message_id: out.ref, via: keys.via });
});
const ownTemplateKeys = async (hotelId) => {
  const own = await loadIntegrations(hotelId);
  if (!whatsappReady(own)) throw badRequest('Connect your own WhatsApp number first. On the shared Wayinn number the templates are already handled for you.');
  if (!own.whatsapp_waba_id) throw badRequest('Add the WhatsApp Business Account ID first');
  return own;
};
r.get('/hotel/whatsapp/templates', requirePerm('hotel.settings'), ownerOnly, async (req, res) => {
  const keys = await ownTemplateKeys(req.hotelId);
  const st = await providerCall(() => whatsAppTemplateStatus(keys));
  res.json(Object.keys(TEMPLATES).map((name) => ({ name, status: st[name]?.status || 'MISSING', error: st[name]?.reason || null })));
});
r.post('/hotel/whatsapp/templates', requirePerm('hotel.settings'), ownerOnly, async (req, res) => {
  const keys = await ownTemplateKeys(req.hotelId);
  const rows = await providerCall(() => createWhatsAppTemplates(keys));
  await audit(req, 'hotel.whatsapp_templates_created', 'hotel', req.hotelId, { created: rows.filter((x) => x.created).map((x) => x.name) });
  res.json(rows);
});

// Owner on WhatsApp: send the morning or day-end summary now, to check the numbers and the templates.
r.post('/hotel/owner-alerts/test', requirePerm('hotel.settings'), async (req, res) => {
  const { kind } = parse(z.object({ kind: z.enum(['morning', 'night']).default('morning') }), req.body || {});
  const cfg = ownerConfig(req.hotel);
  if (!cfg.phones.length) throw badRequest('Add and save at least one owner WhatsApp number first');
  const queued = await queueToPhones(req.hotelId, cfg.phones, ...(await summaryMessage(req.hotel, kind)));
  await audit(req, 'hotel.owner_summary_test', 'hotel', req.hotelId, { kind, queued });
  res.json({ queued, phones: cfg.phones });
});

// Channel-manager API key: shown once, only its hash is kept. Making a new one stops the old one.
r.post('/hotel/channel-key', requirePerm('hotel.settings'), async (req, res) => {
  const key = `wyn_${req.hotelId}_${randomToken(20)}`;
  await query(`INSERT INTO hotel_integrations (hotel_id, channel_key_hash, channel_key_hint) VALUES ($1,$2,$3)
               ON CONFLICT (hotel_id) DO UPDATE SET channel_key_hash = $2, channel_key_hint = $3, updated_at = now()`,
  [req.hotelId, sha256(key), key.slice(-4)]);
  await audit(req, 'hotel.channel_key_created', 'hotel', req.hotelId, { hint: key.slice(-4) });
  res.status(201).json({ key, hint: key.slice(-4) });
});
r.delete('/hotel/channel-key', requirePerm('hotel.settings'), async (req, res) => {
  await query('UPDATE hotel_integrations SET channel_key_hash = NULL, channel_key_hint = NULL WHERE hotel_id = $1', [req.hotelId]);
  await audit(req, 'hotel.channel_key_removed', 'hotel', req.hotelId, {});
  res.json({ ok: true });
});

// Calendar (iCal) links that OTAs such as Airbnb or Booking.com can read to block sold-out dates.
r.post('/hotel/ical-token', requirePerm('hotel.settings'), async (req, res) => {
  const token = randomToken(16);
  await query(`INSERT INTO hotel_integrations (hotel_id, ical_token) VALUES ($1,$2)
               ON CONFLICT (hotel_id) DO UPDATE SET ical_token = $2, updated_at = now()`, [req.hotelId, token]);
  await audit(req, 'hotel.ical_link_created', 'hotel', req.hotelId, {});
  res.status(201).json({ ok: true });
});
r.delete('/hotel/ical-token', requirePerm('hotel.settings'), async (req, res) => {
  await query('UPDATE hotel_integrations SET ical_token = NULL WHERE hotel_id = $1', [req.hotelId]);
  res.json({ ok: true });
});

// Recent WhatsApp / SMS / email messages and whether they went out.
r.get('/hotel/messages', requirePerm('hotel.settings'), async (req, res) => {
  res.json(await many(
    `SELECT id, channel, audience, recipient, template, status, error, attempts, created_at, sent_at, payload->>'guest_name' AS guest_name
       FROM notifications_outbox WHERE hotel_id = $1 ORDER BY id DESC LIMIT 100`, [req.hotelId]));
});

r.get('/hotel/permissions', (_req, res) => res.json({ permissions: PERMISSIONS, roles: ROLE_PERMISSIONS }));

// Shift handover notes
r.get('/hotel/handover', async (req, res) => {
  res.json(await many(
    `SELECT h.*, u.name AS user_name FROM handover_notes h LEFT JOIN users u ON u.id = h.user_id
      WHERE h.hotel_id = $1 AND (NOT h.resolved OR h.created_at > now() - interval '2 days')
      ORDER BY h.resolved, h.created_at DESC LIMIT 100`, [req.hotelId]));
});
r.post('/hotel/handover', async (req, res) => {
  const b = parse(z.object({ note: z.string().min(1), department: z.string().default('front_desk') }), req.body);
  res.status(201).json(await one(
    `INSERT INTO handover_notes (hotel_id, user_id, department, note) VALUES ($1,$2,$3,$4) RETURNING *`,
    [req.hotelId, req.user.id, b.department, b.note]));
});
r.patch('/hotel/handover/:id', async (req, res) => {
  const row = await one(`UPDATE handover_notes SET resolved = $1 WHERE id = $2 AND hotel_id = $3 RETURNING *`,
    [!!req.body.resolved, req.params.id, req.hotelId]);
  res.json(row);
});

// Audit / activity history
r.get('/hotel/audit', requirePerm('audit.view'), async (req, res) => {
  const { entity_type, entity_id, limit = 200 } = req.query;
  const vals = [req.hotelId];
  let where = 'a.hotel_id = $1';
  if (entity_type === 'booking' && entity_id) {
    // A booking's history also covers its stays (check-in, modify, cancel, no-show…), which are logged against the stay.
    vals.push(Number(entity_id), String(entity_id));
    where += ` AND ((a.entity_type = 'booking' AND a.entity_id = $${vals.length - 1}) OR (a.entity_type = 'stay' AND a.data->>'booking_id' = $${vals.length}))`;
  } else {
    if (entity_type) { vals.push(entity_type); where += ` AND a.entity_type = $${vals.length}`; }
    if (entity_id) { vals.push(entity_id); where += ` AND a.entity_id = $${vals.length}`; }
  }
  vals.push(Math.min(Number(limit) || 200, 1000));
  res.json(await many(
    `SELECT a.*, COALESCE((a.data->>'via_support')::boolean, false) AS via_support,
            CASE WHEN a.actor_type = 'platform' THEN 'Wayne E Solutions: ' || COALESCE(pa.name, pa.email, a.data->>'by')
                 WHEN a.data->>'via_support' = 'true' THEN u.name || ' (support: ' || COALESCE(a.data->>'support_admin', 'Wayne E Solutions') || ')'
                 ELSE u.name END AS actor_name
       FROM audit_logs a
       LEFT JOIN users u ON a.actor_type = 'staff' AND u.id = a.actor_id
       LEFT JOIN platform_admins pa ON a.actor_type = 'platform' AND pa.id = a.actor_id
      WHERE ${where} ORDER BY a.created_at DESC LIMIT $${vals.length}`, vals));
});

export default r;
