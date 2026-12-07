// Kitchen timings: set in Setup → Hotel & tax. Guests can order food from the room QR only while the
// kitchen is open. Staff (POS, front desk) can still take orders at any time.
import { hotelClock } from './owner.js';

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** The hotel's kitchen timings, or null when none are set (open all day). */
export function kitchenHours(settings) {
  const k = settings?.kitchen_hours;
  if (!k || !/^\d{2}:\d{2}$/.test(k.open || '') || !/^\d{2}:\d{2}$/.test(k.close || '') || k.open === k.close) return null;
  return { open: k.open, close: k.close };
}

/** Is the kitchen open now? Works for late-night timings that cross midnight (e.g. 18:00 to 02:00). */
export function kitchenStatus(hotel, now = new Date()) {
  const k = kitchenHours(hotel.settings);
  if (!k) return { open: true, open_time: null, close_time: null };
  const cur = toMin(hotelClock(hotel.timezone, now));
  const o = toMin(k.open); const c = toMin(k.close);
  const open = o < c ? cur >= o && cur < c : cur >= o || cur < c;
  return { open, open_time: k.open, close_time: k.close };
}

export const kitchenClosedMessage = (s) => `The kitchen is closed now. Room service is from ${s.open_time} to ${s.close_time}.`;
