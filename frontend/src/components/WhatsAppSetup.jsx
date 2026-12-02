// WhatsApp set-up pieces shared by the super admin (Platform) and the hotel owner (Setup → Messages & payments):
// the message templates Wayinn creates on a WhatsApp Business Account, and the shared Wayinn number.
import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { Field, Badge, useAction } from './ui.jsx';

export const TEMPLATE_LABELS = {
  booking_confirmation: 'Booking confirmed (guest)', checkin_confirmation: 'Check-in confirmed (guest)', deposit_received: 'Advance received (guest)',
  checkin_documents_request: 'Ask guest for ID (guest)', hk_task_alert_v2: 'Housekeeping task (staff)', maintenance_alert_v2: 'Maintenance request (staff)',
  room_checkout_alert: 'Room checked out (staff)', rate_alert: 'Rate Guard alert (owner)', rate_alert_summary: 'Rate Guard summary (owner)',
  owner_new_booking: 'New booking (owner)', owner_checkin_alert: 'Check-in (owner)', owner_checkout_alert: 'Check-out (owner)',
  owner_booking_cancelled: 'Cancelled / no-show (owner)', owner_payment_alert: 'Payment received (owner)', owner_attention_alert: 'Needs attention (owner)',
  owner_morning_summary: 'Morning report (owner)', owner_night_summary: 'Day-end report (owner)',
};
const TONE = { APPROVED: 'active', PENDING: 'trial', IN_APPEAL: 'trial', MISSING: 'cancelled', NOT_CREATED: 'cancelled', REJECTED: 'cancelled', PAUSED: 'past_due', DISABLED: 'cancelled' };

/** Template status on the account + "Create missing templates". `path` is the API path, `opts` e.g. { scope: 'platform' }. */
export function WhatsAppTemplates({ path, opts, disabled, hint }) {
  const [rows, setRows] = useState(null);
  const [run, busy] = useAction();
  const check = () => run(async () => setRows(await api.get(path, opts)));
  const create = () => run(async () => setRows(await api.post(path, {}, opts)), 'Templates sent to Meta for approval');
  const missing = rows?.filter((r) => ['MISSING', 'NOT_CREATED'].includes(r.status)).length;
  return (
    <div className="space-y-2 rounded-lg bg-ink-50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><div className="font-semibold">Message templates</div>
          <div className="text-xs text-ink-500">{hint || 'WhatsApp only delivers business messages that use templates approved by Meta. Wayinn creates them for you; Meta usually approves within minutes.'}</div></div>
        <div className="flex gap-2">
          <button className="btn-secondary btn-sm" disabled={busy || disabled} onClick={check}>Check status</button>
          <button className="btn-primary btn-sm" disabled={busy || disabled} onClick={create}>Create missing templates</button>
        </div>
      </div>
      {rows && <>
        <table className="table text-sm"><tbody>{rows.map((r) => (
          <tr key={r.name}><td>{TEMPLATE_LABELS[r.name] || r.name}<div className="text-xs text-ink-500">{r.name}</div></td>
            <td className="text-right"><Badge status={TONE[r.status] || 'trial'}>{r.status === 'MISSING' ? 'not created' : r.status.toLowerCase().replace(/_/g, ' ')}</Badge>
              {r.error && <div className="text-xs text-red-600">{r.error}</div>}</td></tr>))}</tbody></table>
        {missing > 0 && <div className="text-xs text-ink-500">{missing} template(s) still to create: press "Create missing templates".</div>}
      </>}
    </div>
  );
}

const P = { scope: 'platform' };

/** Super admin: Wayinn's own number, used by every hotel that has not connected its own. */
export function SharedWhatsApp() {
  const [saved, setSaved] = useState(null);
  const [f, setF] = useState(null);
  const [testTo, setTestTo] = useState('');
  const [run, busy] = useAction();
  const fill = (d) => {
    setSaved((s) => ({ ...s, ...d }));
    setF({ whatsapp_phone_number_id: d.whatsapp_phone_number_id || '', whatsapp_waba_id: d.whatsapp_waba_id || '', whatsapp_language: d.whatsapp_language || 'en',
      whatsapp_token: '', whatsapp_verify_token: '', whatsapp_app_secret: '' });
  };
  useEffect(() => { api.get('/platform/whatsapp', P).then(fill); }, []);
  if (!f) return <div className="card p-4 text-ink-400">Loading…</div>;
  const set = (p) => setF({ ...f, ...p });
  const secret = (k, l) => <Field label={l}><input className="input" type="password" autoComplete="new-password" placeholder={saved[k] || 'not set'} value={f[k]} onChange={(e) => set({ [k]: e.target.value })} /></Field>;
  const plain = (k, l, ph) => <Field label={l}><input className="input" placeholder={ph} value={f[k]} onChange={(e) => set({ [k]: e.target.value.trim() })} /></Field>;
  const save = () => run(async () => {
    const body = { whatsapp_phone_number_id: f.whatsapp_phone_number_id || null, whatsapp_waba_id: f.whatsapp_waba_id || null, whatsapp_language: f.whatsapp_language || 'en' };
    for (const k of ['whatsapp_token', 'whatsapp_verify_token', 'whatsapp_app_secret']) if (f[k]) body[k] = f[k];
    fill(await api.put('/platform/whatsapp', body, P));
  }, 'Shared number saved');
  return (
    <div className="card space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-lg font-semibold">Wayinn shared WhatsApp number</span>
        <Badge status={saved.ready ? 'active' : 'cancelled'}>{saved.ready ? 'Connected ✓' : 'Not connected'}</Badge>
        <Badge status={saved.inbound_ready ? 'active' : 'cancelled'}>Incoming {saved.inbound_ready ? '✓' : '✗'}</Badge>
        <span className="text-sm text-ink-500">Used by {saved.hotels_using} hotel(s) that have no number of their own</span>
      </div>
      <p className="text-sm text-ink-600">One verified number (Wayne E Solutions' own Meta account) sends for every hotel that has not connected its own. Hotels do not need their own Meta verification: the hotel's name is in every message. A hotel that wants messages from its own name connects its own number in its Setup, or you add it under Hotels → Edit.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {plain('whatsapp_phone_number_id', 'Phone number ID', 'WhatsApp Manager → API setup')}
        {plain('whatsapp_waba_id', 'WhatsApp Business Account ID', 'needed to create templates')}
        {secret('whatsapp_token', 'Access token (permanent, System User)')}
        {plain('whatsapp_language', 'Template language', 'en')}
        {secret('whatsapp_verify_token', 'Webhook verify token (any secret text)')}
        {secret('whatsapp_app_secret', 'Meta app secret')}
      </div>
      <div className="text-xs text-ink-500">For staff replies (DONE / FIXED) and guest ID photos: in Wayne E Solutions' Meta app → WhatsApp → Configuration set the callback URL to <code className="break-all">{saved.webhook_url}</code>, the verify token above, and subscribe to <b>messages</b>.</div>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="flex items-end gap-2">
          <Field label="Send test (booking confirmation template)"><input className="input" placeholder="Mobile number" value={testTo} onChange={(e) => setTestTo(e.target.value)} /></Field>
          <button className="btn-secondary" disabled={busy || !saved.ready || !testTo} onClick={() => run(() => api.post('/platform/whatsapp/test', { to: testTo }, P), 'Test message sent')}>Send test</button>
        </div>
        <button className="btn-primary" disabled={busy} onClick={save}>Save</button>
      </div>
      <WhatsAppTemplates path="/platform/whatsapp/templates" opts={P} disabled={!saved.ready || !saved.whatsapp_waba_id} />
    </div>
  );
}
