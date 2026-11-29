// Staff sign in with an email OR a mobile number (many Indian hotels have no email for the owner or staff).
import { one, many } from '../db.js';
import { badRequest, conflict } from './errors.js';

/** Last 10 digits of a mobile number — "+91 98123-45678" and "9812345678" are the same login. */
export const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);
export const isEmail = (s) => String(s || '').includes('@');
const PHONE_SQL = `right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10)`;

/** The user for a login id (email or mobile). Two active accounts on one number → ask for the email. */
export async function findLoginUser(login) {
  const id = String(login || '').trim().toLowerCase();
  if (isEmail(id)) return one('SELECT * FROM users WHERE lower(email) = $1', [id]);
  const key = phoneKey(id);
  if (key.length !== 10) return null;
  const rows = await many(`SELECT * FROM users WHERE ${PHONE_SQL} = $1 AND active ORDER BY id`, [key]);
  if (rows.length > 1) throw badRequest('More than one account uses this mobile number — sign in with your email instead');
  return rows[0] || null;
}

/** Check a new account's login details: needs an email or a 10-digit mobile, and neither may already be a login. */
export async function checkNewLogin({ email, phone }, db = { one }) {
  const e = email ? String(email).trim().toLowerCase() : null;
  const key = phone ? phoneKey(phone) : '';
  if (!e && key.length !== 10) throw badRequest('Give a login email or a 10-digit mobile number');
  if (e && !isEmail(e)) throw badRequest('Login email is not valid');
  if (e && (await db.one('SELECT id FROM users WHERE lower(email) = $1', [e]))) throw conflict('That email is already used by another login');
  if (!e && (await db.one(`SELECT id FROM users WHERE ${PHONE_SQL} = $1 AND active LIMIT 1`, [key]))) {
    throw conflict('That mobile number is already used by another login — add an email for this person');
  }
  return { email: e, phone: phone ? String(phone).trim() : null };
}
