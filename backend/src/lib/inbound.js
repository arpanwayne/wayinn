// Messages that arrive on the hotel's own WhatsApp number (Meta Cloud API webhook):
//  - a guest sends a photo / PDF of an ID  → saved as a guest document, matched to the guest by phone number
//  - housekeeping / maintenance reply "DONE 101" / "FIXED 12" → the task is closed
//  - the owner replies "YES K7P2" / "NO K7P2" / "YES ALL" to a Rate Guard alert → the rate is approved / skipped
//  - the owner sends STATUS / ROOMS / HK / MAINT / KITCHEN / TODAY / CASH → an instant report (lib/owner.js)
// Anything else is ignored. `deps` lets tests swap the network calls.
import { one, tx } from '../db.js';
import { downloadWhatsAppMedia, sendWhatsAppText, ProviderError } from './providers.js';
import { normalizePhone } from './messages.js';
import { parseReply } from './rateguard/rules.js';
import { loadConfig, decide, decideAll, isApprover } from './rateguard/engine.js';
import { ownerConfig, isOwnerPhone, parseOwnerCommand, ownerCommandText } from './owner.js';
import { checkIdDocument, sniffMime } from './idcheck.js';

export const DOC_MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

const DOC_WORDS = [
  ['aadhaar', /aadh?aa?r|adhar|uidai/i], ['passport', /passport/i], ['driving_licence', /driving|licen[cs]e|\bdl\b/i],
  ['voter_id', /voter/i], ['pan', /\bpan\b/i], ['visa', /visa/i],
];
export const guessDocType = (caption) => DOC_WORDS.find(([, re]) => re.test(caption || ''))?.[0] || 'id_proof';

/** Find the guest a phone number belongs to, preferring someone staying now or arriving soon. */
export async function guestByPhone(hotelId, rawPhone, db = { one }) {
  const d = String(normalizePhone(rawPhone) || rawPhone || '').replace(/\D/g, '');
  if (d.length < 8) return null;
  const last = d.slice(-10);
  return db.one(
    `SELECT g.id, g.full_name,
            (SELECT s.booking_id FROM stays s WHERE s.guest_id = g.id AND s.status IN ('checked_in','reserved')
              ORDER BY (s.status = 'checked_in') DESC, s.check_in_date LIMIT 1) AS booking_id
       FROM guests g
      WHERE g.hotel_id = $1 AND length(regexp_replace(COALESCE(g.phone,''), '\\D', '', 'g')) >= 8
        AND regexp_replace(g.phone, '\\D', '', 'g') LIKE '%' || $2
      ORDER BY EXISTS (SELECT 1 FROM stays s WHERE s.guest_id = g.id AND s.status = 'checked_in') DESC,
               EXISTS (SELECT 1 FROM stays s WHERE s.guest_id = g.id AND s.status = 'reserved') DESC, g.created_at DESC LIMIT 1`,
    [hotelId, last]);
}

const staffTeam = (hotel, phone) => {
  const s = hotel.settings || {};
  const d = String(phone).slice(-10);
  const c = (s.staff_contacts || []).find((x) => String(normalizePhone(x.phone) || '').slice(-10) === d);
  if (c) return { team: c.team, name: c.name };
  if ((s.staff_alert_phones || []).some((p) => String(normalizePhone(p) || '').slice(-10) === d)) return { team: 'any', name: 'Staff' };
  return null;
};

async function reply(integ, to, text, deps) {
  try { await (deps.sendText || sendWhatsAppText)(integ, to, text); } catch (e) { console.error('WhatsApp reply failed:', e.message); }
}

/** The guest the desk last asked for documents on this phone number (Ask on WhatsApp), within 7 days. */
export async function requestedGuest(hotelId, rawPhone, db = { one }) {
  const d = String(normalizePhone(rawPhone) || rawPhone || '').replace(/\D/g, '');
  if (d.length < 8) return null;
  return db.one(
    `SELECT g.id, g.full_name, COALESCE(dr.booking_id,
            (SELECT s.booking_id FROM stays s WHERE s.guest_id = g.id AND s.status IN ('checked_in','reserved')
              ORDER BY (s.status = 'checked_in') DESC, s.check_in_date LIMIT 1)) AS booking_id
       FROM document_requests dr JOIN guests g ON g.id = dr.guest_id
      WHERE dr.hotel_id = $1 AND right(dr.phone, 10) = right($2, 10) AND dr.created_at > now() - interval '7 days'
      ORDER BY dr.id DESC LIMIT 1`, [hotelId, d]);
}

