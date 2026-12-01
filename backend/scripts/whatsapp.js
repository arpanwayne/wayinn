// WhatsApp connection from the server's command line. Run on the server (it needs DATABASE_URL and internet).
//
//   npm run whatsapp -- check   [--hotel <id>]        what works and what is broken, with the fix for each
//   npm run whatsapp -- set     [--hotel <id>]        save keys from env vars (below) — keeps secrets out of chat and git
//   npm run whatsapp -- subscribe [--hotel <id>]      subscribe the Meta app to the account (incoming messages)
//   npm run whatsapp -- register <6-digit PIN> [--hotel <id>]   register the number for Cloud API (once)
//   npm run whatsapp -- test <mobile> [--hotel <id>]  send Meta's hello_world
//
// Without --hotel it works on Wayinn's shared number (used by every hotel that has no number of its own).
// `set` reads: WA_PHONE_NUMBER_ID, WA_WABA_ID, WA_TOKEN, WA_VERIFY_TOKEN, WA_APP_SECRET, WA_LANGUAGE
// e.g.  WA_PHONE_NUMBER_ID=... WA_TOKEN=... npm run whatsapp -- set --hotel 1
// Only the variables that are set are saved; the others keep their saved value.
import { pool } from '../src/db.js';
import { publicUrl } from '../src/config.js';
import { loadIntegrations, loadPlatformWhatsApp, saveIntegrations, savePlatformWhatsApp, whatsappSender, maskedPlatformWhatsApp, maskedIntegrations } from '../src/lib/integrations.js';
import { checkWhatsApp, subscribeWhatsAppApp, registerWhatsAppNumber } from '../src/lib/whatsappCheck.js';
import { sendWhatsAppHello } from '../src/lib/providers.js';
import { normalizePhone } from '../src/lib/messages.js';

const args = process.argv.slice(2);
const cmd = args[0];
const hi = args.indexOf('--hotel');
const hotelId = hi >= 0 ? Number(args[hi + 1]) : null;
const arg1 = args[1] && args[1] !== '--hotel' ? args[1] : null;
const where = hotelId ? `hotel ${hotelId}` : 'shared Wayinn number';
const webhook = hotelId ? publicUrl(`/api/webhooks/whatsapp/${hotelId}`) : publicUrl('/api/webhooks/whatsapp/shared');

async function keys({ sender = false } = {}) {
  if (!hotelId) return { ...(await loadPlatformWhatsApp()), via: 'shared' };
  if (!(await pool.query('SELECT 1 FROM hotels WHERE id = $1', [hotelId])).rowCount) throw new Error(`No hotel with id ${hotelId}`);
  return sender ? whatsappSender(hotelId) : loadIntegrations(hotelId);
}

const ICON = { true: '✅', false: '❌', null: '⚠️ ' };

async function main() {
  if (cmd === 'set') {
    const env = { whatsapp_phone_number_id: 'WA_PHONE_NUMBER_ID', whatsapp_waba_id: 'WA_WABA_ID', whatsapp_token: 'WA_TOKEN',
      whatsapp_verify_token: 'WA_VERIFY_TOKEN', whatsapp_app_secret: 'WA_APP_SECRET', whatsapp_language: 'WA_LANGUAGE' };
    const patch = {};
    for (const [k, v] of Object.entries(env)) if (process.env[v]) patch[k] = process.env[v].trim();
    if (!Object.keys(patch).length) throw new Error('Set at least one of WA_PHONE_NUMBER_ID, WA_WABA_ID, WA_TOKEN, WA_VERIFY_TOKEN, WA_APP_SECRET, WA_LANGUAGE');
    for (const k of ['whatsapp_phone_number_id', 'whatsapp_waba_id']) if (patch[k] && !/^\d{6,20}$/.test(patch[k])) throw new Error(`${env[k]} must be digits only`);
    if (hotelId) {
      await keys();
      await saveIntegrations(hotelId, patch);
      console.log(`Saved for ${where}:`, Object.keys(patch).join(', '));
      const m = maskedIntegrations(await loadIntegrations(hotelId));
      console.log({ phone_number_id: m.whatsapp_phone_number_id, waba_id: m.whatsapp_waba_id, token: m.whatsapp_token, status: m.status });
    } else {
      await savePlatformWhatsApp(patch);
      console.log(`Saved for ${where}:`, Object.keys(patch).join(', '));
      console.log(maskedPlatformWhatsApp(await loadPlatformWhatsApp()));
    }
    console.log(`Webhook (Meta app → WhatsApp → Configuration): ${webhook}`);
    return;
  }
  if (cmd === 'check') {
    const k = await keys({ sender: true });
    if (!k) throw new Error(`${where}: no own number and no shared number set up`);
    const hookUrl = k.via === 'shared' ? publicUrl('/api/webhooks/whatsapp/shared') : webhook;
    const r = await checkWhatsApp(k, { webhookUrl: hookUrl });
    console.log(`\nWhatsApp check — ${where}${k.via ? ` (sending via ${k.via} number)` : ''}\n`);
    for (const c of r.checks) {
      console.log(`${ICON[c.ok]} ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
      if (c.ok !== true && c.fix) console.log(`     → ${c.fix}`);
    }
    console.log(r.ok ? '\nNothing blocking found.\n' : '\nFix the ❌ items above, then run check again.\n');
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  if (cmd === 'subscribe') {
    console.log(await subscribeWhatsAppApp(await keys()));
    return;
  }
  if (cmd === 'register') {
    console.log(await registerWhatsAppNumber(await keys(), arg1));
    return;
  }
  if (cmd === 'test') {
    const to = normalizePhone(arg1);
    if (!to) throw new Error('Give a mobile number, e.g. npm run whatsapp -- test 98xxxxxxxx');
    const k = await keys({ sender: true });
    if (!k) throw new Error('WhatsApp is not set up');
    console.log(await sendWhatsAppHello(k, to));
    return;
  }
  console.log('Usage: npm run whatsapp -- check | set | subscribe | register <PIN> | test <mobile>   [--hotel <id>]');
}

try { await main(); } catch (e) { console.error('Error:', e.message); process.exitCode = 1; } finally { await pool.end(); }
