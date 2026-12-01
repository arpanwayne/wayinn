// "Why is WhatsApp not working?" — asks Meta about every piece of a WhatsApp connection and says, in plain
// words, which one is broken and how to fix it. Used by the super admin, the hotel owner and `npm run whatsapp`.
// Every check is { key, ok: true | false | null (warning / could not tell), label, detail, fix }.
import { TEMPLATES } from './messages.js';
import { ProviderError } from './providers.js';

const GRAPH = () => `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || 'v22.0'}`;

async function graph(keys, path, { method = 'GET', fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${GRAPH()}${path}`, { method, headers: { authorization: `Bearer ${keys.whatsapp_token}` } });
  } catch (e) { return { ok: false, error: `Meta not reachable from this server: ${e.message}` }; }
  const t = await res.text();
  let data;
  try { data = JSON.parse(t); } catch { data = { raw: t.slice(0, 300) }; }
  if (!res.ok) return { ok: false, status: res.status, code: data?.error?.code, sub: data?.error?.error_subcode, error: data?.error?.message || data?.raw || `HTTP ${res.status}` };
  return { ok: true, data };
}

/** Explains Meta's token errors (code 190 = token problem). */
function tokenFix(r) {
  if (r.code === 190 && /expired/i.test(r.error)) return 'The access token has expired. Tokens copied from "API setup" only last 24 hours: create a permanent System User token (Business settings → System users → Generate token, with whatsapp_business_messaging + whatsapp_business_management) and save it.';
  if (r.code === 190) return 'The access token is wrong or was revoked. Paste the full token again (it starts with EAA…), or generate a new System User token.';
  if (r.code === 10 || r.code === 200) return 'The token does not have WhatsApp permission for this number. Give the System User access to the WhatsApp account (Business settings → Accounts → WhatsApp accounts → Assign people) and generate the token with whatsapp_business_messaging + whatsapp_business_management.';
  return null;
}

export async function checkWhatsApp(keys, { webhookUrl = null, fetchImpl = fetch } = {}) {
  const checks = [];
  const add = (key, ok, label, detail = null, fix = null) => checks.push({ key, ok, label, detail, fix });

  // 1. Keys saved
  const missing = [['whatsapp_phone_number_id', 'Phone number ID'], ['whatsapp_token', 'Access token']].filter(([k]) => !keys?.[k]).map(([, l]) => l);
  if (missing.length) {
    add('keys', false, 'Keys saved', `Missing: ${missing.join(', ')}`, 'Add the phone number ID and access token, then Save.');
    return summarise(checks);
  }
  add('keys', true, 'Keys saved', keys.via ? `Sending from the ${keys.via === 'shared' ? 'shared Wayinn' : "hotel's own"} number` : null);

  // 2. Token
  const me = await graph(keys, '/me?fields=id,name', { fetchImpl });
  if (!me.ok) {
    add('token', false, 'Access token works', me.error, tokenFix(me) || 'Check the access token.');
    return summarise(checks); // nothing else can be checked without a working token
  }
  add('token', true, 'Access token works', me.data?.name ? `Token belongs to "${me.data.name}"` : null);

  // 3. Phone number
  const ph = await graph(keys, `/${encodeURIComponent(keys.whatsapp_phone_number_id)}?fields=display_phone_number,verified_name,code_verification_status,quality_rating,platform_type,status,name_status`, { fetchImpl });
  if (!ph.ok) {
    add('phone', false, 'Phone number ID', ph.error, tokenFix(ph) || 'The phone number ID is wrong, or this token cannot see it. Copy "Phone number ID" (not the phone number itself, and not the WhatsApp Business Account ID) from WhatsApp Manager → API setup.');
  } else {
    const p = ph.data;
    add('phone', true, 'Phone number ID', `${p.display_phone_number || ''} · ${p.verified_name || ''} · quality ${p.quality_rating || '?'}`);
    if (p.platform_type && p.platform_type !== 'CLOUD_API') {
      add('registered', false, 'Number registered for Cloud API', `platform_type is ${p.platform_type}`,
        'Register the number once: POST /<phone-number-id>/register with {"messaging_product":"whatsapp","pin":"<6-digit PIN>"} (run `npm run whatsapp -- register <PIN>` on the server). A number still in the WhatsApp Business app has to be removed from the app first.');
    } else add('registered', true, 'Number registered for Cloud API');
    if (p.status && !['CONNECTED', 'MIGRATED'].includes(p.status)) add('status', false, 'Number status', p.status, 'Open WhatsApp Manager → Phone numbers and finish what Meta asks for (display name approval, verification, payment method).');
    if (p.name_status && ['DECLINED', 'EXPIRED', 'NONE'].includes(p.name_status)) add('display_name', null, 'Display name', `name_status ${p.name_status}`, 'The display name is not approved yet: until it is, Meta limits what the number can send.');
  }

  // 4. Business account (WABA), webhook subscription, templates
  if (!keys.whatsapp_waba_id) {
    add('waba', null, 'WhatsApp Business Account ID', 'Not saved',
      'Add the WhatsApp Business Account ID (WhatsApp Manager → Account tools, or API setup). Without it Wayinn cannot create templates or check the webhook subscription — and every business message needs an approved template.');
  } else {
    const nums = await graph(keys, `/${encodeURIComponent(keys.whatsapp_waba_id)}/phone_numbers?fields=id`, { fetchImpl });
    if (!nums.ok) add('waba', false, 'WhatsApp Business Account ID', nums.error, tokenFix(nums) || 'This is not a WhatsApp Business Account ID, or the token cannot see it. Do not use the Business portfolio (Business Manager) ID or the app ID.');
    else if (!nums.data?.data?.some((n) => n.id === String(keys.whatsapp_phone_number_id))) {
      add('waba', false, 'WhatsApp Business Account ID', 'The phone number is not in this WhatsApp Business Account', 'Use the account ID that the number belongs to (API setup shows both together).');
    } else add('waba', true, 'WhatsApp Business Account ID', 'Phone number belongs to this account');

    if (nums.ok) {
      const subs = await graph(keys, `/${encodeURIComponent(keys.whatsapp_waba_id)}/subscribed_apps`, { fetchImpl });
      if (!subs.ok) add('subscribed', null, 'App subscribed to the account (incoming messages)', subs.error);
      else if (!subs.data?.data?.length) {
        add('subscribed', false, 'App subscribed to the account (incoming messages)', 'No app is subscribed: Meta will not deliver incoming messages (guest ID photos, staff DONE / FIXED replies) to the webhook.',
          'Press "Subscribe app" (or `npm run whatsapp -- subscribe`).');
      } else add('subscribed', true, 'App subscribed to the account (incoming messages)', subs.data.data.map((a) => a.whatsapp_business_api_data?.name || a.name || a.id).filter(Boolean).join(', '));

      const tpl = await graph(keys, `/${encodeURIComponent(keys.whatsapp_waba_id)}/message_templates?fields=name,status&limit=200`, { fetchImpl });
      if (tpl.ok) {
        const st = Object.fromEntries((tpl.data?.data || []).map((t) => [t.name, t.status]));
        const names = Object.keys(TEMPLATES);
        const approved = names.filter((n) => st[n] === 'APPROVED');
        const notReady = names.filter((n) => st[n] !== 'APPROVED').map((n) => `${n} (${(st[n] || 'missing').toLowerCase()})`);
        add('templates', approved.length === names.length ? true : approved.length ? null : false, 'Message templates approved',
          `${approved.length} of ${names.length} approved${notReady.length ? ` — not ready: ${notReady.join(', ')}` : ''}`,
          notReady.length ? 'Press "Create missing templates" and wait for Meta to approve them. Messages that use a template that is not approved fail.' : null);
      }
    }
  }

  // 5. Incoming messages need the verify token + app secret, and the webhook set in the Meta app
  if (!keys.whatsapp_verify_token || !keys.whatsapp_app_secret) {
    add('inbound_keys', null, 'Verify token + app secret', `Missing: ${[!keys.whatsapp_verify_token && 'verify token', !keys.whatsapp_app_secret && 'app secret'].filter(Boolean).join(', ')}`,
      'Sending works without them, but incoming messages are refused until both are saved.');
  } else add('inbound_keys', true, 'Verify token + app secret');
  if (webhookUrl) {
    add('webhook', /^https:\/\//.test(webhookUrl) && !/localhost|\/\/\d+\.\d+\.\d+\.\d+/.test(webhookUrl) ? null : false, 'Webhook (set in the Meta app)', webhookUrl,
      'Meta app → WhatsApp → Configuration: Callback URL = this address, Verify token = the one saved here, then subscribe the "messages" field. The URL must be https on the domain (PUBLIC_APP_URL), never an IP.');
  }
  return summarise(checks);
}

function summarise(checks) {
  return { ok: checks.every((c) => c.ok !== false), checks };
}

/** Subscribe the Meta app (the one the token belongs to) to the WhatsApp Business Account, so incoming messages reach the webhook. */
export async function subscribeWhatsAppApp(keys, fetchImpl = fetch) {
  if (!keys?.whatsapp_waba_id) throw new ProviderError('Add the WhatsApp Business Account ID first', false);
  const r = await graph(keys, `/${encodeURIComponent(keys.whatsapp_waba_id)}/subscribed_apps`, { method: 'POST', fetchImpl });
  if (!r.ok) throw new ProviderError(`WhatsApp: ${r.error}`, false);
  return { ok: !!r.data?.success };
}

/** Register the phone number for Cloud API with its 6-digit two-step PIN (needed once for a real number). */
export async function registerWhatsAppNumber(keys, pin, fetchImpl = fetch) {
  if (!/^\d{6}$/.test(String(pin || ''))) throw new ProviderError('The PIN is 6 digits', false);
  let res;
  try {
    res = await fetchImpl(`${GRAPH()}/${encodeURIComponent(keys.whatsapp_phone_number_id)}/register`, {
      method: 'POST', headers: { authorization: `Bearer ${keys.whatsapp_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin: String(pin) }),
    });
  } catch (e) { throw new ProviderError(`WhatsApp not reachable: ${e.message}`); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ProviderError(`WhatsApp: ${data?.error?.message || `HTTP ${res.status}`}`, false);
  return { ok: !!data.success };
}