const RESEND = 'We could not read an ID in that picture. Please send a clear photo of the front of your ID (Aadhaar, passport, driving licence or voter ID), or the PDF.';

/** After a WhatsApp document is saved: check that it is an ID, then thank the guest or ask for a clearer one. */
async function afterSave(hotel, integ, docId, file, msg, guest, deps) {
  let check = { status: 'unchecked' };
  if (file.mime !== 'application/pdf') {
    check = await (deps.idCheck || checkIdDocument)(file.data);
    await one(`UPDATE guest_documents SET id_check = $2, id_check_note = $3,
                      doc_type = CASE WHEN doc_type = 'id_proof' AND $4::text IS NOT NULL THEN $4 ELSE doc_type END
                WHERE id = $1 RETURNING id`,
      [docId, check.status === 'bad_file' ? 'not_id' : check.status, check.reason || null, check.status === 'ok' ? check.doc_type || null : null]);
  }
  if (check.status === 'not_id' || check.status === 'bad_file') {
    await reply(integ, msg.from, RESEND, deps);
    return;
  }
  // One thank-you per burst, not one per page of a multi-page document.
  const recent = await one(`SELECT count(*)::int AS n FROM guest_documents WHERE hotel_id = $1 AND from_phone = $2 AND received_at > now() - interval '10 minutes'
                              AND COALESCE(id_check, 'unchecked') <> 'not_id'`, [hotel.id, msg.from]);
  if (recent.n <= 1) {
    await reply(integ, msg.from, `Thank you${guest ? `, ${guest.full_name.split(' ')[0]}` : ''}. We have received your document at ${hotel.name}.`, deps);
  }
}

async function saveDocument(hotel, integ, msg, profileName, deps) {
  const media = msg[msg.type];
  const caption = media?.caption || '';
  const dup = await one('SELECT id FROM guest_documents WHERE hotel_id = $1 AND wa_message_id = $2', [hotel.id, msg.id]);
  if (dup) return 'duplicate';
  let file;
  try { file = await (deps.download || downloadWhatsAppMedia)(integ, media.id); } catch (e) {
    console.error(`WhatsApp document from ${msg.from} for hotel ${hotel.id} could not be downloaded:`, e.message);
    await reply(integ, msg.from, 'Sorry, we could not receive that file. Please try sending it again.', deps);
    if (e instanceof ProviderError && e.retry) throw e; // let Meta redeliver the webhook
    return 'failed';
  }
  // Trust the bytes, not the label: Meta sometimes says application/octet-stream for a photo sent as a document.
  const mime = sniffMime(file.data);
  const ext = DOC_MIME[mime];
  if (!ext) {
    console.warn(`WhatsApp document from ${msg.from} for hotel ${hotel.id} refused: type ${file.mime || media.mime_type || '?'}`);
    await reply(integ, msg.from, 'Please send your ID as a photo (JPG / PNG) or a PDF.', deps);
    return 'unsupported';
  }
  // The guest the desk asked for documents comes first; otherwise match by phone number.
  const guest = (await requestedGuest(hotel.id, msg.from)) || (await guestByPhone(hotel.id, msg.from));
  const base = (media.filename || '').replace(/\.[^.]*$/, '') || `${guessDocType(caption)}-${msg.from}-${Date.now()}`;
  const row = await one(
    `INSERT INTO guest_documents (hotel_id, guest_id, booking_id, doc_type, source, status, file_name, mime_type, size_bytes, data, from_phone, from_name, note, wa_message_id, id_check)
     VALUES ($1,$2,$3,$4,'whatsapp',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING RETURNING id`,
    [hotel.id, guest?.id ?? null, guest?.booking_id ?? null, guessDocType(caption), guest ? 'attached' : 'inbox', `${base}.${ext}`.slice(-200),
      mime, file.data.length, file.data, msg.from, profileName || null, caption.slice(0, 300) || null, msg.id, mime === 'application/pdf' ? 'unchecked' : 'pending']);
  if (!row) return 'duplicate';
  console.info(`WhatsApp document ${row.id} saved for hotel ${hotel.id} from ${msg.from} → ${guest ? `guest ${guest.id}` : 'inbox'}`);
  // The ID check (OCR) takes a few seconds: run it after Meta gets its answer, so the webhook never times out.
  const job = afterSave(hotel, { ...integ }, row.id, { data: file.data, mime }, msg, guest, deps)
    .catch((e) => console.error(`ID check of WhatsApp document ${row.id} failed:`, e.message));
  if (deps.background) deps.background.push(job);
  return guest ? 'attached' : 'inbox';
}

