// Channex (white-label channel manager) API client. Wayne E Solutions has one Channex account; every Wayinn hotel
// is one Channex "property". Channex in turn is connected to MakeMyTrip, Goibibo, Booking.com, Agoda, Expedia…
// through their official APIs, so one call from us updates every OTA the hotel has connected there.
//
//   CHANNEX_API_KEY   the account's API key (sent as the `user-api-key` header). Without it nothing is sent.
//   CHANNEX_API_BASE  default: the staging (test) server. Set the production base for real hotels.
//
// Docs: https://docs.channex.io (ARI: /restrictions, /availability; bookings: /booking_revisions/feed + /ack).

export const STAGING_BASE = 'https://staging.channex.io/api/v1';
export const apiKey = () => process.env.CHANNEX_API_KEY || null;
export const apiBase = () => (process.env.CHANNEX_API_BASE || STAGING_BASE).replace(/\/$/, '');
export const isStaging = () => apiBase() === STAGING_BASE;

export class ChannexError extends Error {
  constructor(message, { status = null, retry = true } = {}) {
    super(message);
    this.status = status;
    this.retry = retry;
  }
}

/** Rupees with 2 decimals, as a string ("2949.00"): never ambiguous between rupees and paise. */
export const money = (paise) => (Number(paise) / 100).toFixed(2);
/** "2949.50" → 294950 paise. */
export const toPaise = (v) => {
  const n = Number(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

async function call(method, path, body, fetchImpl = fetch) {
  const key = apiKey();
  if (!key) throw new ChannexError('CHANNEX_API_KEY is not set', { retry: false });
  let res;
  try {
    res = await fetchImpl(`${apiBase()}${path}`, {
      method,
      headers: { 'user-api-key': key, 'content-type': 'application/json', accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new ChannexError(`Channel manager not reachable: ${e.message}`);
  }
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const title = data?.errors?.title || data?.errors?.code || text.slice(0, 200);
    if (res.status === 401 || res.status === 403) throw new ChannexError(`Channel manager rejected the API key (${res.status})`, { status: res.status, retry: false });
    if (res.status === 429) throw new ChannexError('Channel manager says too many requests; will retry', { status: 429 });
    throw new ChannexError(`Channel manager error ${res.status}: ${title}`.slice(0, 500), { status: res.status, retry: res.status >= 500 });
  }
  return data || {};
}

/** Channex answers 200 even when some values were refused; they are listed in meta.warnings. */
const warningsOf = (data) => (Array.isArray(data?.meta?.warnings) ? data.meta.warnings : []);
const warningText = (w) => {
  if (typeof w === 'string') return w;
  const errs = w?.errors ? Object.entries(w.errors).map(([k, v]) => `${k}: ${[].concat(v).join(', ')}`).join('; ') : '';
  return errs || JSON.stringify(w).slice(0, 200);
};

/**
 * Rates and restrictions. values: [{ property_id, rate_plan_id, date_from, date_to, rate?, min_stay_arrival?, stop_sell? }]
 * Returns { warnings: [text] }.
 */
export async function pushRestrictions(values, fetchImpl) {
  const data = await call('POST', '/restrictions', { values }, fetchImpl);
  return { warnings: warningsOf(data).map(warningText) };
}

/** Rooms left to sell. values: [{ property_id, room_type_id, date_from, date_to, availability }] */
export async function pushAvailability(values, fetchImpl) {
  const data = await call('POST', '/availability', { values }, fetchImpl);
  return { warnings: warningsOf(data).map(warningText) };
}

/** The property's room types and rate plans, to map Wayinn room types to them. */
export async function propertyCatalog(propertyId, fetchImpl) {
  const q = `filter[property_id]=${encodeURIComponent(propertyId)}&pagination[limit]=100`;
  const rooms = await call('GET', `/room_types?${q}`, undefined, fetchImpl);
  const plans = await call('GET', `/rate_plans?${q}`, undefined, fetchImpl);
  return {
    room_types: (rooms.data || []).map((x) => ({ id: x.id, title: x.attributes?.title || x.id })),
    rate_plans: (plans.data || []).map((x) => ({
      id: x.id, title: x.attributes?.title || x.id,
      room_type_id: x.attributes?.room_type_id || x.relationships?.room_type?.data?.id || null,
    })),
  };
}

/** Booking revisions not yet acknowledged, oldest first. */
export async function bookingFeed(propertyId, fetchImpl) {
  const data = await call('GET', `/booking_revisions/feed?filter[property_id]=${encodeURIComponent(propertyId)}&order[inserted_at]=asc`, undefined, fetchImpl);
  return (data.data || []).map((x) => ({ id: x.id, ...(x.attributes || {}) }));
}

/** Tell Channex the revision is saved in Wayinn (it then drops out of the feed). */
export async function ackRevision(id, fetchImpl) {
  await call('POST', `/booking_revisions/${encodeURIComponent(id)}/ack`, undefined, fetchImpl);
}
