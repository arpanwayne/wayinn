// Senders for WhatsApp (Meta Cloud API), SMS (MSG91 flow) and email (SMTP).
// Each returns { ref } on success and throws ProviderError on failure. `retry` says if trying again later can help.
import nodemailer from 'nodemailer';
import { TEMPLATES, renderText, templateCreateBody, paramText } from './messages.js';

export class ProviderError extends Error {
  constructor(message, retry = true) { super(message); this.retry = retry; }
}

const GRAPH = () => `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || 'v22.0'}`;

async function readJson(res) {
  const t = await res.text();
  try { return JSON.parse(t); } catch { return { raw: t.slice(0, 300) }; }
}

export async function sendWhatsApp(integ, to, template, payload, fetchImpl = fetch) {
  const t = TEMPLATES[template];
  if (!t) throw new ProviderError(`Unknown template ${template}`, false);
  const body = {
    messaging_product: 'whatsapp', to, type: 'template',
    template: {
      name: template, language: { code: integ.whatsapp_language || 'en' },
      components: [{ type: 'body', parameters: t.params(payload).map((v) => ({ type: 'text', text: paramText(v) })) }],
    },
  };
  return postWhatsApp(integ, body, fetchImpl);
}

/**
 * "Send test message" in the super admin and hotel Setup. Uses Wayinn's own booking_confirmation template with
 * test values: Meta's sample hello_world is not on every WhatsApp account (the shared one does not have it, #132001).
 */
export async function sendWhatsAppHello(integ, to, fetchImpl = fetch) {
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  return sendWhatsApp(integ, to, 'booking_confirmation',
    { guest_name: 'Wayinn test', hotel: 'Wayinn (test message)', ref: 'TEST', check_in: today, check_out: tomorrow }, fetchImpl);
}

/** Free-form reply. WhatsApp only allows this within 24 hours of the person's last message to the hotel. Max 4096 characters. */
export async function sendWhatsAppText(integ, to, text, fetchImpl = fetch) {
  let body = String(text);
  if (body.length > 4096) body = `${body.slice(0, 4070)}\n… (list cut short)`;
  return postWhatsApp(integ, { messaging_product: 'whatsapp', to, type: 'text', text: { body } }, fetchImpl);
}

export const MAX_DOC_BYTES = 10 * 1024 * 1024;

/** Download a photo / PDF a guest sent. Two calls: media id → temporary URL, then the file itself (both need the token). */
export async function downloadWhatsAppMedia(integ, mediaId, fetchImpl = fetch) {
  // Meta's media server answers some clients without a User-Agent with a web page instead of the file.
  const auth = { authorization: `Bearer ${integ.whatsapp_token}`, 'user-agent': 'Wayinn/1.0 (WhatsApp Cloud API media download)' };
  let meta;
  try {
    const res = await fetchImpl(`${GRAPH()}/${encodeURIComponent(mediaId)}`, { headers: auth });
    meta = await readJson(res);
    if (!res.ok || !meta?.url) throw new ProviderError(`WhatsApp media: ${meta?.error?.message || `HTTP ${res.status}`}`, res.status === 429 || res.status >= 500);
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(`WhatsApp not reachable: ${e.message}`);
  }
  if (Number(meta.file_size) > MAX_DOC_BYTES) throw new ProviderError('File is larger than 10 MB', false);
  let file;
  try {
    file = await fetchImpl(meta.url, { headers: auth });
  } catch (e) { throw new ProviderError(`WhatsApp not reachable: ${e.message}`); }
  if (!file.ok) throw new ProviderError(`WhatsApp media download: HTTP ${file.status}`, file.status === 429 || file.status >= 500);
  const data = Buffer.from(await file.arrayBuffer());
  if (data.length > MAX_DOC_BYTES) throw new ProviderError('File is larger than 10 MB', false);
  if (/text\/html/i.test(file.headers.get('content-type') || '') || /^\s*<(!doctype|html)/i.test(data.subarray(0, 64).toString('latin1'))) {
    throw new ProviderError('WhatsApp media download returned a web page, not the file', false);
  }
  return { data, mime: String(meta.mime_type || file.headers.get('content-type') || '').split(';')[0] };
}

