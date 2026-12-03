// Is this file really an ID document? Used for desk uploads and for photos guests send on WhatsApp.
//  1. The bytes must really be a JPG / PNG / WebP / PDF (the browser's or Meta's label is not trusted).
//  2. Photos are read with OCR (tesseract.js, runs on the server, nothing leaves it) and must contain the
//     words / number patterns printed on Indian IDs: Aadhaar, PAN, passport, driving licence, voter ID, visa.
//     A random photo, a social media post or a selfie has none of them and is refused.
// PDFs are only checked for being real PDFs: e-Aadhaar PDFs are password protected, so their text cannot be read.
// Set ID_CHECK=off in .env to switch the OCR part off (the file-type check always stays on).
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

/** The real type of a file from its first bytes, or null. */
export function sniffMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

// Strong signs: words or number formats that only appear on that kind of ID.
const STRONG = [
  ['aadhaar', [/aadh?aa?r/, /unique identification/, /\buidai\b/, /\benrol?ment\b/, /\b\d{4}\s\d{4}\s\d{4}\b/, /\bvid\s*:?\s*\d{4}/]],
  ['pan', [/income\s*tax/, /permanent account/, /\b[a-z]{5}\d{4}[a-z]\b/]],
  ['passport', [/passport/, /republic of india/, /p<ind/, /place of issue/, /\bnationality\b/]],
  ['driving_licence', [/driving\s*licen[cs]e/, /transport department/, /\b[a-z]{2}[- ]?\d{2}[- ]?(19|20)\d{2}\d{7}\b/, /\bcov\b|class of vehicle/]],
  ['voter_id', [/election commission/, /\belector/, /\bepic\b/]],
  ['visa', [/\bvisa\b/, /v<[a-z]{3}/]],
];
// Weak signs: found on most IDs, but also on other paper. Two or more of them together count as one strong sign.
const WEAK = [/government of india|govt\.? of india|भारत सरकार/, /\bd\.?o\.?b\b|date of birth|year of birth|birth/, /\bmale\b|\bfemale\b/,
  /father|husband|s\/o|d\/o|w\/o/, /\baddress\b/, /\bname\b/, /\bdate of issue|valid(ity)? (till|upto|up to)|expiry/, /\bsignature\b/];

/** Score OCR text. Returns { ok, doc_type, signs }. Exported for tests. */
export function scoreIdText(raw) {
  const t = String(raw || '').toLowerCase().replace(/[ \t]+/g, ' ');
  const hits = [];
  let best = null;
  let bestN = 0;
  for (const [type, res] of STRONG) {
    const n = res.filter((re) => re.test(t)).length;
    if (n) hits.push(`${type}:${n}`);
    if (n > bestN) { best = type; bestN = n; }
  }
  const weak = WEAK.filter((re) => re.test(t)).length;
  const score = bestN * 2 + weak;
  return { ok: score >= 3 || (bestN >= 1 && weak >= 1), doc_type: best || (score >= 3 ? 'id_proof' : null), signs: { strong: hits, weak, score } };
}

let workerP = null;
let queue = Promise.resolve();

async function getWorker() {
  if (!workerP) {
    workerP = (async () => {
      const { createWorker } = await import('tesseract.js');
      // English data ships with the app (npm package @tesseract.js-data/eng), so the server never downloads it.
      const langPath = path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0');
      return createWorker('eng', 1, { langPath, gzip: true, cachePath: path.join(process.cwd(), '.tesseract-cache') });
    })().catch((e) => { workerP = null; throw e; });
  }
  return workerP;
}

/** Stop the OCR worker (tests and shutdown). */
export async function stopIdCheck() {
  if (!workerP) return;
  const w = await workerP.catch(() => null);
  workerP = null;
  await w?.terminate();
}

async function ocr(png) {
  const w = await getWorker();
  const { data } = await w.recognize(png);
  return data.text || '';
}

/**
 * Check one file. Returns
 *   { status: 'ok', doc_type }          — reads like an ID (doc_type = what it looks like, or null if unclear)
 *   { status: 'not_id', reason }        — a photo with no ID text on it
 *   { status: 'bad_file', reason }      — not a real JPG / PNG / WebP / PDF
 *   { status: 'unchecked', reason }     — PDF, OCR switched off, or OCR failed (the file is still accepted)
 */
export async function checkIdDocument(buf, { ocrEnabled = process.env.ID_CHECK !== 'off' } = {}) {
  const mime = sniffMime(buf);
  if (!mime) return { status: 'bad_file', mime: null, reason: 'The file is not a real JPG, PNG, WebP or PDF' };
  if (mime === 'application/pdf') return { status: 'unchecked', mime, reason: 'PDF (not read automatically)' };
  if (!ocrEnabled) return { status: 'unchecked', mime, reason: 'ID check is switched off' };
  const job = queue.then(async () => {
    const sharp = (await import('sharp')).default;
    const base = sharp(buf, { failOn: 'none' }).rotate(); // apply the phone's EXIF rotation
    const meta = await base.metadata();
    if ((meta.width || 0) < 200 || (meta.height || 0) < 120) return { status: 'not_id', mime, reason: 'The picture is too small to be an ID' };
    const prep = (deg) => sharp(buf, { failOn: 'none' }).rotate().rotate(deg)
      .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: false }).grayscale().normalize().png().toBuffer();
    let last = null;
    // Photos taken sideways or upside down: try each turn until one reads like an ID.
    for (const deg of [0, 90, 270, 180]) {
      const r = scoreIdText(await ocr(await prep(deg)));
      if (r.ok) return { status: 'ok', mime, doc_type: r.doc_type, signs: r.signs };
      last = r;
    }
    return { status: 'not_id', mime, reason: 'No ID details (name, date of birth, ID number, issuing authority) could be read in this picture', signs: last?.signs };
  });
  queue = job.catch(() => null);
  try { return await job; } catch (e) {
    console.error('ID check failed:', e.message);
    return { status: 'unchecked', mime, reason: 'Could not run the ID check' };
  }
}
