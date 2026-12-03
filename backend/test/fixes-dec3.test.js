// Fixes of 3 Dec 2026:
//  1. A document the guest sends back after "Ask on WhatsApp" reaches the hotel and the guest that asked
//     (shared number used by several hotels, several guests on one phone, file labelled octet-stream).
//  2. A photo that is not an ID (a social media post, a selfie, a dummy picture) is refused at the desk and
//     flagged on WhatsApp; a real ID passes and its type is recognised. (Real OCR runs on test/fixtures.)
//  3. (frontend only: print one room's QR card)
//  4. Hotel logo in Setup → Hotel & tax, printed on the invoice.
// Meta's servers are never called: graph.facebook.com is answered by a fake fetch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { processOutbox } from '../src/lib/outbox.js';
import { stopIdCheck, scoreIdText, sniffMime } from '../src/lib/idcheck.js';

const fx = (f) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', f));
const AADHAAR = fx('aadhaar.jpg');
const POST = fx('post.jpg');
const SELFIE = fx('selfie.jpg');
const LOGO = fx('logo.png');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

let server, base, app, owner, frontdesk, kitchen;
const realFetch = globalThis.fetch;
const SECRET = 'shared-secret-dec3';
const PNID = '888000222';
const sentText = [];
const media = {}; // media id → { mime (what Meta says), data }
const bg = [];
let settingsBefore, hotelB;
let n = 0;

async function call(method, p, body, token, headers = {}) {
  const res = await realFetch(base + p, {
    method, headers: { ...(body && !Buffer.isBuffer(body) && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined || body === null ? undefined : (Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let data; try { data = JSON.parse(buf.toString()); } catch { data = buf; }
  return { status: res.status, data, headers: res.headers };
}
async function sharedWebhook(messages) {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: PNID }, messages } }] }] });
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  const res = await call('POST', '/api/webhooks/whatsapp/shared', body, null, { 'content-type': 'application/json', 'x-hub-signature-256': sig });
  await Promise.all(bg.splice(0));
  return res;
}
const photo = (from, data, { type = 'image', mime = 'image/jpeg', caption = '' } = {}) => {
  const id = `m${++n}`;
  media[id] = { mime, data };
  return { from, id: `wamid.d3${n}${Date.now()}`, type, [type]: { id, mime_type: mime, caption } };
};
const repliesTo = (phone) => sentText.filter((m) => m.to === phone && m.type === 'text').map((m) => m.text.body);

before(async () => {
  app = createApp();
  app.locals.whatsappDeps = { background: bg }; // real ID check (OCR) on WhatsApp photos
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => (await call('POST', '/api/auth/login', { email, password: 'Wayinn@123' })).data.token;
  owner = await login('owner@demo-hotel.in');
  frontdesk = await login('frontdesk@demo-hotel.in');
  kitchen = await login('kitchen@demo-hotel.in');
  settingsBefore = (await pool.query('SELECT settings FROM hotels WHERE id = 1')).rows[0].settings;
  await pool.query(`DELETE FROM hotel_integrations WHERE hotel_id = 1`);
  await pool.query(`UPDATE platform_integrations SET whatsapp_phone_number_id = $1, whatsapp_token = 'shared-tok', whatsapp_verify_token = 'v', whatsapp_app_secret = $2`, [PNID, SECRET]);
  await pool.query(`UPDATE hotels SET settings = settings || '{"notifications":{"whatsapp":true}}'::jsonb WHERE id = 1`);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id = 1`);
  await pool.query(`DELETE FROM guest_documents WHERE hotel_id = 1`);
  await pool.query(`DELETE FROM document_requests`);
  await pool.query(`DELETE FROM hotel_logos WHERE hotel_id = 1`);
  // A second hotel on the same shared Wayinn number
  hotelB = (await pool.query(`INSERT INTO hotels (name, slug, subscription_status, settings) VALUES ('Other Inn', $1, 'active', '{"notifications":{"whatsapp":true}}') RETURNING id`,
    [`other-inn-${Date.now()}`])).rows[0].id;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://graph.facebook.com/') && u.endsWith('/messages')) {
      sentText.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out${sentText.length}` }] }), { status: 200 });
    }
    if (u.startsWith('https://graph.facebook.com/')) {
      const id = decodeURIComponent(u.split('/').pop());
      return new Response(JSON.stringify({ url: `https://lookaside.fbsbx.com/${id}`, mime_type: media[id].mime, file_size: media[id].data.length }), { status: 200 });
    }
    if (u.startsWith('https://lookaside.fbsbx.com/')) {
      const m = media[u.split('/').pop()];
      return new Response(m.data, { status: 200, headers: { 'content-type': m.mime } });
    }
    return realFetch(url, opts);
  };
});