async function staffCommand(hotel, integ, msg, deps) {
  const m = /^\s*(done|fixed)\s+#?([\w-]{1,20})\b/i.exec(msg.text?.body || '');
  if (!m) return 'ignored';
  const who = staffTeam(hotel, msg.from);
  if (!who) return 'ignored'; // numbers we do not know cannot close tasks
  const cmd = m[1].toLowerCase();
  const arg = m[2];
  const out = await tx(async (db) => {
    if (cmd === 'done') {
      if (!['housekeeping', 'any'].includes(who.team)) return `${who.name}, DONE is for housekeeping. Maintenance should reply FIXED <number>.`;
      const t = await db.one(
        `SELECT t.*, r.number FROM hk_tasks t JOIN rooms r ON r.id = t.room_id
          WHERE t.hotel_id = $1 AND lower(r.number) = lower($2) AND t.status IN ('pending','in_progress')
          ORDER BY (right(COALESCE(t.assignee_phone, ''), 10) = right($3, 10)) DESC, t.created_at LIMIT 1 FOR UPDATE OF t`, [hotel.id, arg, String(msg.from)]);
      if (!t) return `No open housekeeping task for room ${arg}.`;
      await db.query(`UPDATE hk_tasks SET status = 'done', completed_at = now(), started_at = COALESCE(started_at, now()), notes = COALESCE(notes || E'\\n', '') || $2 WHERE id = $1`,
        [t.id, `Marked done on WhatsApp by ${who.name}`]);
      if (['cleaning', 'deep_clean'].includes(t.task_type)) {
        const needsInspection = hotel.settings?.require_inspection === true;
        await db.query(`UPDATE rooms SET hk_status = $1 WHERE id = $2 AND hk_status <> 'out_of_order'`, [needsInspection ? 'cleaning' : 'ready', t.room_id]);
        if (needsInspection) {
          await db.query(`INSERT INTO hk_tasks (hotel_id, room_id, task_type, priority, trigger, notes) VALUES ($1,$2,'inspection',$3,'system','Inspect after cleaning')`, [hotel.id, t.room_id, t.priority]);
        }
      }
      if (t.task_type === 'inspection') await db.query(`UPDATE rooms SET hk_status = 'inspected' WHERE id = $1 AND hk_status <> 'out_of_order'`, [t.room_id]);
      if (t.service_request_id) await db.query(`UPDATE service_requests SET status = 'done', resolved_at = now() WHERE id = $1`, [t.service_request_id]);
      await db.query(`INSERT INTO audit_logs (hotel_id, actor_type, action, entity_type, entity_id, data) VALUES ($1,'system','hk.task_complete','hk_task',$2,$3)`,
        [hotel.id, t.id, JSON.stringify({ room_id: t.room_id, via: 'whatsapp', by: who.name, phone: msg.from })]);
      return `Thanks ${who.name}, room ${t.number} is marked done.`;
    }
    if (!['maintenance', 'any'].includes(who.team)) return `${who.name}, FIXED is for maintenance. Housekeeping should reply DONE <room>.`;
    if (!/^\d+$/.test(arg)) return 'Reply like this: FIXED 12 (the number from the alert).';
    const cur = await db.one(`SELECT * FROM maintenance_requests WHERE id = $1 AND hotel_id = $2 AND status IN ('open','in_progress') FOR UPDATE`, [Number(arg), hotel.id]);
    if (!cur) return `No open maintenance request ${arg}.`;
    await db.query(`UPDATE maintenance_requests SET status = 'resolved', resolved_at = now(), resolution_notes = $2 WHERE id = $1`, [cur.id, `Marked fixed on WhatsApp by ${who.name}`]);
    if (cur.room_id) await db.query(`UPDATE rooms SET hk_status = 'dirty', out_of_order_reason = NULL WHERE id = $1 AND hk_status = 'out_of_order'`, [cur.room_id]);
    if (cur.service_request_id) await db.query(`UPDATE service_requests SET status = 'done', resolved_at = now() WHERE id = $1`, [cur.service_request_id]);
    await db.query(`INSERT INTO audit_logs (hotel_id, actor_type, action, entity_type, entity_id, data) VALUES ($1,'system','maintenance.updated','maintenance',$2,$3)`,
      [hotel.id, cur.id, JSON.stringify({ status: 'resolved', via: 'whatsapp', by: who.name, phone: msg.from })]);
    return `Thanks ${who.name}, request ${cur.id} (${cur.title}) is marked fixed.`;
  });
  await reply(integ, msg.from, out, deps);
  return 'staff_command';
}

