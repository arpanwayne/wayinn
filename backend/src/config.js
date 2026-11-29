import 'dotenv/config';

const required = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${name}`);
  return v;
};

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 4000),
  databaseUrl: required('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/wayinn'),
  databaseSsl: process.env.DATABASE_SSL === 'true',
  jwtSecret: required('JWT_SECRET', process.env.NODE_ENV === 'production' ? undefined : 'dev-only-secret-change-me'),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '12h',
  guestJwtExpiresIn: process.env.GUEST_JWT_EXPIRES_IN || '24h',
  corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5173').split(',').map((s) => s.trim()),
  // The ONE public address of the app (no trailing slash). Every link that leaves the server — room QR codes,
  // WhatsApp/Razorpay webhooks, Google Hotels feed + landing page, booking page, channel-manager API — is
  // built from this. In production it must be the https domain, e.g. https://wayinn.wayneesolutions.com.
  publicAppUrl: normalizeUrl(process.env.PUBLIC_APP_URL || process.env.APP_URL || process.env.PUBLIC_URL || 'http://localhost:5173'),
};

function normalizeUrl(u) {
  return String(u).trim().replace(/\/+$/, '');
}

/** Problems with the public URL that break QR codes, webhooks and Google (empty list = fine). */
export function publicUrlProblems(url = config.publicAppUrl, env = config.env) {
  const out = [];
  let u;
  try { u = new URL(url); } catch { return [`PUBLIC_APP_URL "${url}" is not a valid URL`]; }
  if (env !== 'production') return out;
  if (u.protocol !== 'https:') out.push('PUBLIC_APP_URL must start with https:// (Meta webhooks and Google need https)');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname) || u.hostname.includes(':')) out.push('PUBLIC_APP_URL is a raw IP address — use the domain (e.g. https://wayinn.wayneesolutions.com)');
  if (['localhost', '127.0.0.1'].includes(u.hostname)) out.push('PUBLIC_APP_URL points to localhost');
  return out;
}

/** Absolute public link for a path, e.g. publicUrl('/g/abc') → https://wayinn.wayneesolutions.com/g/abc */
export const publicUrl = (path = '') => `${config.publicAppUrl}${path.startsWith('/') || !path ? path : `/${path}`}`;
