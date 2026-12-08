// OTA rate sync: the owner's screen (Rates → OTA sync). Owner only by default (rates.manage).
// The channel manager property id is set only by the super admin (Platform → OTA sync): a hotel must never be able
// to point Wayinn at another hotel's property. Room mapping is done here (usually by Wayne E Solutions through
// support login); the super admin switches the hotel live.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { one, many, tx } from '../db.js';
import { parse } from '../lib/validate.js';
import { requireStaff, requirePerm } from '../middleware/auth.js';
import { badRequest, conflict, HttpError } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { hotelToday } from '../lib/dates.js';
import { rateGuardAddon } from '../lib/rateguard/engine.js';
import { loadSync, loadMapping, blockedReason, syncHotel, pollBookings } from '../lib/otasync/sync.js';
import { KNOWN_CHANNELS, WATCH_ONLY, listChannels, saveChannels, recentPrices } from '../lib/otasync/channels.js';
import * as channex from '../lib/otasync/channex.js';
import { openTasks, markDone, refreshHotel, MANUAL_DAYS } from '../lib/otasync/manual.js';

const r = Router();
r.use('/ota-sync', requireStaff, requirePerm('rates.manage'));
const actions = rateLimit({ windowMs: 60 * 1000, limit: 10, keyGenerator: (req) => `ota:${req.hotelId}` });
const cmId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/, 'Use the id exactly as the channel manager shows it');

function needAddon(req) {
  if (!rateGuardAddon(req.hotel)) throw new HttpError(402, 'OTA sync is part of the Rate Guard add-on. Ask Wayne E Solutions to switch it on.');
}

r.get('/ota-sync', async (req, res) => {
  const s = await loadSync(req.hotelId);
  const today = hotelToday(req.hotel.timezone);
  const saved = await listChannels(req.hotelId);
  const sent = await one(`SELECT count(*)::int AS nights, max(sent_at) AS last FROM ota_sync_state WHERE hotel_id = $1`, [req.hotelId]);
  res.json({
    addon: rateGuardAddon(req.hotel),
    sync: s,
    blocked: blockedReason(req.hotel, s),
    api_key_set: !!channex.apiKey(),
    staging: channex.isStaging(),
    mapping: await loadMapping(req.hotelId),
    channels: saved.length ? saved : KNOWN_CHANNELS.filter((c) => ['makemytrip', 'goibibo', 'booking_com', 'agoda'].includes(c.channel)),
    todo: await openTasks(req.hotelId),
    manual_days: MANUAL_DAYS,
    channels_saved: saved.length > 0,
    known_channels: KNOWN_CHANNELS,
    watch_only: WATCH_ONLY,
    prices: await recentPrices(req.hotelId, today, 7),
    watch_alerts: await many(
      `SELECT channel, stay_date::text AS stay_date, rate_paise, floor_paise, alerted_at FROM ota_watch_alerts
        WHERE hotel_id = $1 AND stay_date >= $2 ORDER BY stay_date LIMIT 30`, [req.hotelId, today]),
    sent,
    logs: await many(`SELECT id, kind, status, items, error, created_at FROM ota_sync_log WHERE hotel_id = $1 ORDER BY id DESC LIMIT 30`, [req.hotelId]),
    imports: await many(
      `SELECT i.revision_id, i.ota, i.ota_code, i.action, i.status, i.note, i.attempts, i.created_at, i.updated_at, b.ref AS booking_ref, b.id AS booking_id
         FROM ota_booking_imports i LEFT JOIN bookings b ON b.id = i.booking_id
        WHERE i.hotel_id = $1 ORDER BY i.created_at DESC LIMIT 30`, [req.hotelId]),
    today,
  });
});

r.put('/ota-sync', async (req, res) => {
  const b = parse(z.object({
    enabled: z.boolean().optional(),
    push_availability: z.boolean().optional(),
    import_bookings: z.boolean().optional(),
  }), req.body);
  if (b.enabled) needAddon(req);
  const cur = await loadSync(req.hotelId);
  const next = { ...cur, ...b };
  if (next.push_availability && !next.import_bookings) {
    throw badRequest('Room counts can only be sent when OTA bookings come into Wayinn too, otherwise a room sold on an OTA would be opened again.');
  }
  const row = await one(
    `INSERT INTO ota_sync (hotel_id, enabled, push_availability, import_bookings, updated_at) VALUES ($1,$2,$3,$4, now())
     ON CONFLICT (hotel_id) DO UPDATE SET enabled = $2, push_availability = $3, import_bookings = $4, updated_at = now() RETURNING *`,
    [req.hotelId, next.enabled, next.push_availability, next.import_bookings]);
  await audit(req, 'ota_sync.updated', 'hotel', req.hotelId, b);
  res.json(row);
});