async function postWhatsApp(integ, body, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`${GRAPH()}/${integ.whatsapp_phone_number_id}/messages`, {
      method: 'POST', headers: { authorization: `Bearer ${integ.whatsapp_token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (e) { throw new ProviderError(`WhatsApp not reachable: ${e.message}`); }
  const data = await readJson(res);
  if (!res.ok) {
    const msg = data?.error?.message || data?.raw || `HTTP ${res.status}`;
    // 4xx = bad number, template not approved, expired token… trying again will not help. 429/5xx might.
    throw new ProviderError(`WhatsApp: ${msg}`, res.status === 429 || res.status >= 500);
  }
  return { ref: data?.messages?.[0]?.id || null };
}

export async function sendSms(integ, to, template, payload, fetchImpl = fetch) {
  const flowId = integ.sms_templates?.[template];
  if (!flowId) throw new ProviderError(`No SMS (DLT) template id set for "${template}"`, false);
  const vars = Object.fromEntries(TEMPLATES[template].params(payload).map((v, n) => [`var${n + 1}`, String(v ?? '')]));
  let res;
  try {
    res = await fetchImpl('https://control.msg91.com/api/v5/flow', {
      method: 'POST', headers: { authkey: integ.sms_auth_key, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ template_id: flowId, short_url: '0', recipients: [{ mobiles: to, ...vars }] }),
    });
  } catch (e) { throw new ProviderError(`SMS not reachable: ${e.message}`); }
  const data = await readJson(res);
  if (!res.ok || data?.type === 'error') throw new ProviderError(`SMS: ${data?.message || data?.raw || `HTTP ${res.status}`}`, res.status >= 500);
  return { ref: data?.request_id || data?.message || null };
}

export async function sendEmail(integ, to, template, payload, transportFactory = nodemailer.createTransport) {
  const t = TEMPLATES[template];
  const transport = transportFactory({
    host: integ.smtp_host, port: integ.smtp_port || 587, secure: Number(integ.smtp_port) === 465,
    auth: integ.smtp_user ? { user: integ.smtp_user, pass: integ.smtp_pass } : undefined,
  });
  try {
    const info = await transport.sendMail({ from: integ.email_from, to, subject: t.subject(payload), text: renderText(template, payload) });
    return { ref: info?.messageId || null };
  } catch (e) {
    // 5xx SMTP replies (bad address, rejected) are final; network problems and 4xx are temporary.
    throw new ProviderError(`Email: ${e.message}`, !(e.responseCode >= 500));
  }
}

// ---------------------------------------------------------------
// Message templates on the WhatsApp Business Account. Needs the WABA id and a token with the
// whatsapp_business_management permission (the same permanent System User token normally has it).
// ---------------------------------------------------------------
async function graphGet(keys, path, fetchImpl) {
  let res;
  try { res = await fetchImpl(`${GRAPH()}${path}`, { headers: { authorization: `Bearer ${keys.whatsapp_token}` } }); } catch (e) {
    throw new ProviderError(`WhatsApp not reachable: ${e.message}`);
  }
  const data = await readJson(res);
  if (!res.ok) throw new ProviderError(`WhatsApp: ${data?.error?.message || data?.raw || `HTTP ${res.status}`}`, res.status === 429 || res.status >= 500);
  return data;
}

/** Every template on the account: { name: { status, language, reason } }. */
export async function whatsAppTemplateStatus(keys, fetchImpl = fetch) {
  if (!keys?.whatsapp_waba_id) throw new ProviderError('Add the WhatsApp Business Account ID first', false);
  const out = {};
  let path = `/${encodeURIComponent(keys.whatsapp_waba_id)}/message_templates?fields=name,status,language,rejected_reason&limit=100`;
  for (let page = 0; path && page < 20; page++) {
    const data = await graphGet(keys, path, fetchImpl);
    for (const t of data.data || []) {
      if (!out[t.name] || t.language === (keys.whatsapp_language || 'en')) out[t.name] = { status: t.status, language: t.language, reason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null };
    }
    const next = data.paging?.next;
    path = next ? next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, '') : null;
  }
  return out;
}

/**
 * Create every Wayinn template that the account does not have yet. Meta reviews them (usually minutes);
 * until a template is APPROVED, messages using it fail and are shown as failed in Recent messages.
 * Returns one row per template: { name, status, created, error }.
 */
export async function createWhatsAppTemplates(keys, fetchImpl = fetch) {
  const existing = await whatsAppTemplateStatus(keys, fetchImpl);
  const lang = keys.whatsapp_language || 'en';
  const rows = [];
  for (const name of Object.keys(TEMPLATES)) {
    if (existing[name]) { rows.push({ name, status: existing[name].status, created: false, error: existing[name].reason }); continue; }
    let res;
    try {
      res = await fetchImpl(`${GRAPH()}/${encodeURIComponent(keys.whatsapp_waba_id)}/message_templates`, {
        method: 'POST', headers: { authorization: `Bearer ${keys.whatsapp_token}`, 'content-type': 'application/json' },
        body: JSON.stringify(templateCreateBody(name, lang)),
      });
    } catch (e) { rows.push({ name, status: 'NOT_CREATED', created: false, error: `WhatsApp not reachable: ${e.message}` }); continue; }
    const data = await readJson(res);
    if (res.ok) rows.push({ name, status: data.status || 'PENDING', created: true, error: null });
    else rows.push({ name, status: 'NOT_CREATED', created: false, error: data?.error?.error_user_msg || data?.error?.message || `HTTP ${res.status}` });
  }
  return rows;
}
