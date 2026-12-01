// Super admin: one hotel's own WhatsApp / SMS / email / Razorpay keys. Secrets are never shown again after saving:
// the box shows the last 4 characters, and leaving it empty keeps the saved value.
import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { Field, Badge, useAction } from './ui.jsx';
import { WhatsAppTemplates, WhatsAppCheck } from './WhatsAppSetup.jsx';

const P = { scope: 'platform' };
const SECRETS = ['whatsapp_token', 'whatsapp_app_secret', 'whatsapp_verify_token', 'sms_auth_key', 'smtp_pass', 'razorpay_key_secret', 'razorpay_webhook_secret'];
const PLAIN = ['whatsapp_phone_number_id', 'whatsapp_waba_id', 'whatsapp_language', 'smtp_host', 'smtp_user', 'email_from', 'razorpay_key_id'];
const TEMPLATES = [['booking_confirmation', 'Booking confirmed'], ['checkin_welcome', 'Check-in welcome'], ['deposit_received', 'Advance received'], ['room_checkout_alert', 'Room checked out (staff)'],
  ['checkin_documents_request', 'Ask guest for ID'], ['hk_task_alert', 'New housekeeping task (staff)'], ['maintenance_alert', 'New maintenance request (staff)']];

export default function HotelKeys({ hotelId, onSaved }) {
  const [saved, setSaved] = useState(null);
  const [f, setF] = useState(null);
  const [testTo, setTestTo] = useState('');
  const [run, busy] = useAction();
  const fill = (d) => {
    setSaved(d);
    setF({ ...Object.fromEntries(PLAIN.map((k) => [k, d[k] || ''])), ...Object.fromEntries(SECRETS.map((k) => [k, ''])),
      smtp_port: d.smtp_port || '', sms_templates: { ...(d.sms_templates || {}) }, use_shared_whatsapp: d.use_shared_whatsapp !== false });
  };
  useEffect(() => { api.get(`/platform/hotels/${hotelId}/integrations`, P).then(fill); }, [hotelId]);
  if (!f) return <div className="text-ink-400">Loading keys…</div>;
  const set = (p) => setF({ ...f, ...p });
  const secret = (k, l) => (
    <Field label={l}><input className="input" type="password" autoComplete="new-password" placeholder={saved[k] || 'not set'} value={f[k]} onChange={(e) => set({ [k]: e.target.value })} /></Field>
  );
  const plain = (k, l, ph) => <Field label={l}><input className="input" placeholder={ph} value={f[k]} onChange={(e) => set({ [k]: e.target.value.trim() })} /></Field>;
  const save = () => run(async () => {
    const body = { ...Object.fromEntries(PLAIN.map((k) => [k, f[k] || null])), smtp_port: f.smtp_port ? Number(f.smtp_port) : null,
      sms_templates: Object.fromEntries(Object.entries(f.sms_templates).filter(([, v]) => v?.trim()).map(([k, v]) => [k, v.trim()])) };
    for (const k of SECRETS) if (f[k]) body[k] = f[k];
    body.whatsapp_language = f.whatsapp_language || 'en';
    body.use_shared_whatsapp = f.use_shared_whatsapp;
    fill(await api.put(`/platform/hotels/${hotelId}/integrations`, body, P));
    onSaved?.();
  }, 'Keys saved');
  const st = saved.status;
  return (
    <div className="space-y-4 rounded-xl border border-ink-100 p-3">
      <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">Hotel's own keys</span>
        {[['whatsapp', 'WhatsApp'], ['whatsapp_inbound', 'Incoming'], ['sms', 'SMS'], ['email', 'Email'], ['razorpay', 'Razorpay']].map(([k, l]) => <Badge key={k} status={st[k] ? 'active' : 'cancelled'}>{l}{st[k] ? ' ✓' : ''}</Badge>)}</div>

      <div className="rounded-lg bg-ink-50 p-3 text-sm">
        <b>WhatsApp:</b>{' '}
        {st.whatsapp_via === 'own' ? 'sending from the hotel\'s own number.'
          : st.whatsapp_via === 'shared' ? 'sending from Wayinn\'s shared number (no number of its own yet).'
          : 'not connected: no own number, and the shared Wayinn number is not set up or is switched off for this hotel.'}
        <label className="mt-2 flex items-center gap-2"><input type="checkbox" checked={f.use_shared_whatsapp} onChange={(e) => set({ use_shared_whatsapp: e.target.checked })} />
          Use Wayinn's shared number while the hotel has no number of its own</label>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {plain('whatsapp_phone_number_id', 'WhatsApp phone number ID', 'from WhatsApp Manager → API setup')}
        {plain('whatsapp_waba_id', 'WhatsApp Business Account ID', 'needed to create templates')}
        {secret('whatsapp_token', 'WhatsApp access token (permanent)')}
        {plain('whatsapp_language', 'Template language', 'en')}
        {secret('whatsapp_verify_token', 'Webhook verify token (any secret text)')}
        {secret('whatsapp_app_secret', 'Meta app secret')}
        <div className="text-xs text-ink-500 sm:col-span-3">Receiving guest IDs and staff replies: in the hotel's Meta app → WhatsApp → Configuration set the callback URL to <code className="break-all">{saved.whatsapp_webhook_url}</code>, the verify token above, and subscribe to <b>messages</b>. Status: {st.whatsapp_inbound ? 'ready' : 'needs verify token + app secret'}.</div>
        <div className="flex items-end gap-2 sm:col-span-3">
          <Field label="Send test (Meta hello_world)"><input className="input" placeholder="Mobile number" value={testTo} onChange={(e) => setTestTo(e.target.value)} /></Field>
          <button className="btn-secondary" disabled={busy || !st.whatsapp || !testTo} onClick={() => run(() => api.post(`/platform/hotels/${hotelId}/integrations/test-whatsapp`, { to: testTo }, P), 'Test message sent')}>Send test</button>
        </div>
        <div className="sm:col-span-3">
          <WhatsAppCheck path={`/platform/hotels/${hotelId}/whatsapp/check`} subscribePath={st.whatsapp_via === 'own' ? `/platform/hotels/${hotelId}/whatsapp/subscribe` : undefined} opts={P} disabled={!st.whatsapp} />
        </div>
        <div className="sm:col-span-3">
          {st.whatsapp_via === 'own'
            ? <WhatsAppTemplates path={`/platform/hotels/${hotelId}/whatsapp/templates`} opts={P} disabled={!saved.whatsapp_waba_id} />
            : <div className="text-xs text-ink-500">Templates: on the shared number they are created once for all hotels (WhatsApp tab). They are created here once this hotel connects its own number.</div>}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        {secret('sms_auth_key', 'MSG91 auth key')}
        {TEMPLATES.map(([k, l]) => (
          <Field key={k} label={`SMS template id — ${l}`}><input className="input" value={f.sms_templates[k] || ''} onChange={(e) => set({ sms_templates: { ...f.sms_templates, [k]: e.target.value } })} /></Field>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        {plain('smtp_host', 'SMTP host', 'smtp.gmail.com')}
        <Field label="SMTP port"><input className="input" inputMode="numeric" placeholder="587" value={f.smtp_port} onChange={(e) => set({ smtp_port: e.target.value.replace(/\D/g, '') })} /></Field>
        {plain('email_from', 'From address', 'Hotel Name <bookings@hotel.in>')}
        {plain('smtp_user', 'SMTP user')}
        {secret('smtp_pass', 'SMTP password')}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        {plain('razorpay_key_id', 'Razorpay key id', 'rzp_live_…')}
        {secret('razorpay_key_secret', 'Razorpay key secret')}
        {secret('razorpay_webhook_secret', 'Razorpay webhook secret')}
        <div className="text-xs text-ink-500 sm:col-span-3">Webhook URL for the hotel's Razorpay dashboard (events: payment.captured, order.paid): <code className="break-all">{saved.razorpay_webhook_url}</code></div>
      </div>
      <div className="flex justify-end"><button className="btn-primary" disabled={busy} onClick={save}>Save keys</button></div>
    </div>
  );
}
