// Rates → OTA sync: one rate in Wayinn goes to every OTA through the channel manager; OTA bookings come back.
// OYO / Treebo set the hotel's price in their own apps, so they are "watch only": Rate Guard watches their price
// and WhatsApps the owner when it falls below the room's minimum.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApi } from '../lib/hooks.js';
import { api } from '../lib/api.js';
import { fmtDate, fmtDateTime, ago, label } from '../lib/format.js';
import { Loading, Badge, Empty, Stat, ErrorBox, Modal, useAction } from '../components/ui.jsx';

const inr = (p) => (p === null || p === undefined ? '—' : `₹${Math.round(Number(p) / 100).toLocaleString('en-IN')}`);
const MODE = {
  auto: { text: 'Auto update', hint: 'The channel manager sends your rate here (needs the channel manager link)' },
  manual: { text: 'Update by hand', hint: 'Free. Wayinn lists each rate change; you type it in this site\'s extranet' },
  watch: { text: 'Watch only', hint: 'The brand sets this price in its own app. Wayinn watches it and alerts you.' },
};
const IMPORT_STATUS = { imported: 'Saved', needs_attention: 'Needs attention', waiting: 'Waiting' };
const LOG_KIND = { rates: 'Rates, min stay, stop-sell', availability: 'Rooms left', bookings: 'OTA bookings', test: 'Test' };