const rs = (p) => `Rs. ${Math.round(Number(p) / 100).toLocaleString('en-IN')}`;
const day = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'UTC' });

/** Rate Guard: YES / NO <code> or YES / NO ALL from one of the owner's alert numbers. */
async function rateGuardReply(hotel, integ, msg, deps) {
  const cmd = parseReply(msg.text?.body);
  if (!cmd) return 'ignored';
  const cfg = await loadConfig(hotel.id);
  if (!isApprover(cfg, msg.from)) return 'ignored'; // only the numbers set in Rate Guard may change rates
  const actor = { via: 'whatsapp', phone: msg.from };
  let text;
  if (cmd.target === 'ALL') {
    const n = await decideAll(hotel, cmd.approve, actor);
    text = n ? `${cmd.approve ? 'Approved' : 'Skipped'} ${n} rate suggestion${n === 1 ? '' : 's'}.${cmd.approve ? ' The new rates are live on your booking page.' : ''}`
      : 'There are no open rate suggestions.';
  } else {
    const out = await decide(hotel, { code: cmd.target }, cmd.approve, actor);
    const s = out.suggestion;
    if (out.error === 'not_found') text = `No open rate suggestion ${cmd.target}. It may already be decided or replaced by a newer one.`;
    else if (out.error === 'expired') text = `Suggestion ${cmd.target} is for a date that has passed.`;
    else if (cmd.approve) text = `Done. ${s.room_type} on ${day(s.stay_date)} is now ${rs(s.suggested_rate_paise)} + GST.`;
    else text = `OK, ${s.room_type} on ${day(s.stay_date)} stays at ${rs(s.current_rate_paise)}.`;
  }
  await reply(integ, msg.from, text, deps);
  return 'rate_guard_reply';
}

/** Owner commands, only from the owner numbers in Setup (other people get no hotel data). */
async function ownerCommand(hotel, integ, msg, deps) {
  const cmd = parseOwnerCommand(msg.text?.body);
  if (!cmd) return 'ignored';
  const cfg = ownerConfig(hotel);
  if (!cfg.commands || !isOwnerPhone(cfg, msg.from)) return 'ignored';
  let text;
  try { text = await ownerCommandText(hotel, cmd); } catch (e) {
    console.error(`owner command ${cmd} failed:`, e.message);
    text = 'Sorry, that report could not be made right now. Please try again in a minute.';
  }
  await reply(integ, msg.from, text, deps);
  return 'owner_command';
}

/** Process one webhook delivery. Returns a count per outcome (used by tests and logs). */
export async function processWhatsAppWebhook(hotel, integ, body, deps = {}) {
  const result = {};
  const bump = (k) => { result[k] = (result[k] || 0) + 1; };
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      if (v.metadata?.phone_number_id && String(v.metadata.phone_number_id) !== String(integ.whatsapp_phone_number_id)) continue; // not this hotel's number
      const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
      for (const msg of v.messages || []) {
        if (['image', 'document'].includes(msg.type)) bump(await saveDocument(hotel, integ, msg, names[msg.from], deps));
        else if (msg.type === 'text') {
          let out = await ownerCommand(hotel, integ, msg, deps);
          if (out === 'ignored') out = await rateGuardReply(hotel, integ, msg, deps);
          if (out === 'ignored') out = await staffCommand(hotel, integ, msg, deps);
          bump(out);
        }
        else bump('ignored');
      }
    }
  }
  return result;
}


