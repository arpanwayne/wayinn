// Wayne E Solutions super-admin console: hotel onboarding, plans, subscriptions, support
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { one, many, tx } from '../db.js';
import { parse, idParam } from '../lib/validate.js';
import { requirePlatform, signToken } from '../middleware/auth.js';
import { notFound, badRequest, conflict } from '../lib/errors.js';
import { removeRow } from '../lib/remove.js';
import { audit } from '../lib/audit.js';
import { loadIntegrations, maskedIntegrations, saveIntegrations, whatsappReady, whatsappSender,
  loadPlatformWhatsApp, maskedPlatformWhatsApp, savePlatformWhatsApp } from '../lib/integrations.js';
import { sendWhatsAppHello, whatsAppTemplateStatus, createWhatsAppTemplates, ProviderError } from '../lib/providers.js';
import { TEMPLATES } from '../lib/messages.js';
import { normalizePhone } from '../lib/messages.js';
import { publicUrl, publicUrlProblems } from '../config.js';
import { loadGoogle } from '../lib/google/sync.js';
import { landingTemplate } from './google.js';
import { checkNewLogin } from '../lib/login.js';

const r = Router();
r.use('/platform', (req, res, next) => (req.path.startsWith('/auth/') ? next() : requirePlatform(req, res, next)));

r.get('/platform/stats', async (_req, res) => {
  res.json(await one(
    `SELECT (SELECT count(*)::int FROM hotels) AS hotels,
            (SELECT count(*)::int FROM hotels WHERE subscription_status = 'active') AS active,
            (SELECT count(*)::int FROM hotels WHERE subscription_status = 'trial') AS trial,
            (SELECT count(*)::int FROM hotels WHERE subscription_status IN ('past_due','suspended')) AS at_risk,
            (SELECT count(*)::int FROM rooms WHERE active) AS rooms,
            (SELECT count(*)::int FROM stays WHERE status = 'checked_in') AS guests_in_house,
            (SELECT COALESCE(SUM(p.price_monthly_paise),0) FROM hotels h JOIN plans p ON p.id = h.plan_id WHERE h.subscription_status = 'active') AS mrr_paise`));
});

r.get('/platform/plans', async (_req, res) => res.json(await many(
  'SELECT p.*, (SELECT count(*)::int FROM hotels h WHERE h.plan_id = p.id) AS hotel_count FROM plans p ORDER BY price_monthly_paise')));
