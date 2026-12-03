// ID documents of a guest: what arrived on the hotel's WhatsApp, what the desk uploaded, and a button to ask for them.
import { useEffect, useRef, useState } from 'react';
import { api, blobUrl, uploadFile } from '../lib/api.js';
import { useApi } from '../lib/hooks.js';
import { ago, label } from '../lib/format.js';
import { Empty, Field, Modal, useAction, DeleteDialog, useToast } from './ui.jsx';

export const DOC_TYPES = ['id_proof', 'aadhaar', 'passport', 'driving_licence', 'voter_id', 'pan', 'visa', 'other'];

/** Result of the automatic ID check, as a small coloured label. */
export function IdCheckBadge({ doc }) {
  const k = doc.id_check;
  const map = {
    ok: ['bg-emerald-50 text-emerald-700', 'ID verified'],
    pending: ['bg-ink-50 text-ink-500', 'Checking…'],
    not_id: ['bg-red-50 text-red-700', 'Not an ID'],
    override: ['bg-amber-50 text-amber-800', 'Not verified'],
    unchecked: ['bg-ink-50 text-ink-500', doc.mime_type === 'application/pdf' ? 'PDF · check by eye' : 'Not checked'],
  };
  if (!map[k]) return null;
  return <span title={doc.id_check_note || ''} className={`ml-2 rounded px-1.5 py-0.5 text-[11px] font-semibold ${map[k][0]}`}>{map[k][1]}</span>;
}

/** Opens one document in a modal (image or PDF). */
export function DocViewer({ doc, onClose }) {
  // The file is kept together with the document it belongs to. When the viewer closes, `doc` becomes null one
  // render before the effect clean-up runs; reading doc.mime_type then crashed the whole page (blank screen).
  const [shown, setShown] = useState(null); // { id, url }
  useEffect(() => {
    if (!doc) return undefined;
    let made;
    let live = true;
    blobUrl(`/guest-documents/${doc.id}/file`).then((u) => { made = u; if (live) setShown({ id: doc.id, url: u }); else URL.revokeObjectURL(u); })
      .catch(() => { if (live) setShown({ id: doc.id, url: null, failed: true }); });
    return () => { live = false; setShown(null); if (made) URL.revokeObjectURL(made); };
  }, [doc]);
  const file = doc && shown?.id === doc.id ? shown : null;
  return (
    <Modal open={!!doc} onClose={onClose} wide title={doc ? `${label(doc.doc_type)} · ${doc.guest_name || doc.from_phone || 'Unmatched'}` : ''}>
      {!doc ? null
        : file?.failed ? <div className="py-10 text-center text-red-600">This file could not be opened.</div>
          : !file?.url ? <div className="py-10 text-center text-ink-400">Loading…</div>
            : doc.mime_type === 'application/pdf' ? <iframe title={doc.file_name} src={file.url} className="h-[70vh] w-full rounded-lg" />
              : <img src={file.url} alt={doc.file_name} className="mx-auto max-h-[70vh] rounded-lg" />}
    </Modal>
  );
}