after(async () => {
  globalThis.fetch = realFetch;
  await stopIdCheck();
  await pool.query(`DELETE FROM guest_documents WHERE hotel_id = 1`);
  await pool.query(`DELETE FROM document_requests`);
  await pool.query(`DELETE FROM hotel_logos WHERE hotel_id = 1`);
  await pool.query(`DELETE FROM notifications_outbox WHERE hotel_id IN (1, $1)`, [hotelB]);
  await pool.query(`DELETE FROM hotels WHERE id = $1`, [hotelB]);
  await pool.query(`UPDATE platform_integrations SET whatsapp_phone_number_id = NULL, whatsapp_token = NULL, whatsapp_verify_token = NULL, whatsapp_app_secret = NULL`);
  await pool.query(`UPDATE hotels SET settings = $1 WHERE id = 1`, [settingsBefore]);
  server.close();
  await pool.end();
});

// ---------------------------------------------------------------- 1. WhatsApp documents reach the dashboard
test('Ask on WhatsApp → the photo is saved on the guest that was asked, even after another hotel messaged that number', async () => {
  const phone = '919812300001';
  const a = (await call('POST', '/api/guests', { full_name: 'Karan Mehta', phone: '98123 00001' }, frontdesk)).data;
  // A second guest of the same hotel on the same phone (e.g. a family member), created later
  const b = (await call('POST', '/api/guests', { full_name: 'Simran Mehta', phone: '+91 98123 00001' }, frontdesk)).data;

  const ask = await call('POST', `/api/guests/${a.id}/request-documents`, {}, frontdesk);
  assert.equal(ask.status, 200);
  await processOutbox();
  const sent = (await pool.query(`SELECT via, status FROM notifications_outbox WHERE hotel_id = 1 AND template = 'checkin_documents_request' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.deepEqual(sent, { via: 'shared', status: 'sent' });
  // Later, the other hotel sends a WhatsApp to the same number on the shared number (e.g. an owner alert).
  // Before the fix this made the guest's photo go to the other hotel.
  await pool.query(`INSERT INTO notifications_outbox (hotel_id, channel, recipient, template, payload, status, via, sent_at)
                    VALUES ($1,'whatsapp',$2,'booking_confirmation','{}','sent','shared', now())`, [hotelB, phone]);

  const res = await sharedWebhook([photo(phone, AADHAAR, { caption: '' })]);
  assert.equal(res.status, 200);
  assert.equal(res.data.result.attached, 1);
  const docs = (await call('GET', `/api/guests/${a.id}/documents`, null, frontdesk)).data;
  assert.equal(docs.length, 1, 'saved on the guest that was asked');
  assert.equal(docs[0].id_check, 'ok');
  assert.equal(docs[0].doc_type, 'aadhaar', 'type recognised from the picture');
  assert.equal((await call('GET', `/api/guests/${b.id}/documents`, null, frontdesk)).data.length, 0);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM guest_documents WHERE hotel_id = $1`, [hotelB])).rows[0].n, 0);
  assert.ok(repliesTo(phone).some((t) => /received your document/.test(t) && /Karan/.test(t)), 'guest is thanked by name');

  // Front desk sees it among the recent WhatsApp arrivals
  const recent = (await call('GET', '/api/guest-documents?source=whatsapp&recent_hours=48', null, frontdesk)).data;
  assert.ok(recent.some((d) => d.id === docs[0].id && d.guest_name === 'Karan Mehta'));
});

