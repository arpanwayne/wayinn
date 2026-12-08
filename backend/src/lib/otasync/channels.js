// The sites a hotel sells on, and how each one gets its price:
//   auto   → Wayinn sends the rate through the channel manager (MakeMyTrip, Goibibo, Booking.com, Agoda…)
//   manual → no channel manager: Wayinn lists each rate change to type into the site's extranet (lib/otasync/manual.js)
//   watch → the brand sets the price in its own partner app (OYO, Treebo). Wayinn cannot change it there;
//           Rate Guard watches the price on Google and WhatsApps the owner when it drops below the room's minimum.
import { one, many } from '../../db.js';
import { addDays } from '../dates.js';
import { queueToPhones } from '../notify.js';

// mode = the suggested mode with no channel manager yet: "manual" (Wayinn lists the rate to type in the extranet).
const MMT_EXTRANET = 'https://in.goibibo.com/accounts/login/?next=/extranet/'; // InGo-MMT: MakeMyTrip + Goibibo
export const KNOWN_CHANNELS = [
  { channel: 'makemytrip', name: 'MakeMyTrip', mode: 'manual', extranet_url: MMT_EXTRANET },
  { channel: 'goibibo', name: 'Goibibo', mode: 'manual', extranet_url: MMT_EXTRANET },
  { channel: 'booking_com', name: 'Booking.com', mode: 'manual', extranet_url: 'https://admin.booking.com' },
  { channel: 'agoda', name: 'Agoda', mode: 'manual', extranet_url: 'https://ycs.agoda.com' },
  { channel: 'expedia', name: 'Expedia', mode: 'manual', extranet_url: 'https://apps.expediapartnercentral.com' },
  { channel: 'airbnb', name: 'Airbnb', mode: 'manual', extranet_url: 'https://www.airbnb.com/hosting' },
  { channel: 'cleartrip', name: 'Cleartrip', mode: 'manual', extranet_url: null },
  { channel: 'yatra', name: 'Yatra', mode: 'manual', extranet_url: null },
  { channel: 'easemytrip', name: 'EaseMyTrip', mode: 'manual', extranet_url: null },
  { channel: 'oyo', name: 'OYO', mode: 'watch', extranet_url: null },
  { channel: 'treebo', name: 'Treebo', mode: 'watch', extranet_url: null },
];
/** Brands that always set the hotel's price themselves: they can only be watched. */
export const WATCH_ONLY = ['oyo', 'treebo'];

export async function listChannels(hotelId) {
  return many(`SELECT channel, name, mode, extranet_url, updated_at FROM ota_channels WHERE hotel_id = $1 ORDER BY mode, name`, [hotelId]);
}

/** Replace the hotel's channel list. OYO and Treebo are always "watch". */
export async function saveChannels(db, hotelId, list) {
  await db.query('DELETE FROM ota_channels WHERE hotel_id = $1', [hotelId]);
  for (const c of list) {
    const mode = WATCH_ONLY.includes(c.channel) ? 'watch' : c.mode;
    await db.query(`INSERT INTO ota_channels (hotel_id, channel, name, mode, extranet_url) VALUES ($1,$2,$3,$4,$5)`,
      [hotelId, c.channel, c.name, mode, c.extranet_url || null]);
  }
}

const inr = (p) => `Rs. ${Math.round(Number(p) / 100).toLocaleString('en-IN')}`;

/**
 * After a price check: is a watched site selling below the hotel's lowest room minimum (Rate Guard floor)?
 * One WhatsApp per site and date; told again only if the price drops further. Returns the alerts queued.
 */
export async function checkWatched(hotel, cfg, stayDate) {
  const watched = await many(`SELECT channel, name FROM ota_channels WHERE hotel_id = $1 AND mode = 'watch'`, [hotel.id]);
  if (!watched.length) return [];
  const floor = await one(`SELECT min(floor_paise)::bigint AS floor FROM rate_guard_rooms WHERE hotel_id = $1 AND enabled`, [hotel.id]);
  if (!floor?.floor) return [];
  const prices = await many(
    `SELECT ota, min(pretax_paise)::bigint AS pretax FROM rate_observations
      WHERE hotel_id = $1 AND stay_date = $2 AND NOT official AND ota = ANY($3::text[]) AND observed_at > now() - interval '26 hours'
      GROUP BY ota`, [hotel.id, stayDate, watched.map((w) => w.channel)]);
  const out = [];
  for (const p of prices) {
    if (Number(p.pretax) >= Number(floor.floor)) continue;
    const prev = await one(`SELECT rate_paise FROM ota_watch_alerts WHERE hotel_id = $1 AND channel = $2 AND stay_date = $3`, [hotel.id, p.ota, stayDate]);
    if (prev && Number(prev.rate_paise) <= Number(p.pretax)) continue;
    await one(
      `INSERT INTO ota_watch_alerts (hotel_id, channel, stay_date, rate_paise, floor_paise) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (hotel_id, channel, stay_date) DO UPDATE SET rate_paise = EXCLUDED.rate_paise, floor_paise = EXCLUDED.floor_paise, alerted_at = now()
       RETURNING channel`, [hotel.id, p.ota, stayDate, p.pretax, floor.floor]);
    const name = watched.find((w) => w.channel === p.ota)?.name || p.ota;
    if (cfg.alert_phones?.length) {
      await queueToPhones(hotel.id, cfg.alert_phones, 'ota_watch_low', { hotel: hotel.name, channel: name, rate: inr(p.pretax), date: stayDate, floor: inr(floor.floor) });
    }
    out.push({ channel: p.ota, name, stay_date: stayDate, pretax_paise: Number(p.pretax), floor_paise: Number(floor.floor) });
  }
  return out;
}

/** Latest price per site for the next `days` days (pre-tax, cheapest room), for the channels overview. */
export async function recentPrices(hotelId, from, days = 7) {
  return many(
    `SELECT ota, stay_date::text AS stay_date, min(pretax_paise)::bigint AS pretax_paise, max(observed_at) AS seen
       FROM rate_observations WHERE hotel_id = $1 AND stay_date >= $2 AND stay_date < $3 AND NOT official AND observed_at > now() - interval '26 hours'
      GROUP BY ota, stay_date ORDER BY stay_date`, [hotelId, from, addDays(from, days)]);
}