export default function OtaSync() {
  const { data, error, reload } = useApi('/ota-sync');
  const [channels, setChannels] = useState(null);
  const [link, setLink] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [preview, setPreview] = useState(null);
  const [run, busy] = useAction();

  useEffect(() => {
    if (!data) return;
    setChannels(data.channels.map((c) => ({ channel: c.channel, name: c.name, mode: c.mode, extranet_url: c.extranet_url || null })));
    setLink({
      enabled: data.sync.enabled, push_availability: data.sync.push_availability, import_bookings: data.sync.import_bookings,
      rooms: data.mapping.map((m) => ({ room_type_id: m.room_type_id, name: m.name, cm_room_type_id: m.cm_room_type_id || '', cm_rate_plan_id: m.cm_rate_plan_id || '' })),
    });
  }, [data]);

  if (error) return <ErrorBox error={error} />;
  if (!data || !channels || !link) return <Loading />;
  const s = data.sync;
  const watchOnly = (k) => data.watch_only.includes(k);
  const pricesFor = (k) => data.prices.filter((p) => p.ota === k);
  const cheapest = (k) => {
    const list = pricesFor(k);
    return list.length ? list.reduce((a, p) => (Number(p.pretax_paise) < Number(a.pretax_paise) ? p : a)) : null;
  };
  const addable = data.known_channels.filter((k) => !channels.some((c) => c.channel === k.channel));

  const saveChannels = () => run(async () => { await api.put('/ota-sync/channels', channels); reload(); }, 'Sites saved');
  const saveLink = () => run(async () => {
    await api.put('/ota-sync', { enabled: link.enabled, push_availability: link.push_availability, import_bookings: link.import_bookings });
    await api.put('/ota-sync/rooms', link.rooms.map((r) => ({ room_type_id: r.room_type_id, cm_room_type_id: r.cm_room_type_id || null, cm_rate_plan_id: r.cm_rate_plan_id || null })));
    reload();
  }, 'Saved');
  const loadCatalog = () => run(async () => setCatalog(await api.get('/ota-sync/catalog')));
  const sendNow = (force = false) => run(async () => { const r = await api.post('/ota-sync/sync', { force }); reload(); return r; }, 'Sent to the OTAs');
  const pollNow = () => run(async () => { const r = await api.post('/ota-sync/bookings/poll', {}); reload(); return r; }, 'OTA bookings checked');
  const showPreview = () => run(async () => setPreview(await api.post('/ota-sync/preview', {})));
  const done = (body) => run(async () => { await api.post('/ota-sync/todo/done', body); reload(); }, 'Marked done');
  const copy = (text) => { try { navigator.clipboard.writeText(text); } catch { /* clipboard blocked */ } };
  const todoBySite = data.todo.reduce((m, t) => { (m[t.channel] = m[t.channel] || []).push(t); return m; }, {});
  const setRoom = (i, p) => setLink({ ...link, rooms: link.rooms.map((r, n) => (n === i ? { ...r, ...p } : r)) });

  return (
    <div className="space-y-5">
      {!data.addon && <div className="card p-4 text-sm text-ink-600">OTA sync comes with the Rate Guard add-on. Ask Wayne E Solutions to switch it on.</div>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {data.channels.some((c) => c.mode === 'auto') || !data.channels.some((c) => c.mode === 'manual')
          ? <Stat label="Sending to OTAs" value={data.blocked ? 'No' : 'Yes'} sub={data.blocked || 'A rate change reaches every connected OTA within a minute'} tone={data.blocked ? 'default' : 'good'} />
          : <Stat label="Sending to OTAs" value="By hand" sub={data.todo.length ? `${data.todo.length} rate updates to type in (below)` : 'All sites match Wayinn'} tone={data.todo.length ? 'bad' : 'good'} />}
        <Stat label="Last sent" value={s.last_sync_at ? ago(s.last_sync_at) : '—'} sub={s.last_error ? `Error: ${s.last_error}` : `${data.sent.nights} room-nights sent`} tone={s.last_error ? 'bad' : 'default'} />
        <Stat label="OTA bookings checked" value={s.last_booking_poll_at ? ago(s.last_booking_poll_at) : '—'} sub={s.import_bookings ? 'New OTA bookings come into Wayinn every minute' : 'Not fetched'} />
        <Stat label="Need attention" value={data.imports.filter((i) => i.status !== 'imported').length} sub="OTA bookings to check by hand" tone={data.imports.some((i) => i.status === 'needs_attention') ? 'bad' : 'default'} />
      </div>
      {data.staging && data.api_key_set && <div className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-600">Test mode: the channel manager is the test (staging) server. Real OTAs do not get these rates.</div>}

      {data.todo.length > 0 && (
        <div className="card border-2 border-amber-300">
          <div className="border-b border-ink-100 px-4 py-3">
            <h2>Rate updates to do ({data.todo.length})</h2>
            <p className="text-xs text-ink-500">Your rates changed in Wayinn. Open each site, type the new rate (before GST, as in your rate calendar), then tick Done. Log in on the site yourself; Wayinn never needs your OTA password.</p>
          </div>
          {Object.entries(todoBySite).map(([site, list]) => (
            <div key={site} className="border-b border-ink-100 last:border-0">
              <div className="flex flex-wrap items-center gap-2 bg-ink-50 px-4 py-2">
                <b>{list[0].channel_name}</b>
                {list[0].extranet_url && <a className="btn-secondary btn-sm" href={list[0].extranet_url} target="_blank" rel="noopener noreferrer">Open {list[0].channel_name} extranet ↗</a>}
                <button className="btn-secondary btn-sm ml-auto" disabled={busy} onClick={() => done({ channel: site })}>All done on {list[0].channel_name}</button>
              </div>
              <table className="table">
                <tbody>{list.map((t) => {
                  const rate = String(Math.round(Number(t.rate_paise) / 100));
                  return (
                    <tr key={t.id}>
                      <td className="font-semibold">{t.room_name}</td>
                      <td>{t.date_from === t.date_to ? fmtDate(t.date_from) : `${fmtDate(t.date_from)} – ${fmtDate(t.date_to)}`}</td>
                      <td>{t.stop_sell ? <span className="font-semibold text-red-600">Close (stop-sell)</span> : (
                        <span className="flex items-center gap-2"><span className="font-semibold tabular-nums">{inr(t.rate_paise)}</span>
                          <button className="btn-secondary btn-sm" onClick={() => copy(rate)} title="Copy the amount">Copy {rate}</button></span>
                      )}{!t.stop_sell && t.min_stay > 1 && <div className="text-[11px] text-ink-500">Minimum stay {t.min_stay} nights</div>}</td>
                      <td className="text-right"><button className="btn-primary btn-sm" disabled={busy} onClick={() => done({ ids: [Number(t.id)] })}>Done</button></td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-100 px-4 py-3">
          <div>
            <h2>Where you sell</h2>
            <p className="text-xs text-ink-500">Change a rate once in the rate calendar (or approve a Rate Guard suggestion). "Auto update" sites get it by themselves; "Update by hand" sites show up above as a to-do.</p>
          </div>
          {!data.channels_saved && <Badge status="pending">Suggested list, not saved yet</Badge>}
        </div>
        <table className="table">
          <thead><tr><th>Site</th><th>How the price is set</th><th className="text-right">Lowest price seen (next 7 days)</th><th /></tr></thead>
          <tbody>{channels.map((c, i) => {
            const low = cheapest(c.channel);
            return (
              <tr key={c.channel}>
                <td className="font-semibold">{c.name}</td>
                <td>
                  {watchOnly(c.channel) ? <span title={MODE.watch.hint}><Badge status="pending">{MODE.watch.text}</Badge></span> : (
                    <select className="input py-1" value={c.mode} onChange={(e) => setChannels(channels.map((x, n) => (n === i ? { ...x, mode: e.target.value } : x)))}>
                      <option value="manual">{MODE.manual.text}</option><option value="auto">{MODE.auto.text}</option><option value="watch">{MODE.watch.text}</option>
                    </select>
                  )}
                  <div className="mt-1 text-[11px] text-ink-500">{MODE[watchOnly(c.channel) ? 'watch' : c.mode].hint}</div>
                  {c.mode === 'manual' && (
                    <input className="input mt-1 py-1 text-xs" placeholder="Extranet link (https://…)" value={c.extranet_url || ''}
                      onChange={(e) => setChannels(channels.map((x, n) => (n === i ? { ...x, extranet_url: e.target.value || null } : x)))} />
                  )}
                </td>
                <td className="text-right tabular-nums">{low ? <><span className="font-semibold">{inr(low.pretax_paise)}</span><div className="text-[11px] text-ink-500">{fmtDate(low.stay_date)} · before GST</div></> : <span className="text-ink-300">No data</span>}</td>
                <td className="text-right"><button className="btn-secondary btn-sm" onClick={() => setChannels(channels.filter((_, n) => n !== i))}>Remove</button></td>
              </tr>
            );
          })}</tbody>
        </table>
        <div className="flex flex-wrap items-center gap-3 border-t border-ink-100 px-4 py-3">
          {addable.length > 0 && (
            <select className="input w-auto" value="" onChange={(e) => {
              const k = data.known_channels.find((x) => x.channel === e.target.value);
              if (k) setChannels([...channels, { channel: k.channel, name: k.name, mode: k.mode, extranet_url: k.extranet_url || null }]);
            }}>
              <option value="">+ Add a site…</option>
              {addable.map((k) => <option key={k.channel} value={k.channel}>{k.name}</option>)}
            </select>
          )}
          <button className="btn-primary" disabled={busy} onClick={saveChannels}>Save sites</button>
          <span className="text-xs text-ink-500">Prices come from Rate Guard's checks on Google. An "Auto update" site must also be connected in the channel manager by Wayne E Solutions.</span>
        </div>
      </div>

      {data.watch_alerts.length > 0 && (
        <div className="card">
          <h2 className="border-b border-ink-100 px-4 py-3">Watch-only sites below your minimum</h2>
          <table className="table">
            <thead><tr><th>Date</th><th>Site</th><th className="text-right">Price seen</th><th className="text-right">Your minimum</th><th className="text-right">Told you</th></tr></thead>
            <tbody>{data.watch_alerts.map((a) => (
              <tr key={`${a.channel}${a.stay_date}`}><td>{fmtDate(a.stay_date)}</td><td>{channels.find((c) => c.channel === a.channel)?.name || label(a.channel)}</td>
                <td className="text-right font-semibold tabular-nums text-red-600">{inr(a.rate_paise)}</td><td className="text-right tabular-nums">{inr(a.floor_paise)}</td><td className="text-right">{ago(a.alerted_at)}</td></tr>
            ))}</tbody>
          </table>
          <p className="px-4 pb-3 text-xs text-ink-500">Raise the price in that brand's partner app (for example OYO OS). Minimums are set per room in Rate Guard.</p>
        </div>
      )}

      <div className="card space-y-3 p-4">
        <h2>Channel manager link</h2>
        <p className="text-xs text-ink-500">Set up by Wayne E Solutions. Each Wayinn room type is linked to its room type and rate plan in the channel manager; only linked rooms are sent.</p>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-ink-500">Property ID:</span>
          {s.property_id ? <code className="text-xs">{s.property_id}</code> : <span className="text-amber-600">Not linked yet. Wayne E Solutions links it from the Platform.</span>}
          <button className="btn-secondary btn-sm" disabled={busy || !s.property_id} onClick={loadCatalog}>Load rooms from channel manager</button>
        </div>
        <table className="table">
          <thead><tr><th>Wayinn room type</th><th>Channel manager room type</th><th>Rate plan</th></tr></thead>
          <tbody>{link.rooms.map((r, i) => (
            <tr key={r.room_type_id}>
              <td className="font-semibold">{r.name}</td>
              <td>{catalog ? (
                <select className="input py-1" value={r.cm_room_type_id} onChange={(e) => setRoom(i, { cm_room_type_id: e.target.value, cm_rate_plan_id: '' })}>
                  <option value="">Not linked</option>{catalog.room_types.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
                </select>) : <input className="input py-1 font-mono text-xs" value={r.cm_room_type_id} onChange={(e) => setRoom(i, { cm_room_type_id: e.target.value })} placeholder="Not linked" />}
              </td>
              <td>{catalog ? (
                <select className="input py-1" value={r.cm_rate_plan_id} onChange={(e) => setRoom(i, { cm_rate_plan_id: e.target.value })}>
                  <option value="">Not linked</option>
                  {catalog.rate_plans.filter((p) => !p.room_type_id || p.room_type_id === r.cm_room_type_id).map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                </select>) : <input className="input py-1 font-mono text-xs" value={r.cm_rate_plan_id} onChange={(e) => setRoom(i, { cm_rate_plan_id: e.target.value })} placeholder="Not linked" />}
              </td>
            </tr>
          ))}</tbody>
        </table>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={link.import_bookings} onChange={(e) => setLink({ ...link, import_bookings: e.target.checked, push_availability: e.target.checked ? link.push_availability : false })} /> Bring OTA bookings into Wayinn</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={link.push_availability} disabled={!link.import_bookings} onChange={(e) => setLink({ ...link, push_availability: e.target.checked })} /> Send rooms left (closes a room type on every OTA when it is sold out)</label>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-ink-100 pt-3">
          <label className="flex items-center gap-2 text-sm font-semibold"><input type="checkbox" checked={link.enabled} onChange={(e) => setLink({ ...link, enabled: e.target.checked })} /> Send my rates to the OTAs</label>
          <button className="btn-primary" disabled={busy} onClick={saveLink}>Save</button>
          <button className="btn-secondary" disabled={busy} onClick={showPreview}>What would be sent</button>
          <button className="btn-secondary" disabled={busy || !!data.blocked} onClick={() => sendNow(false)}>Send changes now</button>
          <button className="btn-secondary" disabled={busy || !!data.blocked || !s.import_bookings} onClick={pollNow}>Check OTA bookings now</button>
        </div>
      </div>

      <div className="card">
        <h2 className="border-b border-ink-100 px-4 py-3">Bookings from the OTAs</h2>
        {data.imports.length === 0 ? <Empty>No OTA bookings yet.</Empty> : (
          <table className="table">
            <thead><tr><th>When</th><th>Site</th><th>OTA booking</th><th>What</th><th>Wayinn booking</th><th>Result</th></tr></thead>
            <tbody>{data.imports.map((i) => (
              <tr key={i.revision_id}>
                <td>{fmtDateTime(i.updated_at)}</td><td>{i.ota || '—'}</td><td className="font-mono text-xs">{i.ota_code || '—'}</td><td>{label(i.action)}</td>
                <td>{i.booking_id ? <Link className="font-semibold text-night-900 underline" to={`/bookings/${i.booking_id}`}>{i.booking_ref}</Link> : '—'}</td>
                <td><Badge status={i.status === 'imported' ? 'sent' : i.status === 'waiting' ? 'pending' : 'failed'}>{IMPORT_STATUS[i.status]}</Badge>
                  {i.note && <div className="mt-1 text-[11px] text-ink-500">{i.note}</div>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </div>

      {data.logs.length > 0 && (
        <div className="card">
          <h2 className="border-b border-ink-100 px-4 py-3">Messages to the channel manager</h2>
          <table className="table">
            <thead><tr><th>When</th><th>What</th><th>Items</th><th>Result</th></tr></thead>
            <tbody>{data.logs.map((l) => (
              <tr key={l.id}><td>{fmtDateTime(l.created_at)}</td><td>{LOG_KIND[l.kind] || l.kind}</td><td>{l.items}</td>
                <td>{l.status === 'failed' ? <span className="text-red-600">{l.error}</span> : <Badge status={l.status === 'sent' ? 'sent' : 'skipped'}>{label(l.status)}</Badge>}
                  {l.status !== 'failed' && l.error && <div className="text-[11px] text-ink-500">{l.error}</div>}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}

      {preview && (
        <Modal open title="What would be sent now" onClose={() => setPreview(null)}>
          <div className="space-y-2 text-sm">
            {preview.blocked && <p className="text-ink-500">Not sending yet: {preview.blocked}</p>}
            <p>Rates, minimum stay, stop-sell: <b>{preview.rates.nights}</b> room-nights in <b>{preview.rates.items}</b> date ranges.</p>
            <p>Rooms left: <b>{preview.availability.nights}</b> room-nights in <b>{preview.availability.items}</b> date ranges.</p>
            <p className="text-xs text-ink-500">Only rooms linked to the channel manager are counted. Rates are sent before GST, as in your rate calendar.</p>
          </div>
        </Modal>
      )}
    </div>
  );
}