export default function GuestDocuments({ guestId, bookingId, canRequest = true }) {
  const { data, reload } = useApi(`/guests/${guestId}/documents`, { interval: 20000 });
  const [view, setView] = useState(null);
  const [up, setUp] = useState(null); // { file, doc_type, notId?: reason, reason }
  const [del, setDel] = useState(null);
  const [run, busy] = useAction();
  const toast = useToast();
  const toastSaved = () => toast('Document saved');
  const input = useRef(null);
  // An ID belongs to the person, so every document of the guest is shown (also ones saved on another booking of theirs).
  const docs = data || [];
  const save = (override) => run(async () => {
    const q = new URLSearchParams({ guest_id: guestId, doc_type: up.doc_type, filename: up.file.name });
    if (bookingId) q.set('booking_id', bookingId);
    if (override) { q.set('override', 'true'); q.set('reason', up.reason.trim()); }
    try {
      await uploadFile(`/guest-documents?${q}`, up.file);
    } catch (e) {
      // Not an ID: keep the dialog open and offer "Save anyway" with a reason.
      if (e.status === 422 && e.data?.details?.code === 'not_id') { setUp((u) => ({ ...u, notId: e.message, reason: '' })); return 'not_id'; }
      throw e;
    }
    setUp(null); reload();
    return 'saved';
  }).then((r) => { if (r === 'saved') toastSaved(); }).catch(() => {});
  return (
    <div className="card p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2>ID documents</h2>
        <div className="flex gap-2">
          {canRequest && <button className="btn-secondary btn-sm" disabled={busy}
            onClick={() => run(() => api.post(`/guests/${guestId}/request-documents`, bookingId ? { booking_id: Number(bookingId) } : {}), 'Asked the guest to send their ID on WhatsApp').catch(() => {})}>Ask on WhatsApp</button>}
          <button className="btn-secondary btn-sm" onClick={() => input.current?.click()}>Upload / scan</button>
          <input ref={input} type="file" hidden accept="image/*,application/pdf" capture="environment"
            onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) setUp({ file, doc_type: 'id_proof' }); }} />
        </div>
      </div>
      {!docs.length ? <Empty>No ID on file yet. Ask the guest to send it on WhatsApp, or scan it here.</Empty> : (
        <ul className="divide-y divide-ink-100">
          {docs.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <button className="text-left" onClick={() => setView(d)}>
                <span className="font-semibold hover:underline">{label(d.doc_type)}</span><IdCheckBadge doc={d} />
                <span className="block text-xs text-ink-500">{d.source === 'whatsapp' ? 'Received on WhatsApp' : 'Uploaded at desk'} · {ago(d.received_at)}{d.booking_ref ? ` · ${d.booking_ref}` : ''}</span>
              </button>
              <button className="btn-ghost btn-sm text-red-600" onClick={() => setDel(d)}>Delete</button>
            </li>
          ))}
        </ul>
      )}
      <DocViewer doc={view} onClose={() => setView(null)} />
      <DeleteDialog open={!!del} title="Delete this document?" message="The file is removed for good. This is written to the activity log."
        onClose={() => setDel(null)} onConfirm={() => run(async () => { await api.del(`/guest-documents/${del.id}`); setDel(null); reload(); }, 'Document deleted')} />
      <Modal open={!!up} onClose={() => setUp(null)} title={up?.notId ? 'This does not look like an ID' : 'Save document'}
        footer={<><button className="btn-secondary" onClick={() => setUp(null)}>Cancel</button>
          {up?.notId
            ? <button className="btn-danger" disabled={busy || (up.reason || '').trim().length < 3} onClick={() => save(true)}>Save anyway</button>
            : <button className="btn-primary" disabled={busy} onClick={() => save(false)}>{busy ? 'Checking ID…' : 'Save'}</button>}</>}>
        {up && <div className="space-y-3 text-sm"><p className="text-ink-600">{up.file.name} · {(up.file.size / 1024).toFixed(0)} KB</p>
          {up.notId ? <>
            <p className="rounded-lg bg-red-50 p-3 text-red-800">{up.notId} Upload a clear photo of the front of the guest's ID instead.</p>
            <Field label="Only if this really is the guest's ID (e.g. a blurry photo): why save it anyway?">
              <input className="input" autoFocus value={up.reason} onChange={(e) => setUp({ ...up, reason: e.target.value })} placeholder="e.g. Old paper ID, checked by eye" /></Field>
            <p className="text-xs text-ink-500">It is saved marked “Not verified”, and the reason is written to the activity log.</p>
          </> : <Field label="Document type"><select className="input" value={up.doc_type} onChange={(e) => setUp({ ...up, doc_type: e.target.value })}>
            {DOC_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}</select></Field>}
          {!up.notId && <p className="text-xs text-ink-500">The photo is checked automatically: it must show an ID (Aadhaar, PAN, passport, driving licence, voter ID or visa).</p>}</div>}
      </Modal>
    </div>
  );
}