// ---------------------------------------------------------------
// Wayinn's shared number. One webhook for every hotel that uses it: each message is handed to the hotel
// that last sent a message to that person on the shared number (a housekeeper, a guest asked for ID, an
// owner with a Rate Guard alert). People the shared number never messaged are ignored.
// ---------------------------------------------------------------
export async function hotelForSharedSender(from, db = { one }, { media = false } = {}) {
  const d = String(from || '').replace(/\D/g, '');
  if (d.length < 8) return null;
  // A photo / PDF is the answer to "Ask on WhatsApp": it belongs to the hotel that asked, even if another hotel
  // (an owner alert, a housekeeping message) wrote to this number later on the shared number.
  if (media) {
    const asked = await db.one(
      `SELECT h.* FROM document_requests dr JOIN hotels h ON h.id = dr.hotel_id
        WHERE right(dr.phone, 10) = right($1, 10) AND dr.created_at > now() - interval '7 days'
          AND h.subscription_status NOT IN ('suspended','cancelled')
        ORDER BY dr.id DESC LIMIT 1`, [d]);
    if (asked) return asked;
  }
  const last = await db.one(
    `SELECT h.* FROM notifications_outbox o JOIN hotels h ON h.id = o.hotel_id
      WHERE o.via = 'shared' AND right(o.recipient, 10) = right($1, 10)
        AND h.subscription_status NOT IN ('suspended','cancelled')
      ORDER BY o.id DESC LIMIT 1`, [d]);
  if (last) return last;
  // Nobody messaged this number yet (e.g. the owner sends STATUS before the first alert): match a hotel on the
  // shared number that lists it as an owner or staff number in Setup, so the first command still gets an answer.
  return db.one(
    `SELECT h.* FROM hotels h LEFT JOIN hotel_integrations i ON i.hotel_id = h.id
      WHERE h.subscription_status NOT IN ('suspended','cancelled')
        AND NOT (COALESCE(i.whatsapp_phone_number_id, '') <> '' AND COALESCE(i.whatsapp_token, '') <> '')
        AND COALESCE(i.use_shared_whatsapp, true)
        AND EXISTS (
          SELECT 1 FROM (
            SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(h.settings->'owner_alerts'->'phones') = 'array' THEN h.settings->'owner_alerts'->'phones' ELSE '[]'::jsonb END) AS p
            UNION ALL SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(h.settings->'staff_alert_phones') = 'array' THEN h.settings->'staff_alert_phones' ELSE '[]'::jsonb END)
            UNION ALL SELECT c->>'phone' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(h.settings->'staff_contacts') = 'array' THEN h.settings->'staff_contacts' ELSE '[]'::jsonb END) c
          ) x WHERE length(regexp_replace(COALESCE(x.p, ''), '\\D', '', 'g')) >= 10
                AND right(regexp_replace(x.p, '\\D', '', 'g'), 10) = right($1, 10))
      ORDER BY (jsonb_typeof(h.settings->'owner_alerts'->'phones') = 'array'
                AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(h.settings->'owner_alerts'->'phones') op
                             WHERE right(regexp_replace(op, '\\D', '', 'g'), 10) = right($1, 10))) DESC NULLS LAST,
               h.id DESC LIMIT 1`, [d]);
}

export async function processSharedWebhook(shared, body, deps = {}) {
  const result = {};
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      if (v.metadata?.phone_number_id && String(v.metadata.phone_number_id) !== String(shared.whatsapp_phone_number_id)) continue;
      for (const msg of v.messages || []) {
        const hotel = await hotelForSharedSender(msg.from, undefined, { media: ['image', 'document'].includes(msg.type) });
        if (!hotel) { result.unknown_sender = (result.unknown_sender || 0) + 1; continue; }
        const one1 = { entry: [{ changes: [{ value: { ...v, messages: [msg] } }] }] };
        for (const [k, n] of Object.entries(await processWhatsAppWebhook(hotel, shared, one1, deps))) result[k] = (result[k] || 0) + n;
      }
    }
  }
  return result;
}