test('a PDF that Meta labels application/octet-stream is still saved', async () => {
  const phone = '919812300001';
  const res = await sharedWebhook([photo(phone, PDF, { type: 'document', mime: 'application/octet-stream' })]);
  assert.equal(res.data.result.attached, 1);
  const d = (await pool.query(`SELECT mime_type, file_name, id_check FROM guest_documents WHERE hotel_id = 1 ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.equal(d.mime_type, 'application/pdf');
  assert.match(d.file_name, /\.pdf$/);
  assert.equal(d.id_check, 'unchecked');
});

// ---------------------------------------------------------------- 2. Not an ID
test('a WhatsApp photo that is not an ID is flagged and the guest is asked for a clear photo', async () => {
  const phone = '919812300001';
  sentText.length = 0;
  const res = await sharedWebhook([photo(phone, POST)]);
  assert.equal(res.status, 200);
  const d = (await pool.query(`SELECT id_check FROM guest_documents WHERE hotel_id = 1 ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.equal(d.id_check, 'not_id');
  const replies = repliesTo(phone);
  assert.ok(replies.some((t) => /could not read an ID/.test(t)), 'asked to send a clear photo');
  assert.ok(!replies.some((t) => /received your document/.test(t)), 'no thank-you for a non-ID');
});

test('desk upload: a real ID passes, a social media post / selfie is refused, Save anyway needs a reason', async () => {
  const g = (await call('POST', '/api/guests', { full_name: 'Upload Check', phone: '90909 11111' }, frontdesk)).data;
  const up = (buf, q = '', type = 'image/jpeg') => call('POST', `/api/guest-documents?guest_id=${g.id}&filename=x.jpg${q}`, buf, frontdesk, { 'content-type': type });

  const ok = await up(AADHAAR);
  assert.equal(ok.status, 201);
  assert.equal(ok.data.id_check, 'ok');
  assert.equal(ok.data.doc_type, 'aadhaar');

  for (const pic of [POST, SELFIE]) {
    const bad = await up(pic);
    assert.equal(bad.status, 422);
    assert.equal(bad.data.details.code, 'not_id');
    assert.match(bad.data.error, /does not look like an ID/);
  }
  assert.equal((await up(POST, '&override=true')).status, 400, 'override needs a reason');
  const forced = await up(POST, `&override=true&reason=${encodeURIComponent('Old paper ID, checked by eye')}`);
  assert.equal(forced.status, 201);
  assert.equal(forced.data.id_check, 'override');
  const log = (await pool.query(`SELECT data FROM audit_logs WHERE action = 'guest_document.uploaded_unverified' AND entity_id = $1`, [forced.data.id])).rows[0];
  assert.equal(log.data.reason, 'Old paper ID, checked by eye');

  // A text file renamed to .jpg is not a picture
  const fake = await up(Buffer.from('hello, this is not a picture at all'), '');
  assert.equal(fake.status, 400);
  assert.equal(fake.data.details.code, 'bad_file');
  // A real PDF is accepted (e-Aadhaar PDFs are password protected and cannot be read)
  const pdf = await up(PDF, '', 'application/pdf');
  assert.equal(pdf.status, 201);
  assert.equal(pdf.data.mime_type, 'application/pdf');
  assert.equal(pdf.data.id_check, 'unchecked');
  const list = (await call('GET', `/api/guests/${g.id}/documents`, null, frontdesk)).data;
  assert.equal(list.length, 3, 'refused uploads are not saved');
});

test('ID text scoring and file sniffing', () => {
  assert.equal(scoreIdText('GOVERNMENT OF INDIA\nRahul\nDOB: 01/01/1990\nMale\n4821 7390 1265').ok, true);
  assert.equal(scoreIdText('INCOME TAX DEPARTMENT ABCPS1234K Name').doc_type, 'pan');
  assert.equal(scoreIdText('HAPPY DIWALI 50% OFF this weekend').ok, false);
  assert.equal(scoreIdText('').ok, false);
  assert.equal(sniffMime(AADHAAR), 'image/jpeg');
  assert.equal(sniffMime(LOGO), 'image/png');
  assert.equal(sniffMime(PDF), 'application/pdf');
  assert.equal(sniffMime(Buffer.from('GIF89a......')), null);
});

// ---------------------------------------------------------------- 4. Hotel logo on invoices
test('hotel logo: owner uploads it, it shows in Setup and on the invoice; kitchen cannot change it', async () => {
  assert.equal((await call('GET', '/api/hotel', null, owner)).data.has_logo, false);
  assert.equal((await call('GET', '/api/hotel/logo', null, owner)).status, 404);
  assert.equal((await call('PUT', '/api/hotel/logo', LOGO, kitchen, { 'content-type': 'image/png' })).status, 403);
  assert.equal((await call('PUT', '/api/hotel/logo', Buffer.from('not an image'), owner, { 'content-type': 'image/png' })).status, 400);

  const put = await call('PUT', '/api/hotel/logo', LOGO, owner, { 'content-type': 'image/png' });
  assert.equal(put.status, 200);
  assert.equal((await call('GET', '/api/hotel', null, owner)).data.has_logo, true);
  const img = await call('GET', '/api/hotel/logo', null, frontdesk);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(sniffMime(img.data), 'image/png');

  const folio = (await pool.query(`INSERT INTO folios (hotel_id, kind, bill_to_name) VALUES (1, 'restaurant', 'Logo Test') RETURNING id`)).rows[0];
  const inv = await call('GET', `/api/folios/${folio.id}/invoice`, null, owner);
  assert.equal(inv.status, 200);
  assert.match(inv.data.hotel.logo, /^data:image\/png;base64,/);

  assert.equal((await call('DELETE', '/api/hotel/logo', null, owner)).status, 200);
  assert.equal((await call('GET', `/api/folios/${folio.id}/invoice`, null, owner)).data.hotel.logo, null);
  await pool.query(`DELETE FROM folios WHERE id = $1`, [folio.id]);
});