const planSchema = z.object({
  code: z.string().min(2), name: z.string().min(2), max_rooms: z.number().int().positive(), max_staff: z.number().int().positive().nullable().optional(),
  price_monthly_paise: z.number().int().min(0), features: z.record(z.string(), z.any()).default({}), active: z.boolean().default(true),
});
r.post('/platform/plans', async (req, res) => {
  const b = parse(planSchema, req.body);
  res.status(201).json(await one(
    `INSERT INTO plans (code, name, max_rooms, max_staff, price_monthly_paise, features, active) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [b.code, b.name, b.max_rooms, b.max_staff ?? null, b.price_monthly_paise, JSON.stringify(b.features), b.active]));
});
r.put('/platform/plans/:id', async (req, res) => {
  const b = parse(planSchema.partial(), req.body);
  const keys = Object.keys(b);
  const row = await one(`UPDATE plans SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
    [...keys.map((k) => (k === 'features' ? JSON.stringify(b[k]) : b[k])), idParam(req.params.id)]);
  if (!row) throw notFound();
  res.json(row);
});

// A plan can be deleted only while no hotel is on it; otherwise switch it off (active = false) so it
// is no longer offered to new hotels.
r.delete('/platform/plans/:id', async (req, res) => {
  const id = idParam(req.params.id);
  const { n } = await one('SELECT count(*)::int AS n FROM hotels WHERE plan_id = $1', [id]);
  if (n) throw conflict(`${n} hotel(s) are on this plan. Move them to another plan, or switch the plan off instead.`);
  const row = await removeRow('DELETE FROM plans WHERE id = $1 RETURNING id, name', [id], 'This plan is still in use.');
  await audit({ ...req, hotelId: null }, 'platform.plan_deleted', 'plan', id, { name: row.name, by: req.admin.email });
  res.json({ ok: true });
});

r.get('/platform/hotels', async (_req, res) => {
  res.json(await many(
    `SELECT h.id, h.name, h.slug, h.city, h.phone, h.email, h.subscription_status, h.trial_ends_at, h.created_at, p.name AS plan, p.max_rooms,
            COALESCE((h.settings->'addons'->>'rate_guard')::boolean, false) AS rate_guard,
            (SELECT count(*)::int FROM rooms r WHERE r.hotel_id = h.id AND r.active) AS rooms,
            (SELECT count(*)::int FROM users u WHERE u.hotel_id = h.id AND u.active) AS staff,
            (SELECT max(created_at) FROM audit_logs a WHERE a.hotel_id = h.id) AS last_activity,
            CASE WHEN i.whatsapp_phone_number_id IS NOT NULL AND i.whatsapp_token IS NOT NULL THEN 'own'
                 WHEN COALESCE(i.use_shared_whatsapp, true) AND pi.whatsapp_phone_number_id IS NOT NULL AND pi.whatsapp_token IS NOT NULL THEN 'shared'
            END AS whatsapp
       FROM hotels h LEFT JOIN plans p ON p.id = h.plan_id LEFT JOIN hotel_integrations i ON i.hotel_id = h.id
       CROSS JOIN platform_integrations pi
      ORDER BY h.created_at DESC`));
});

r.get('/platform/hotels/:id', async (req, res) => {
  const id = idParam(req.params.id);
  const h = await one('SELECT * FROM hotels WHERE id = $1', [id]);
  if (!h) throw notFound();
  h.users = await many('SELECT id, name, email, role, active, last_login_at FROM users WHERE hotel_id = $1 ORDER BY role, name', [id]);
  res.json(h);
});

// Onboard a hotel together with its owner account
r.post('/platform/hotels', async (req, res) => {
  const b = parse(z.object({
    name: z.string().min(2), slug: z.string().regex(/^[a-z0-9-]{3,40}$/, 'lowercase letters, numbers and dashes'),
    city: z.string().optional(), state: z.string().optional(), phone: z.string().optional(), email: z.string().optional(),
    gstin: z.string().optional(), plan_id: z.number().int().optional(), trial_days: z.number().int().min(0).max(90).default(14),
    // Hotel email and the owner's login email are optional: the owner can sign in with a mobile number instead.
    owner: z.object({ name: z.string().min(2), email: z.string().trim().toLowerCase().optional().nullable(), phone: z.string().trim().optional().nullable(), password: z.string().min(8) }),
  }), req.body);
  for (const k of ['city', 'state', 'phone', 'email', 'gstin']) if (typeof b[k] === 'string' && !b[k].trim()) b[k] = undefined;
  const out = await tx(async (db) => {
    const login = await checkNewLogin(b.owner, db);
    const h = await db.one(
      `INSERT INTO hotels (name, slug, city, state, phone, email, gstin, state_code, plan_id, subscription_status, trial_ends_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'trial', now() + ($10 || ' days')::interval) RETURNING *`,
      [b.name, b.slug, b.city ?? null, b.state ?? null, b.phone ?? null, b.email ?? null, b.gstin ?? null,
        b.gstin && /^\d{2}/.test(b.gstin) ? b.gstin.slice(0, 2) : null, b.plan_id ?? null, b.trial_days]);
    const owner = await db.one(
      `INSERT INTO users (hotel_id, name, email, phone, password_hash, role) VALUES ($1,$2,$3,$4,$5,'owner') RETURNING id, name, email, phone`,
      [h.id, b.owner.name, login.email, login.phone, await bcrypt.hash(b.owner.password, 10)]);
    await db.query(`INSERT INTO stations (hotel_id, name) VALUES ($1,'Kitchen')`, [h.id]);
    await audit({ ...req, hotelId: h.id }, 'platform.hotel_onboarded', 'hotel', h.id, { by: req.admin.email }, db);
    return { hotel: h, owner };
  });
  res.status(201).json(out);
});

r.patch('/platform/hotels/:id', async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({
    plan_id: z.number().int().nullable().optional(),
    subscription_status: z.enum(['trial', 'active', 'past_due', 'suspended', 'cancelled']).optional(),
    trial_ends_at: z.string().nullable().optional(), name: z.string().min(2).optional(),
    city: z.string().nullable().optional(), state: z.string().nullable().optional(),
    phone: z.string().nullable().optional(), email: z.string().nullable().optional(),
  }), req.body);
  const keys = Object.keys(b);
  if (!keys.length) throw badRequest('Nothing to update');
  if (b.plan_id) {
    const plan = await one('SELECT id FROM plans WHERE id = $1', [b.plan_id]);
    if (!plan) throw badRequest('Unknown plan');
  }
  const row = await one(`UPDATE hotels SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
    [...keys.map((k) => b[k]), id]);
  if (!row) throw notFound();
  await audit({ ...req, hotelId: id }, 'platform.hotel_updated', 'hotel', id, { ...b, by: req.admin.email });
  res.json(row);
});

// Paid add-ons for one hotel. Rate Guard (OTA price monitor + Google Hotels) costs us price data, so it is
// switched on here and not by the hotel itself.
r.patch('/platform/hotels/:id/addons', async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ rate_guard: z.boolean() }), req.body);
  const row = await one(
    `UPDATE hotels SET settings = jsonb_set(settings, '{addons}', COALESCE(settings->'addons', '{}'::jsonb) || $2::jsonb) WHERE id = $1 RETURNING id, settings`,
    [id, JSON.stringify(b)]);
  if (!row) throw notFound();
  if (!b.rate_guard) await one(`UPDATE rate_guard_config SET enabled = false WHERE hotel_id = $1 RETURNING hotel_id`, [id]);
  await audit({ ...req, hotelId: id }, 'platform.addons_updated', 'hotel', id, { ...b, by: req.admin.email });
  res.json({ id, addons: row.settings.addons });
});

// Google Hotels (Wayne E Solutions is the connectivity partner). The hotel owner fills in the details; we move
// the hotel from draft → testing (Google's pre-launch checks) → live, or pause it.
r.get('/platform/google', async (_req, res) => {
  const token = process.env.GOOGLE_FEED_TOKEN;
  const base = publicUrl();
  res.json({
    public_url: publicUrl(),
    public_url_problems: publicUrlProblems(),
    partner_key_set: !!process.env.GOOGLE_HOTEL_PARTNER_KEY,
    hotel_list_feed: token ? `${base}/api/google/hotel-list.xml?token=${token}` : null,
    landing_template: landingTemplate(),
    serpapi_key_set: !!process.env.SERPAPI_KEY,
    hotels: await many(
      `SELECT h.id, h.name, h.slug, (h.settings->'addons'->>'rate_guard')::boolean AS rate_guard, g.property_id, g.enabled, g.status, g.last_sync_at, g.last_error,
              g.latitude IS NOT NULL AS has_location, c.enabled AS rate_guard_on, c.provider, c.property_name
         FROM hotels h LEFT JOIN google_hotels g ON g.hotel_id = h.id LEFT JOIN rate_guard_config c ON c.hotel_id = h.id
        ORDER BY h.name`),
  });
});

r.patch('/platform/hotels/:id/google', async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ status: z.enum(['draft', 'testing', 'live', 'paused']) }), req.body);
  await loadGoogle(id);
  const row = await one(`UPDATE google_hotels SET status = $2, updated_at = now() WHERE hotel_id = $1 RETURNING *`, [id, b.status]);
  if (!row) throw notFound();
  await audit({ ...req, hotelId: id }, 'platform.google_status', 'hotel', id, { ...b, by: req.admin.email });
  res.json(row);
});

// OTA rate sync (channel manager). The hotel's link is filled in on its Rates → OTA sync screen; we switch it live.
r.get('/platform/ota-sync', async (_req, res) => {
  res.json({
    api_key_set: !!process.env.CHANNEX_API_KEY,
    api_base: (process.env.CHANNEX_API_BASE || 'https://staging.channex.io/api/v1'),
    hotels: await many(
      `SELECT h.id, h.name, (h.settings->'addons'->>'rate_guard')::boolean AS rate_guard, s.enabled, s.status, s.property_id, s.last_sync_at, s.last_error,
              (SELECT count(*)::int FROM ota_sync_rooms m WHERE m.hotel_id = h.id) AS rooms_mapped,
              (SELECT count(*)::int FROM ota_booking_imports i WHERE i.hotel_id = h.id AND i.status <> 'imported') AS imports_open
         FROM hotels h LEFT JOIN ota_sync s ON s.hotel_id = h.id ORDER BY h.name`),
  });
});

r.patch('/platform/hotels/:id/ota-sync', async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({
    status: z.enum(['draft', 'live', 'paused']).optional(),
    property_id: z.string().trim().max(64).regex(/^[A-Za-z0-9-]*$/, 'Use the property id exactly as Channex shows it').nullable().optional(),
  }), req.body);
  if (!(await one('SELECT id FROM hotels WHERE id = $1', [id]))) throw notFound();
  const cur = (await one('SELECT * FROM ota_sync WHERE hotel_id = $1', [id])) || { status: 'draft', property_id: null };
  const next = { status: b.status ?? cur.status, property_id: b.property_id === undefined ? cur.property_id : (b.property_id || null) };
  if (next.property_id && next.property_id !== cur.property_id) {
    const taken = await one(`SELECT h.name FROM ota_sync s JOIN hotels h ON h.id = s.hotel_id WHERE s.property_id = $1 AND s.hotel_id <> $2`, [next.property_id, id]);
    if (taken) throw conflict(`This property id is already linked to ${taken.name}.`);
  }
  if (next.property_id !== cur.property_id && next.status === 'live') next.status = 'draft'; // a new link starts in draft
  if (b.status === 'live') {
    if (!next.property_id) throw conflict('Enter the channel manager property id first.');
    const m = await one('SELECT count(*)::int AS n FROM ota_sync_rooms WHERE hotel_id = $1', [id]);
    if (!m.n) throw conflict('Map at least one room type on the hotel\'s Rates → OTA sync screen first.');
    next.status = 'live';
  }
  const row = await one(
    `INSERT INTO ota_sync (hotel_id, status, property_id) VALUES ($1,$2,$3)
     ON CONFLICT (hotel_id) DO UPDATE SET status = $2, property_id = $3, updated_at = now() RETURNING *`, [id, next.status, next.property_id]);
  if ((cur.property_id || null) !== (row.property_id || null)) {
    // A different property: forget what was sent and the room links (they belong to the old property).
    await many('DELETE FROM ota_sync_state WHERE hotel_id = $1 RETURNING date', [id]);
    if (cur.property_id) await many('DELETE FROM ota_sync_rooms WHERE hotel_id = $1 RETURNING room_type_id', [id]);
  }
  await audit({ ...req, hotelId: id }, 'platform.ota_sync_status', 'hotel', id, { ...b, by: req.admin.email });
  res.json(row);
});

// Permanently remove a hotel and ALL its data. Only for hotels already marked cancelled, and the
// hotel's link name (slug) must be typed to confirm. Download the export first if the data is needed.
r.delete('/platform/hotels/:id', async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ confirm: z.string() }), req.body || {});
  const h = await one('SELECT id, name, slug, subscription_status FROM hotels WHERE id = $1', [id]);
  if (!h) throw notFound();
  if (h.subscription_status !== 'cancelled') throw conflict('Set the hotel to "cancelled" before deleting it.');
  if (b.confirm.trim() !== h.slug) throw badRequest(`Type the hotel link name "${h.slug}" to confirm`);
  await tx(async (db) => {
    await db.query('DELETE FROM hotels WHERE id = $1', [id]);
    await audit({ ...req, hotelId: null }, 'platform.hotel_deleted', 'hotel', id, { name: h.name, slug: h.slug, by: req.admin.email }, db);
  });
  res.json({ ok: true });
});

// Support access: short-lived token as the hotel owner (audited)
r.post('/platform/hotels/:id/support-login', async (req, res) => {
  const id = idParam(req.params.id);
  const owner = await one(`SELECT id FROM users WHERE hotel_id = $1 AND role = 'owner' AND active ORDER BY id LIMIT 1`, [id]);
  if (!owner) throw notFound('No active owner');
  await audit({ ...req, hotelId: id }, 'platform.support_login', 'hotel', id, { by: req.admin.email, by_name: req.admin.name, as_user_id: owner.id });
  res.json({ token: signToken({ type: 'staff', sub: owner.id, hotel_id: id, support: req.admin.id }, '1h') });
});

// Each hotel's own WhatsApp number, SMS, email and Razorpay keys. Secrets come back masked (last 4 only).
r.get('/platform/hotels/:id/integrations', async (req, res) => {
  const id = idParam(req.params.id);
  if (!(await one('SELECT id FROM hotels WHERE id = $1', [id]))) throw notFound();
  res.json({ ...maskedIntegrations(await loadIntegrations(id), await loadPlatformWhatsApp()),
    razorpay_webhook_url: publicUrl(`/api/webhooks/razorpay/${id}`),
    whatsapp_webhook_url: publicUrl(`/api/webhooks/whatsapp/${id}`) });
});
const opt = z.string().trim().max(500).nullable().optional();
const wabaId = z.string().trim().regex(/^\d{6,20}$/, 'WhatsApp Business Account ID is digits only (WhatsApp Manager → Account tools)').nullable().optional().or(z.literal(''));
const phoneId = z.string().trim().regex(/^\d{6,20}$/, 'Phone number ID is digits only (from WhatsApp Manager → API setup)').nullable().optional().or(z.literal(''));
r.put('/platform/hotels/:id/integrations', async (req, res) => {
  const id = idParam(req.params.id);
  if (!(await one('SELECT id FROM hotels WHERE id = $1', [id]))) throw notFound();
  const b = parse(z.object({
    whatsapp_phone_number_id: phoneId,
    whatsapp_token: opt, whatsapp_verify_token: opt, whatsapp_app_secret: opt, whatsapp_language: z.string().trim().max(10).optional(),
    whatsapp_waba_id: wabaId, use_shared_whatsapp: z.boolean().optional(),
    sms_auth_key: opt, sms_templates: z.record(z.string(), z.string()).optional(),
    smtp_host: opt, smtp_port: z.number().int().min(1).max(65535).nullable().optional(), smtp_user: opt, smtp_pass: opt, email_from: opt,
    razorpay_key_id: z.string().trim().regex(/^rzp_(test|live)_\w+$/, 'Razorpay key id starts with rzp_live_ or rzp_test_').nullable().optional().or(z.literal('')),
    razorpay_key_secret: opt, razorpay_webhook_secret: opt,
  }), req.body);
  await saveIntegrations(id, b);
  // Never log the secrets themselves, only which fields changed.
  await audit({ ...req, hotelId: id }, 'platform.integrations_updated', 'hotel', id, { fields: Object.keys(b), by: req.admin.email });
  res.json(maskedIntegrations(await loadIntegrations(id), await loadPlatformWhatsApp()));
});
// Send a test booking_confirmation message to check the WhatsApp keys.
r.post('/platform/hotels/:id/integrations/test-whatsapp', async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ to: z.string() }), req.body);
  const to = normalizePhone(b.to);
  if (!to) throw badRequest('Enter a valid mobile number');
  const integ = await whatsappSender(id);
  if (!integ) throw badRequest('Add the WhatsApp phone number ID and access token first (or set up Wayinn\'s shared number)');
  try {
    const out = await sendWhatsAppHello(integ, to);
    res.json({ ok: true, message_id: out.ref, via: integ.via });
  } catch (e) {
    throw badRequest(e.message);
  }
});

// Message templates on the hotel's own WhatsApp Business Account: status, and create the missing ones.
// A hotel on the shared number uses the templates of Wayinn's account (Platform → WhatsApp).
async function hotelTemplateKeys(id) {
  const own = await loadIntegrations(id);
  if (!whatsappReady(own)) throw badRequest('This hotel has no WhatsApp number of its own. Templates for the shared number are under WhatsApp (shared number).');
  if (!own.whatsapp_waba_id) throw badRequest('Add the WhatsApp Business Account ID first');
  return own;
}
const templateRows = (status) => Object.keys(TEMPLATES).map((name) => ({ name, status: status[name]?.status || 'MISSING', error: (status[name]?.reason && status[name].reason !== 'NONE') ? status[name].reason : null }));
const providerCall = async (fn) => {
  try { return await fn(); } catch (e) { if (e instanceof ProviderError) throw badRequest(e.message); throw e; }
};
r.get('/platform/hotels/:id/whatsapp/templates', async (req, res) => {
  const keys = await hotelTemplateKeys(idParam(req.params.id));
  res.json(templateRows(await providerCall(() => whatsAppTemplateStatus(keys))));
});
r.post('/platform/hotels/:id/whatsapp/templates', async (req, res) => {
  const id = idParam(req.params.id);
  const rows = await providerCall(async () => createWhatsAppTemplates(await hotelTemplateKeys(id)));
  await audit({ ...req, hotelId: id }, 'platform.whatsapp_templates_created', 'hotel', id, { created: rows.filter((x) => x.created).map((x) => x.name), by: req.admin.email });
  res.json(rows);
});

// ---------------------------------------------------------------
// Wayinn's shared WhatsApp number: used by every hotel that has not connected its own.
// ---------------------------------------------------------------
r.get('/platform/whatsapp', async (_req, res) => {
  const p = await loadPlatformWhatsApp();
  const { n } = await one(`SELECT count(*)::int AS n FROM hotels h LEFT JOIN hotel_integrations i ON i.hotel_id = h.id
     WHERE COALESCE(i.use_shared_whatsapp, true) AND (i.whatsapp_phone_number_id IS NULL OR i.whatsapp_token IS NULL)`);
  res.json({ ...maskedPlatformWhatsApp(p), hotels_using: n, webhook_url: publicUrl('/api/webhooks/whatsapp/shared') });
});
r.put('/platform/whatsapp', async (req, res) => {
  const b = parse(z.object({
    whatsapp_phone_number_id: phoneId, whatsapp_waba_id: wabaId, whatsapp_token: opt, whatsapp_verify_token: opt, whatsapp_app_secret: opt,
    whatsapp_language: z.string().trim().max(10).optional(),
  }), req.body);
  await savePlatformWhatsApp(b);
  await audit({ ...req, hotelId: null }, 'platform.shared_whatsapp_updated', 'platform', null, { fields: Object.keys(b), by: req.admin.email });
  res.json(maskedPlatformWhatsApp(await loadPlatformWhatsApp()));
});
r.post('/platform/whatsapp/test', async (req, res) => {
  const to = normalizePhone(parse(z.object({ to: z.string() }), req.body).to);
  if (!to) throw badRequest('Enter a valid mobile number');
  const p = await loadPlatformWhatsApp();
  if (!whatsappReady(p)) throw badRequest('Add the phone number ID and access token first');
  const out = await providerCall(() => sendWhatsAppHello(p, to));
  res.json({ ok: true, message_id: out.ref });
});
r.get('/platform/whatsapp/templates', async (_req, res) => {
  const p = await loadPlatformWhatsApp();
  if (!p.whatsapp_waba_id || !whatsappReady(p)) throw badRequest('Add the phone number ID, access token and WhatsApp Business Account ID first');
  res.json(templateRows(await providerCall(() => whatsAppTemplateStatus(p))));
});
r.post('/platform/whatsapp/templates', async (req, res) => {
  const p = await loadPlatformWhatsApp();
  if (!p.whatsapp_waba_id || !whatsappReady(p)) throw badRequest('Add the phone number ID, access token and WhatsApp Business Account ID first');
  const rows = await providerCall(() => createWhatsAppTemplates(p));
  await audit({ ...req, hotelId: null }, 'platform.whatsapp_templates_created', 'platform', null, { created: rows.filter((x) => x.created).map((x) => x.name), by: req.admin.email });
  res.json(rows);
});

// Data export for offboarding (JSON dump of the hotel's records)
r.get('/platform/hotels/:id/export', async (req, res) => {
  const id = idParam(req.params.id);
  const tables = ['hotels', 'room_types', 'rooms', 'guests', 'bookings', 'stays', 'folios', 'folio_lines', 'payments', 'menu_categories', 'menu_items',
    'orders', 'order_items', 'hk_tasks', 'maintenance_requests', 'lost_found'];
  const data = {};
  for (const t of tables) data[t] = await many(`SELECT * FROM ${t} WHERE ${t === 'hotels' ? 'id' : 'hotel_id'} = $1`, [id]);
  await audit({ ...req, hotelId: id }, 'platform.data_exported', 'hotel', id, { by: req.admin.email });
  res.setHeader('Content-Disposition', `attachment; filename="hotel-${id}-export.json"`);
  res.json(data);
});

export default r;