r.put('/ota-sync/rooms', async (req, res) => {
  const b = parse(z.array(z.object({ room_type_id: z.number().int(), cm_room_type_id: cmId.nullable(), cm_rate_plan_id: cmId.nullable() })).max(100), req.body);
  await tx(async (db) => {
    for (const m of b) {
      const rt = await db.one('SELECT id FROM room_types WHERE id = $1 AND hotel_id = $2', [m.room_type_id, req.hotelId]);
      if (!rt) throw badRequest(`Unknown room type ${m.room_type_id}`);
      if (!m.cm_room_type_id || !m.cm_rate_plan_id) {
        await db.query('DELETE FROM ota_sync_rooms WHERE room_type_id = $1', [m.room_type_id]);
      } else {
        await db.query(
          `INSERT INTO ota_sync_rooms (room_type_id, hotel_id, cm_room_type_id, cm_rate_plan_id, updated_at) VALUES ($1,$2,$3,$4, now())
           ON CONFLICT (room_type_id) DO UPDATE SET cm_room_type_id = $3, cm_rate_plan_id = $4, updated_at = now()`,
          [m.room_type_id, req.hotelId, m.cm_room_type_id, m.cm_rate_plan_id]);
      }
      await db.query('DELETE FROM ota_sync_state WHERE room_type_id = $1', [m.room_type_id]); // send this room again in full
    }
    const ids = b.filter((m) => m.cm_room_type_id).map((m) => m.cm_room_type_id);
    if (new Set(ids).size !== ids.length) throw badRequest('Two Wayinn room types cannot use the same channel manager room type');
  });
  await audit(req, 'ota_sync.rooms_mapped', 'hotel', req.hotelId, { rooms: b.length });
  res.json(await loadMapping(req.hotelId));
});

r.put('/ota-sync/channels', async (req, res) => {
  const b = parse(z.array(z.object({
    channel: z.string().trim().min(2).max(40).regex(/^[a-z0-9_]+$/), name: z.string().trim().min(2).max(60), mode: z.enum(['auto', 'manual', 'watch']),
    extranet_url: z.string().trim().max(300).url().refine((u) => u.startsWith('https://'), 'Use an https:// link').nullable().optional(),
  })).max(30), req.body);
  if (new Set(b.map((c) => c.channel)).size !== b.length) throw badRequest('Each site can be listed once');
  await tx((db) => saveChannels(db, req.hotelId, b));
  await audit(req, 'ota_sync.channels', 'hotel', req.hotelId, { channels: b.map((c) => `${c.channel}:${c.mode}`) });
  if (b.some((c) => c.mode === 'manual') && rateGuardAddon(req.hotel)) await refreshHotel(req.hotel); // start the manual sites' baseline now
  res.json(await listChannels(req.hotelId));
});

// Rate updates done by hand on a site's extranet.
r.post('/ota-sync/todo/done', async (req, res) => {
  const b = parse(z.object({ ids: z.array(z.number().int()).max(500).optional(), channel: z.string().max(40).optional() })
    .refine((x) => x.ids?.length || x.channel, 'Give the to-dos or the site'), req.body);
  const n = await markDone(req.hotelId, { ids: b.ids || null, channel: b.channel || null, userId: req.user?.id || null });
  await audit(req, 'ota_sync.todo_done', 'hotel', req.hotelId, { ids: b.ids, channel: b.channel, done: n });
  res.json({ done: n, todo: await openTasks(req.hotelId) });
});

// The property's room types and rate plans at the channel manager, to fill in the mapping.
r.get('/ota-sync/catalog', actions, async (req, res) => {
  needAddon(req);
  const s = await loadSync(req.hotelId);
  if (!s.property_id) throw badRequest('Wayne E Solutions has not linked the channel manager property yet');
  try {
    res.json(await channex.propertyCatalog(s.property_id));
  } catch (e) {
    throw new HttpError(502, e.message);
  }
});

// What would be sent right now, without sending it.
r.post('/ota-sync/preview', actions, async (req, res) => {
  res.json(await syncHotel(req.hotel, { dryRun: true }));
});

r.post('/ota-sync/sync', actions, async (req, res) => {
  needAddon(req);
  const b = parse(z.object({ force: z.boolean().default(false) }), req.body || {});
  const s = await loadSync(req.hotelId);
  const why = blockedReason(req.hotel, s);
  if (why) throw conflict(why);
  const out = await syncHotel(req.hotel, { force: b.force });
  await audit(req, 'ota_sync.pushed', 'hotel', req.hotelId, { force: b.force, rates: out.rates?.sent, availability: out.availability?.sent });
  res.json(out);
});

r.post('/ota-sync/bookings/poll', actions, async (req, res) => {
  needAddon(req);
  const s = await loadSync(req.hotelId);
  const why = blockedReason(req.hotel, s);
  if (why) throw conflict(why);
  res.json(await pollBookings(req.hotel));
});

export default r;
