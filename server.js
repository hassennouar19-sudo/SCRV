'use strict';
/* S.C.R.V backend — PostgreSQL edition.
   Run:  DATABASE_URL=postgres://user:pass@localhost:5432/scrv ADMIN_TOKEN=your-secret node server.js   (Node 18+) */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), util = require('util');
const { pool, tx, migrate } = require('./db');
const payments = require('./payments');
const sms = require('./sms');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC = path.join(__dirname, 'public');
// Default: every new subscription waits for an admin to validate it ("Valider"), and the code is shown only then.
// AUTO_ACTIVATE=true: subscriptions paid by Baridi Mob / confirmed card payments become active without validation.
const AUTO_ACTIVATE = (process.env.AUTO_ACTIVATE || 'false') === 'true';
const APP_TZ = process.env.APP_TZ || 'Africa/Algiers';                   // defines "today" in stats and in the driver list
// Number of reverse proxies in front of the app (TRUST_PROXY=true means 1). Only then is X-Forwarded-For used.
const PROXY_HOPS = process.env.TRUST_PROXY === 'true' ? 1 : Math.max(0, parseInt(process.env.TRUST_PROXY, 10) || 0);
let ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) {
  ADMIN_TOKEN = crypto.randomBytes(16).toString('hex');
  console.log('[scrv] ADMIN_TOKEN not set. Temporary token for this run:', ADMIN_TOKEN);
}
// Signs driver sessions. Separate from ADMIN_TOKEN so rotating one does not affect the other.
// If unset, a random secret is generated once and kept in the settings table (survives restarts).
let SESSION_SECRET = process.env.SESSION_SECRET || null;
// Address customers use to reach the app; used for the payment return URL (and the Chargily webhook, which needs https)
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
let SMS = sms.load();                 // SMS gateway (see sms.js): .env first, then the settings saved in the admin panel (reloadSms)
let SMS_SITE = '';                    // site address written in the SMS, set in the admin panel (else PUBLIC_URL)
let PAY = payments.load();          // online card payment provider (see payments.js)
// version of this server program; the admin and intervenant pages compare it with their own and warn when the server
// was not restarted after an update (the pages are read from disk at each visit, the program only when it starts)
const APP_VERSION = '2.14.38';
const FB_MAX = 10;                    // feedback scale 1..FB_MAX (database accepts up to 10)

/* ---- Business rules (the server is the source of truth for prices) ---- */
// Subscription formulas (DZD). f1 = breakdown service only, f2 = + spare parts at purchase price,
// f3 = + parts at purchase price + towing to the motorway exit. d = daily, w = weekly, m = monthly.
const PACKS = {
  f1d: { amount: 150, days: 1 }, f1w: { amount: 750, days: 7 },  f1m: { amount: 3000, days: 30 },
  f2d: { amount: 200, days: 1 }, f2w: { amount: 1000, days: 7 }, f2m: { amount: 4000, days: 30 },
  f3d: { amount: 250, days: 1 }, f3w: { amount: 1250, days: 7 }, f3m: { amount: 5000, days: 30 }
};
// Old packs (d1, d2, d3, d7, m1) can no longer be bought; subscribers who have one keep it (breakdown service only).
const formulaOf = pack => (/^f\d+[dwm]$/.test(pack || '') ? Number((pack.match(/^f(\d+)/)||[])[1]) : pack ? 1 : null);
const INTERVENTION_FEE = 2000;        // fallback if pricing table has no match
const VEHICLES = ['car', 'suv', 'van', 'truck', 'bus'];

// Load non-subscriber intervention fee from pricing table (falls back to INTERVENTION_FEE)
async function getInterventionFee(vt, fault) {
  // New customer requests use car/suv/van/truck. Keep compatibility with older
  // databases whose truck row was stored under the legacy key 'camion'.
  const { rows: specific } = await pool.query(
    'SELECT amount FROM non_subscriber_fault_pricing WHERE vt=$1 AND fault=$2', [vt, fault]
  );
  if (specific.length) return Number(specific[0].amount);
  const keys = vt === 'truck' ? ['truck', 'camion'] : [vt];
  const { rows } = await pool.query(
    'SELECT amount FROM pricing WHERE vt = ANY($1::text[]) AND subscriber = false AND days = 1 ORDER BY CASE WHEN vt = $2 THEN 0 ELSE 1 END LIMIT 1',
    [keys, vt]
  );
  return rows.length ? Number(rows[0].amount) : INTERVENTION_FEE;
}
const FAULTS = ['flat', 'batt', 'fuel', 'mech', 'elec', 'tow', 'other'];
const SUB_PM = ['baridi', 'dahabia', 'cib'];
const REQ_PM = ['cash', ...SUB_PM];
const REQ_STATUS = ['new', 'assigned', 'enroute', 'arrived', 'done', 'cancelled'];
const PAY_STATUS = ['pending', 'paid', 'failed'];
// transfer / card payments are proven by a photo or PDF sent by the customer, then confirmed by an admin
const PROOF_PM = ['baridi', 'dahabia', 'cib'];
const PROOF_MAX = 6 * 1024 * 1024, PROOF_PER_ITEM = 5;
// account details shown to the customer (set them in .env)
// company details (report header and footer, terms of use): edited in the admin panel; .env gives the starting values
const COMPANY_MAX = { tagline: 120, nameAr: 120, address: 200, phone: 60, email: 100, rc: 60, nif: 60 };
const COMPANY_ENV = { address: process.env.COMPANY_ADDRESS || '', phone: process.env.COMPANY_PHONE || '', email: process.env.COMPANY_EMAIL || '' };
let branding = { at: null, value: {} };   // images are reloaded only after a new upload
async function getBranding() {
  const row = (await pool.query("SELECT updated_at::text AS at FROM app_settings WHERE key = 'company_branding'")).rows[0];
  if (row && row.at !== branding.at)
    branding = { at: row.at, value: (await pool.query("SELECT value FROM app_settings WHERE key = 'company_branding'")).rows[0].value };
  return row ? branding.value : {};
}
async function getCompany() {
  const row = (await pool.query("SELECT value FROM app_settings WHERE key = 'company'")).rows[0];
  const brand = await getBranding();
  return { ...COMPANY_ENV, ...(row ? row.value : {}), ...brand };
}
// the customer page polls /api/config every few seconds: send it short image addresses, not the image data
const CUSTOMER_IMAGES = { banner: 'bannerCustomer', customer: 'logoCustomer' };
async function publicCompany() {
  const company = await getCompany();
  for (const [kind, key] of Object.entries(CUSTOMER_IMAGES))
    if (company[key]) company[key] = `/api/company/image/${kind}?v=${crypto.createHash('sha1').update(company[key]).digest('hex').slice(0, 12)}`;
  return company;
}
async function saveCompanyLogo(kind, data) {
  if (!['banner','customer','driver','pdf'].includes(kind) || typeof data !== 'string' || data.length > (kind === 'banner' ? 4200000 : 1400000)) throw new HttpError(400, 'invalid_logo');
  const match = data.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new HttpError(400, 'invalid_logo');
  const bytes = Buffer.from(match[2], 'base64'), mime = sniffFile(bytes);
  const allowed = ['image/png','image/jpeg','image/webp', ...(CUSTOMER_IMAGES[kind] ? ['image/gif'] : [])];   // GIF: customer page only
  if (!allowed.includes(mime) || bytes.length > (kind === 'banner' ? 3 : 1) * 1024 * 1024) throw new HttpError(400, 'invalid_logo');
  const key = { banner: 'bannerCustomer', customer: 'logoCustomer', driver: 'logoDriver', pdf: 'logoPdf' }[kind];
  const row = (await pool.query("SELECT value FROM app_settings WHERE key = 'company_branding'")).rows[0];
  const value = { ...(row ? row.value : {}), [key]: data };
  await pool.query("INSERT INTO app_settings (key, value) VALUES ('company_branding', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(value)]);
  return { kind, saved: true };
}
async function saveCompany(b) {
  const value = Object.fromEntries(Object.entries(COMPANY_MAX).map(([k, max]) => [k, String(b[k] == null ? '' : b[k]).trim().slice(0, max)]));
  await pool.query("INSERT INTO app_settings (key, value) VALUES ('company', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(value)]);
  return value;
}
// Join page: the two activity cards (Intervenant / Service) — icon, name and description, per language — are edited by the administrator
const JOIN_LANGS = ['fr', 'en', 'ar'];
const JOIN_DEFAULT = {
  intervention: { icon: '🔧', img: '', nm: { fr: 'Intervenant', en: 'Intervenant', ar: 'متدخل' }, desc: { fr: 'Dépannage, mécanique, électricité…', en: 'Breakdown, mechanics, electrics…', ar: 'تصليح، ميكانيك، كهرباء…' } },
  service:      { icon: '🛞', img: '', nm: { fr: 'Service', en: 'Service', ar: 'خدمة' }, desc: { fr: 'Pièces de rechange, pneus…', en: 'Spare parts, tyres…', ar: 'قطع غيار، عجلات…' } }
};
const JOIN_IMG_MAX = 150 * 1024;
async function getJoinPage() {
  const row = (await pool.query("SELECT value FROM app_settings WHERE key = 'join_page'")).rows[0], v = (row && row.value) || {};
  const out = {};
  for (const k of Object.keys(JOIN_DEFAULT)) {
    const d = JOIN_DEFAULT[k], o = v[k] || {};
    out[k] = { icon: typeof o.icon === 'string' ? o.icon : d.icon, img: typeof o.img === 'string' ? o.img : '', nm: {}, desc: {} };
    for (const l of JOIN_LANGS) {
      out[k].nm[l] = (o.nm && typeof o.nm[l] === 'string' && o.nm[l].trim()) ? o.nm[l] : d.nm[l];
      out[k].desc[l] = (o.desc && typeof o.desc[l] === 'string') ? o.desc[l] : d.desc[l];
    }
  }
  return out;
}
async function saveJoinPage(b) {
  if (!b || typeof b !== 'object') bad('body');
  const out = {};
  for (const k of Object.keys(JOIN_DEFAULT)) {
    const o = b[k]; if (!o || typeof o !== 'object') bad(k);
    const icon = String(o.icon == null ? '' : o.icon).trim().slice(0, 8);
    let img = o.img == null ? '' : o.img;
    if (typeof img !== 'string') bad('img');
    if (img) {      // a small picture replaces the emoji: the content is checked, not the name
      const m = img.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!m || img.length > JOIN_IMG_MAX * 1.4) bad('img');
      const bytes = Buffer.from(m[2], 'base64');
      if (bytes.length > JOIN_IMG_MAX || !['image/png', 'image/jpeg', 'image/webp'].includes(sniffFile(bytes))) bad('img');
    }
    out[k] = { icon, img, nm: {}, desc: {} };
    for (const l of JOIN_LANGS) {
      const nm = String(o.nm && o.nm[l] != null ? o.nm[l] : '').trim().slice(0, 40);
      if (nm.length < 2) bad('nm_' + l);
      out[k].nm[l] = nm;
      out[k].desc[l] = String(o.desc && o.desc[l] != null ? o.desc[l] : '').trim().slice(0, 90);
    }
  }
  await pool.query("INSERT INTO app_settings (key, value) VALUES ('join_page', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(out)]);
  return getJoinPage();
}
let BANK = { holder: process.env.PAY_HOLDER || '', ccp: process.env.PAY_CCP || '', rip: process.env.PAY_RIP || '', rib: process.env.PAY_RIB || '' };
function sniffFile(b) {      // trust the content, not the name or the header the browser sent
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length > 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'image/gif';
  if (b.length > 5 && b.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}
const LAST_PROOF = (col, key) => `(SELECT json_build_object('id', pp.id, 'mime', pp.mime, 'size', pp.size, 'at', pp.created_at, 'status', pp.status, 'note', pp.note,
    'n', (SELECT count(*) FROM payment_proofs q WHERE q.${col} = ${key}))
  FROM payment_proofs pp WHERE pp.${col} = ${key} ORDER BY pp.created_at DESC LIMIT 1)`;
const LANGS = ['fr', 'en', 'ar', 'zh'];
const OPEN = ['new', 'assigned', 'enroute', 'arrived'];
const isCard = m => m === 'dahabia' || m === 'cib';

/* ---- Request status rules ----
   Admin (dispatcher): any move while the job is open; "cancelled" can only be reopened as "new"; "done" is final.
   Driver: forward only (assigned → enroute → arrived → done) on his own job, or "cancelled" (with a reason) while it is open;
   never touches a cancelled job. */
function adminCanMove(from, to) {
  if (from === to || OPEN.includes(from)) return true;
  return from === 'cancelled' && to === 'new';
}
const DRIVER_STEPS = ['assigned', 'enroute', 'arrived', 'done'];
function driverCanMove(from, to) {
  if (to === 'cancelled') return ['assigned', 'enroute', 'arrived'].includes(from);
  const a = DRIVER_STEPS.indexOf(from), b = DRIVER_STEPS.indexOf(to);
  return a >= 0 && b > a;
}

/* ---- Helpers ---- */
class HttpError extends Error { constructor(status, code, field) { super(code); this.status = status; this.code = code; this.field = field; } }
const bad = field => { throw new HttpError(400, 'validation', field); };
function str(v, min, max, field) {
  if (typeof v !== 'string') bad(field);
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length < min || s.length > max) bad(field);
  return s;
}
function phone(v) { const s = str(v, 8, 20, 'ph'); if (!/^\+?[0-9 ()-]{8,20}$/.test(s)) bad('ph'); return s; }
function num(v, min, max, field) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) bad(field);
  return n;
}
function oneOf(v, list, field) { if (!list.includes(v)) bad(field); return v; }
function int(v, min, max, field) { if (!Number.isInteger(v) || v < min || v > max) bad(field); return v; }
function consent(c) {
  if (!c || c.law1807 !== true || c.terms !== true) throw new HttpError(400, 'consent');
  const out = { law1807: true, terms: true, at: new Date().toISOString() };
  // which version of the terms of use the customer accepted (proof in case of dispute)
  if (typeof c.version === 'string' && /^[0-9A-Za-z._-]{1,20}$/.test(c.version)) out.version = c.version;
  return out;
}
function normCode(v) { const c = String(v || '').trim().toUpperCase(); if (!/^[A-Z0-9-]{4,20}$/.test(c)) throw new HttpError(404, 'invalid_code'); return c; }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomCode() { let s = ''; for (let i = 0; i < 6; i++) s += ALPHA[crypto.randomInt(ALPHA.length)]; return 'SCRV-' + s; }
const DAY_MS = 86400000;
const TODAY_SQL = n => `(date_trunc('day', now() AT TIME ZONE $${n}) AT TIME ZONE $${n})`; // midnight in APP_TZ

function csvCell(v) {
  if (v instanceof Date) v = v.toISOString();
  v = v == null ? '' : String(v);
  // Block spreadsheet formula injection, but leave plain numbers and phone numbers (-1.32, +213 555 ...) alone
  if (/^[=+\-@\t\r]/.test(v) && !/^[+-]?[0-9][0-9 ().-]*$/.test(v)) v = "'" + v;
  return /[",\n\r;]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function toCsv(head, rows) { return '﻿' + [head, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n'); }
function sendCsv(res, name, text) {
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
  res.end(text);
}

/* ---- Rate limiting (in memory, per process) ---- */
const hits = new Map();
function count(key, windowMs) {
  const now = Date.now(); let h = hits.get(key);
  if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
  return ++h.n;
}
function blocked(key, max) { const h = hits.get(key); return !!h && h.reset >= Date.now() && h.n >= max; }
setInterval(() => { const n = Date.now(); for (const [k, h] of hits) if (h.reset < n) hits.delete(k); }, 60000).unref();
function clientIp(req) {
  if (PROXY_HOPS) {
    // Every proxy appends the address it saw, so the trustworthy entry is counted from the RIGHT.
    // The left-most entries are whatever the client sent and can be faked.
    const list = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (list.length) return list[Math.max(0, list.length - PROXY_HOPS)];
  }
  return req.socket.remoteAddress || '?';
}

/* ---- Drivers: PIN hashing + signed session tokens ---- */
const scrypt = util.promisify(crypto.scrypt); // async: does not block other requests while hashing
const hashPin = async (pin, salt) => (await scrypt(pin, salt, 32)).toString('hex');
const DUMMY_SALT = crypto.randomBytes(16).toString('hex');
function newPin(v) { if (typeof v !== 'string' || !/^[0-9]{6,8}$/.test(v)) bad('pin'); return v; } // new PINs: 6–8 digits
async function pinFields(pin) { const salt = crypto.randomBytes(16).toString('hex'); return { salt, pinHash: await hashPin(pin, salt) }; }
async function checkPin(d, pin) {
  const okFormat = /^[0-9]{4,8}$/.test(pin); // old 4–5 digit PINs still log in
  // Always hash, even for an unknown phone, so response time does not reveal which phones exist
  const a = Buffer.from(await hashPin(okFormat ? pin : '0000', d ? d.salt : DUMMY_SALT), 'hex');
  if (!d || !okFormat) return false;
  const b = Buffer.from(d.pin_hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const SESSION_MS = 12 * 3600 * 1000;
const sign = payload => crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
function driverToken(d) {
  const p = Buffer.from(JSON.stringify({ d: d.id, v: d.token_version, e: Date.now() + SESSION_MS })).toString('base64url');
  return p + '.' + sign(p);
}
async function authDriver(req) {
  const h = req.headers.authorization || '', t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const [p, sig] = t.split('.');
  if (!p || !sig) throw new HttpError(401, 'unauthorized');
  const good = Buffer.from(sign(p)), got = Buffer.from(sig);
  if (good.length !== got.length || !crypto.timingSafeEqual(good, got)) throw new HttpError(401, 'unauthorized');
  let j; try { j = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch (e) { throw new HttpError(401, 'unauthorized'); }
  if (!j || typeof j.d !== 'string' || !UUID.test(j.d) || typeof j.e !== 'number' || j.e < Date.now()) throw new HttpError(401, 'unauthorized');
  const d = (await pool.query('SELECT * FROM drivers WHERE id = $1', [j.d])).rows[0];
  // token_version changes when the PIN is changed or the driver is deactivated → older tokens are dead
  if (!d || !d.active || d.token_version !== j.v) throw new HttpError(401, 'unauthorized');
  if (!DRIVER_APP_ON) throw new HttpError(503, 'driver_app_off');          // the administrator switched the intervenant application off
  return d;
}

/* ---- Row → API object (same JSON shapes as the old JSON-file version) ---- */
const pubDriver = d => ({ id: d.id, nm: d.nm, ph: d.ph, active: d.active, stationId: d.station_id || null, createdAt: d.created_at });
// normalisation shared with the database (ph_key / pl_key columns)
function phKey(v) { const d = String(v || '').replace(/\D/g, ''); return /^(00)?213[0-9]{9}$/.test(d) ? '0' + d.slice(-9) : d; }
const plKey = v => String(v || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const nameKey = v => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
// what the customer app may know about a subscription: the code only once an admin has validated it
function subPublic(s) {
  const o = subObj(s);
  const validated = o.effectiveStatus !== 'pending';
  return { status: o.effectiveStatus, code: validated ? s.code : null, expiresAt: s.expires_at, activatedAt: s.activated_at,
    nm: s.nm, pl: s.pl, vt: s.vt, pack: s.pack, formula: o.formula, days: s.days, amount: s.amount, pm: s.pay_method, payStatus: s.pay_status,
    proof: s.proof ? { at: s.proof.at, status: s.proof.status, note: s.proof.note } : null };
}
function subObj(s) {
  const expired = s.status === 'active' && s.expires_at && s.expires_at.getTime() < Date.now();
  return {
    id: s.id, code: s.code, nm: s.nm, ph: s.ph, pl: s.pl, vt: s.vt, pack: s.pack, formula: formulaOf(s.pack), days: s.days, amount: s.amount,
    payment: { method: s.pay_method, amount: s.pay_amount, status: s.pay_status }, consent: s.consent,
    status: s.status, createdAt: s.created_at, activatedAt: s.activated_at, expiresAt: s.expires_at, updatedAt: s.updated_at,
    validatedAt: s.validated_at || null, validatedBy: s.validated_by || null, proof: s.proof || null,
    effectiveStatus: expired ? 'expired' : s.status
  };
}
const REQ_FROM = `FROM requests r LEFT JOIN drivers d ON d.id = r.driver_id LEFT JOIN subscribers sb ON sb.id = r.subscriber_id
  LEFT JOIN stations st ON st.id = r.station_id`;
const REQ_COLS = `r.*, d.nm AS driver_name, d.ph AS driver_ph, sb.pack AS sub_pack, ${LAST_PROOF('request_id', 'r.id')} AS proof,
  st.nm AS st_nm, st.lat AS st_lat, st.lng AS st_lng, st.place AS st_place, st.ph AS st_ph, st.available AS st_available,
  (SELECT bc.nm FROM broadcast_categories bc WHERE bc.id = r.broadcast_category_id) AS broadcast_cat_nm,
  (SELECT bc.kind FROM broadcast_categories bc WHERE bc.id = r.broadcast_category_id) AS broadcast_cat_kind,
  (SELECT COALESCE(json_agg(json_build_object('id',br.id,'driverId',br.driver_id,'name',bd.nm,'ph',bd.ph,'available',br.available,'note',br.note,'hasPhoto',br.photo IS NOT NULL,'at',br.updated_at) ORDER BY br.available DESC, br.updated_at), '[]'::json)
     FROM broadcast_replies br JOIN drivers bd ON bd.id = br.driver_id WHERE br.request_id = r.id) AS broadcast_replies,
  (SELECT count(*)::int FROM job_completion_proofs jp WHERE jp.request_id = r.id) AS completion_proof_count,
  (SELECT jp.note FROM job_completion_proofs jp WHERE jp.request_id = r.id AND jp.note IS NOT NULL ORDER BY jp.created_at DESC LIMIT 1) AS completion_note,
  (SELECT COALESCE(json_agg(json_build_object('id',jp.id,'mime',jp.mime,'createdAt',jp.created_at,'status',jp.status,'note',jp.note,'reviewNote',jp.review_note,'reviewedAt',jp.reviewed_at,'reviewedBy',jp.reviewed_by) ORDER BY jp.created_at), '[]'::json) FROM job_completion_proofs jp WHERE jp.request_id = r.id) AS completion_proofs`;
const REQ_HISTORY = `COALESCE((SELECT json_agg(json_strip_nulls(json_build_object('status', h.status, 'at', h.at, 'by', h.by, 'note', h.note)) ORDER BY h.id)
  FROM request_history h WHERE h.request_id = r.id), '[]'::json) AS history`;
// pending proposals of intervenants for a request (admin view), with the record of each intervenant
const REQ_OFFERS = `COALESCE((SELECT json_agg(json_build_object('id', o.id, 'driverId', o.driver_id, 'driverName', od.nm, 'isBroadcast', od.is_broadcast, 'at', o.created_at,
    'stats', json_build_object(
      'initiatives', (SELECT count(*)::int FROM request_offers x WHERE x.driver_id = o.driver_id AND x.status <> 'withdrawn'),
      'accepted',    (SELECT count(*)::int FROM request_offers x WHERE x.driver_id = o.driver_id AND x.status = 'accepted'),
      'done',        (SELECT count(*)::int FROM requests x WHERE x.driver_id = o.driver_id AND x.status = 'done'))) ORDER BY o.created_at)
  FROM request_offers o JOIN drivers od ON od.id = o.driver_id WHERE o.request_id = r.id AND o.status = 'pending'), '[]'::json) AS offers`;
function reqObj(r) {
  const payer = r.payer_type === 'subscriber'
    ? { type: 'subscriber', subscriberId: r.subscriber_id, code: r.payer_code, nm: r.payer_nm, ph: r.payer_ph, pl: r.payer_pl, vt: r.payer_vt, pack: r.sub_pack || null, formula: formulaOf(r.sub_pack) }
    : { type: 'guest', nm: r.payer_nm, ph: r.payer_ph, pl: r.payer_pl, vt: r.payer_vt, consent: r.payer_consent };
  const o = {
    id: r.id, ref: r.ref, status: r.status, etaMin: r.eta_min, note: r.note, driverId: r.driver_id, driverName: r.driver_name || null,
    fault: r.fault, lang: r.lang, location: r.lat == null ? null : { lat: r.lat, lng: r.lng, acc: r.acc },
    payer, payment: r.pay_method ? { method: r.pay_method, amount: r.pay_amount, status: r.pay_status } : null,
    createdAt: r.created_at, updatedAt: r.updated_at,
    feedback: r.fb_at ? { rating: r.fb_rating, comment: r.fb_comment, at: r.fb_at } : null,
    station: r.station_id ? { id: r.station_id, nm: r.st_nm, lat: r.st_lat, lng: r.st_lng, place: r.st_place, ph: r.st_ph, available: r.st_available } : null,
    cancelReason: r.cancel_reason || null, acceptedAt: r.accepted_at || null, proof: r.proof || null,
    broadcastCategoryId: r.broadcast_category_id || null, broadcastCatNm: r.broadcast_cat_nm || null,
    broadcastService: r.broadcast_cat_kind === 'service', broadcastNote: r.broadcast_note || null,
    broadcastAt: r.broadcast_at || null, broadcastReplies: r.broadcast_replies || [],
    completionProofCount: Number(r.completion_proof_count || 0), completionNote: r.completion_note || null, completionProofs: r.completion_proofs || []
  };
  if (r.ph_count !== undefined) Object.assign(o, { phKey: r.ph_key, plKey: r.pl_key, phCount: r.ph_count, plCount: r.pl_count });
  if (r.history) o.history = r.history.map(h => ({ ...h, at: new Date(h.at).toISOString() }));
  if (r.offers) o.offers = r.offers.map(x => ({ ...x, at: new Date(x.at).toISOString() }));
  return o;
}
function driverView(r, mine) {
  const st = r.station && { nm: r.station.nm, place: r.station.place, lat: r.station.lat, lng: r.station.lng, ph: r.station.ph };
  const base = { id: r.id, ref: r.ref, status: r.status, fault: r.fault, etaMin: r.etaMin, location: r.location, vt: r.payer.vt, createdAt: r.createdAt, updatedAt: r.updatedAt, station: st, mine, acceptedAt: r.acceptedAt,
    broadcast: r.broadcastCategoryId ? { nm: r.broadcastCatNm, note: r.broadcastNote, service: r.broadcastService } : null };
  if (!mine) return base;
  return { ...base, nm: r.payer.nm, ph: r.payer.ph, pl: r.payer.pl, subscriber: r.payer.type === 'subscriber', formula: r.payer.formula || null, note: r.note,
    payment: r.payment && { method: r.payment.method, amount: r.payment.amount, status: r.payment.status }, cancelReason: r.cancelReason, acceptedAt: r.acceptedAt,
    completionProofs: r.completionProofs || [], completionNote: r.completionNote || null };
}
async function loadRequest(c, id) {
  const { rows } = await c.query(`SELECT ${REQ_COLS}, ${REQ_HISTORY}, ${REQ_OFFERS} ${REQ_FROM} WHERE r.id = $1`, [id]);
  return reqObj(rows[0]);
}
async function lockRequest(c, where, key) {
  const r = (await c.query(`SELECT * FROM requests WHERE ${where} FOR UPDATE`, [key])).rows[0];
  if (!r) throw new HttpError(404, 'not_found');
  return r;
}
// Who may take a request: no broadcast = company intervenants only; intervention broadcast = members of the category only;
// service broadcast (spare parts, tyres…) = members of the category AND company intervenants. Returns an error code or null.
async function eligibility(c, d, categoryId) {
  if (d.is_broadcast && teamSubState(d).blocked) return 'subscription_required';     // an unpaid member is never offered nor given a request
  if (!categoryId) return d.is_broadcast ? 'broadcast_only' : null;
  if (d.is_broadcast) {
    const m = (await c.query('SELECT bc.kind FROM driver_categories dc JOIN broadcast_categories bc ON bc.id = dc.category_id WHERE dc.driver_id = $1 AND dc.category_id = $2', [d.id, categoryId])).rows[0];
    return !m ? 'speciality_mismatch' : m.kind === 'service' ? 'reply_only' : null;   // services answer, they never take the job
  }
  const cat = (await c.query('SELECT kind FROM broadcast_categories WHERE id = $1', [categoryId])).rows[0];
  return cat && cat.kind === 'service' ? null : 'broadcast_only';
}
async function writeRequest(c, r, events, by, now, note) {
  await c.query(`UPDATE requests SET status = $2, eta_min = $3, note = $4, driver_id = $5, pay_status = $6, updated_at = $7,
      station_id = $8, cancel_reason = $9, accepted_at = $10, broadcast_category_id = $11, broadcast_note = $12, broadcast_at = $13 WHERE id = $1`,
    [r.id, r.status, r.eta_min, r.note, r.driver_id, r.pay_status, now, r.station_id || null, r.cancel_reason || null, r.accepted_at || null, r.broadcast_category_id || null, r.broadcast_note || null, r.broadcast_at || null]);
  for (const st of events) await c.query('INSERT INTO request_history (request_id, status, at, by, note) VALUES ($1, $2, $3, $4, $5)',
    [r.id, st, now, by, note || null]);
}

/* ---- Proposals ("Prendre cette demande" = the intervenant offers to take the job; an admin decides) ---- */
const MAX_PENDING_OFFERS = 5;   // open proposals at the same time per intervenant: stops "grab everything" and keeps the record honest
// once a request is assigned (by an offer or by hand) or closed: the offerer is "accepted", the other open offers are "expired".
// All of them stay in the record as initiatives.
async function settleOffers(c, r, by, now) {
  if (r.driver_id) await c.query(`UPDATE request_offers SET status = CASE WHEN driver_id = $2 THEN 'accepted' ELSE 'expired' END, decided_at = $3, decided_by = $4
    WHERE request_id = $1 AND status = 'pending'`, [r.id, r.driver_id, now, by]);
  else if (r.status === 'done' || r.status === 'cancelled') await c.query(`UPDATE request_offers SET status = 'expired', decided_at = $2, decided_by = $3
    WHERE request_id = $1 AND status = 'pending'`, [r.id, now, by]);
}
const myOffer = async (c, requestId, driverId) =>
  ((await c.query('SELECT status FROM request_offers WHERE request_id = $1 AND driver_id = $2', [requestId, driverId])).rows[0] || {}).status || null;
async function decideOffer(id, b, who) {
  if (!/^[0-9]{1,15}$/.test(String(id))) throw new HttpError(404, 'not_found');
  const status = oneOf(b.status, ['accepted', 'refused'], 'status');
  const note = b.note == null || b.note === '' ? null : str(b.note, 1, 200, 'note');
  const S = who && who.stationId ? who.stationId : null, by = 'admin:' + (who ? who.username : 'admin');
  return tx(async c => {
    const o0 = (await c.query('SELECT request_id FROM request_offers WHERE id = $1', [id])).rows[0];
    if (!o0) throw new HttpError(404, 'not_found');
    const r = await lockRequest(c, 'id = $1', o0.request_id);                                // same lock order as every other request change
    const o = (await c.query('SELECT * FROM request_offers WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (S && !(r.station_id === S || (r.station_id === null && r.status === 'new'))) throw new HttpError(404, 'not_found');
    if (o.status !== 'pending') throw new HttpError(409, 'offer_closed');
    const now = new Date();
    if (status === 'refused') {
      await c.query("UPDATE request_offers SET status = 'refused', decided_at = $2, decided_by = $3, note = $4 WHERE id = $1", [id, now, by, note]);
    } else {
      if (r.status !== 'new' || r.driver_id) throw new HttpError(409, 'closed');            // somebody else got it in the meantime
      const d = (await c.query('SELECT id, active, station_id, is_broadcast, team_sub_required, team_sub_until FROM drivers WHERE id = $1', [o.driver_id])).rows[0];
      if (!d || !d.active) throw new HttpError(409, 'driver_inactive');
      const no = await eligibility(c, d, r.broadcast_category_id);
      if (no) throw new HttpError(403, no);
      if (S && d.station_id !== S) throw new HttpError(409, 'other_station');
      if (!r.station_id && (d.station_id || S)) r.station_id = d.station_id || S;
      r.driver_id = d.id; r.status = 'assigned'; r.eta_min = null;
      r.accepted_at = now;                                                                   // he asked for it: no second "accept" needed
      await writeRequest(c, r, ['assigned'], by, now);
      await settleOffers(c, r, by, now);                                                     // this one → accepted, the others → expired
      if (note) await c.query('UPDATE request_offers SET note = $2 WHERE id = $1', [id, note]);
    }
    return loadRequest(c, r.id);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-SCRV-Version': APP_VERSION };
  const zip = body.length > 2048 && /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '');
  if (zip) { headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding'; }
  res.writeHead(status, headers);
  res.end(zip ? require('zlib').gzipSync(body, { level: 1 }) : body);
}
function readRaw(req, limit = 32768) {
  return new Promise((ok, no) => {
    const chunks = []; let n = 0, over = false;
    req.on('data', c => { n += c.length; if (n > limit) over = true; else chunks.push(c); });
    req.on('end', () => (over ? no(new HttpError(413, 'too_large')) : ok(Buffer.concat(chunks))));
    req.on('error', no);
  });
}
async function readBody(req) {
  const buf = await readRaw(req);
  if (!buf.length) return {};
  try { const j = JSON.parse(buf.toString('utf8')); if (!j || typeof j !== 'object' || Array.isArray(j)) throw 0; req._body = j; return j; }
  catch (e) { throw new HttpError(400, 'bad_json'); }
}
/* ---- Admin accounts ----
   Main account: username "admin" + ADMIN_TOKEN (manages the other accounts).
   Other accounts: username + password (8+ characters), created in the "Comptes" tab.
   Sessions are signed with their own key, so a driver session can never open the admin panel. */
const signAdmin = payload => crypto.createHmac('sha256', SESSION_SECRET + ':admin').update(payload).digest('base64url');
const sameSecret = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/* ---- Journal: every action that changes something is written to audit_log (who, what, when, from where) ---- */
const AUDIT_SKIP = /^\/api\/(applications\/track|subscribers\/lookup)$/;
const AUDIT_HIDE = /pass|pin|pwd|token|secret|key|url|header|signature|salt|hash/i;
const AUDIT_DROP = /photo|image|b64|base64|^data$/i;
const AUDIT_LABELS = [
  [/^POST \/api\/admin\/login$/, 'Connexion administrateur'],
  [/^POST \/api\/admin\/admins$/, 'Compte administrateur créé'], [/^PATCH \/api\/admin\/admins\/:id$/, 'Compte administrateur modifié'], [/^DELETE \/api\/admin\/admins\/:id$/, 'Compte administrateur supprimé'],
  [/^POST \/api\/admin\/stations$/, 'Station créée'], [/^PATCH \/api\/admin\/stations\/:id$/, 'Station modifiée'], [/^DELETE \/api\/admin\/stations\/:id$/, 'Station supprimée'],
  [/^PATCH \/api\/admin\/requests\/:id$/, 'Demande modifiée (statut, affectation…)'], [/^DELETE \/api\/admin\/requests$/, 'Demandes supprimées'],
  [/^PATCH \/api\/admin\/offers\/:id$/, 'Proposition d’intervenant traitée'],
  [/^PATCH \/api\/admin\/proofs\/:id$/, 'Preuve de paiement contrôlée'], [/^PATCH \/api\/admin\/completion-proofs\/:id$/, 'Preuve de fin de mission contrôlée'],
  [/^POST \/api\/admin\/payments\/:id\/verify$/, 'Paiement validé'],
  [/^PATCH \/api\/admin\/subscribers\/:id$/, 'Abonné modifié'], [/^DELETE \/api\/admin\/subscribers$/, 'Abonnés supprimés'],
  [/^POST \/api\/admin\/drivers$/, 'Intervenant créé'], [/^PATCH \/api\/admin\/drivers\/:id$/, 'Intervenant modifié'], [/^DELETE \/api\/admin\/drivers\/:id$/, 'Intervenant supprimé'],
  [/^POST \/api\/admin\/broadcast-drivers$/, 'Membre Broadcast créé'], [/^PATCH \/api\/admin\/broadcast-drivers\/:id$/, 'Membre Broadcast modifié'],
  [/^POST \/api\/admin\/broadcast-drivers\/:id\/subscription$/, 'Abonnement d’un membre Broadcast modifié'], [/^DELETE \/api\/admin\/broadcast-drivers\/:id$/, 'Membre Broadcast supprimé'],
  [/^PATCH \/api\/admin\/broadcast-applications\/:id\/approve$/, 'Demande d’adhésion acceptée'], [/^PATCH \/api\/admin\/broadcast-applications\/:id\/reject$/, 'Demande d’adhésion refusée'], [/^DELETE \/api\/admin\/broadcast-applications\/:id$/, 'Demande d’adhésion supprimée'],
  [/^(POST|PATCH|DELETE) \/api\/admin\/broadcast-categories/, 'Catégorie Broadcast modifiée'],
  [/^PATCH \/api\/admin\/team-subscriptions\/:id$/, 'Abonnement d’équipe validé ou refusé'], [/^PUT \/api\/admin\/team-plans/, 'Plans d’abonnement d’équipe modifiés'],
  [/^PUT \/api\/admin\/pricing$/, 'Tarifs modifiés'], [/^PUT \/api\/admin\/subscription-packs$/, 'Packs d’abonnement modifiés'], [/^(POST|DELETE) \/api\/admin\/subscription-formulas/, 'Formules d’abonnement modifiées'],
  [/^PUT \/api\/admin\/non-subscriber-fault-pricing$/, 'Tarifs non-abonnés modifiés'], [/^PUT \/api\/admin\/service-area$/, 'Zone de service modifiée'],
  [/^PUT \/api\/admin\/company$/, 'Informations société modifiées'], [/^POST \/api\/admin\/company\/branding$/, 'Logo ou bannière modifié'],
  [/^PUT \/api\/admin\/app-config$/, 'Configuration (paiement, compte, app intervenant) modifiée'],
  [/^PUT \/api\/admin\/sms\/gateway$/, 'Passerelle SMS modifiée'], [/^PUT \/api\/admin\/sms$/, 'Notifications SMS modifiées'], [/^POST \/api\/admin\/sms\/test$/, 'SMS de test envoyé'],
  [/^(PUT|POST|PATCH|DELETE) \/api\/admin\/join-page/, 'Page « Rejoindre » modifiée'],
  [/^POST \/api\/requests$/, 'Demande client créée'], [/^POST \/api\/requests\/:id\/proof$/, 'Preuve de paiement envoyée (demande)'], [/^POST \/api\/requests\/:id\/feedback$/, 'Avis client donné'],
  [/^POST \/api\/subscribers$/, 'Abonnement client créé'], [/^POST \/api\/subscribers\/proof$/, 'Preuve de paiement envoyée (abonnement)'], [/^POST \/api\/payments$/, 'Paiement en ligne lancé'], [/^POST \/api\/pay\/webhook\//, 'Retour du paiement en ligne reçu'],
  [/^POST \/api\/applications$/, 'Demande d’adhésion envoyée'], [/^POST \/api\/applications\/:id\/documents$/, 'Document d’adhésion envoyé'],
  [/^POST \/api\/(driver\/)?(login|entry)$/, 'Connexion intervenant / Broadcast'], [/^POST \/api\/driver\/entry$/, 'Connexion intervenant / Broadcast'],
  [/^PATCH \/api\/driver\/requests\/:id$/, 'Mission mise à jour par l’intervenant'], [/^POST \/api\/driver\/requests\/:id\/reply$/, 'Réponse Broadcast envoyée'],
  [/^POST \/api\/driver\/requests\/:id\/completion-proof$/, 'Preuve de fin de mission envoyée'],
  [/^POST \/api\/driver\/subscription$/, 'Abonnement d’équipe demandé'], [/^DELETE \/api\/driver\/subscription$/, 'Demande d’abonnement d’équipe annulée'], [/^POST \/api\/driver\/subscription\/proof$/, 'Preuve de paiement envoyée (abonnement d’équipe)']
];
const auditNorm = p => p.replace(/\/[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}/g, '/:id').replace(/\/(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{10,}(?=\/|$|\?)/g, '/:id').replace(/\/\d+(?=\/|$)/g, '/:id');
function auditClean(v, depth = 0) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 120 ? v.slice(0, 120) + '…' : v;
  if (depth >= 3) return '…';
  if (Array.isArray(v)) return v.slice(0, 10).map(x => auditClean(x, depth + 1));
  if (typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v).slice(0, 30)) { if (AUDIT_DROP.test(k)) continue; o[k] = AUDIT_HIDE.test(k) && x ? '(masqué)' : auditClean(x, depth + 1); } return o; }
  return String(v).slice(0, 60);
}
async function auditWrite(req, res, url) {
  const m = req.method, p = url.pathname;
  if (AUDIT_SKIP.test(p)) return;
  const np = auditNorm(p), key = m + ' ' + np, hit = AUDIT_LABELS.find(x => x[0].test(key));
  const idm = p.match(/\/([0-9a-fA-F]{8}-[0-9a-fA-F-]{27}|(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{10,}|\d+)(?=\/|$)/);
  let a = req._actor, body = req._body && typeof req._body === 'object' ? req._body : null;
  if (!a) {
    if (/^\/api\/admin\/login$/.test(p)) a = { type: 'admin', id: null, name: body && typeof body.username === 'string' ? body.username.slice(0, 40) : null };
    else if (/^\/api\/(driver\/)?(login|entry)$|^\/api\/driver\/entry$/.test(p)) a = { type: 'intervenant', id: null, name: body && body.ph ? String(body.ph).slice(0, 20) : null };
    else if (/^\/api\/pay\/webhook\//.test(p)) a = { type: 'system', id: null, name: 'Fournisseur de paiement' };
    else a = { type: 'client', id: null, name: body && typeof body.nm === 'string' ? body.nm.slice(0, 80) : null };
  }
  let detail = body ? auditClean(body) : null;
  if (detail && JSON.stringify(detail).length > 1500) detail = { champs: Object.keys(detail).slice(0, 30) };
  if (url.search) { const q = Object.fromEntries([...url.searchParams].filter(([k]) => !AUDIT_HIDE.test(k)).slice(0, 8)); if (Object.keys(q).length) detail = { ...(detail || {}), requête: q }; }
  await pool.query('INSERT INTO audit_log (actor_type, actor_id, actor_name, method, path, action, target, status, ip, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [a.type, a.id ? String(a.id) : null, a.name || null, m, np, hit ? hit[1] : (m + ' ' + np), idm ? idm[1].slice(0, 40) : null, res.statusCode, clientIp(req), detail]);
}
const JR_TYPES = ['admin', 'intervenant', 'broadcast', 'client', 'system'];
async function journalList(q, csv) {
  const w = [], v = [];
  const add = (sql, x) => { v.push(x); w.push(sql.replace('?', '$' + v.length)); };
  if (q.type && JR_TYPES.includes(q.type)) add('actor_type = ?', q.type);
  if (q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) add("at >= (?::date)::timestamp AT TIME ZONE '" + APP_TZ.replace(/[^A-Za-z0-9_\/+-]/g, '') + "'", q.from);
  if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) add("at < ((?::date) + 1)::timestamp AT TIME ZONE '" + APP_TZ.replace(/[^A-Za-z0-9_\/+-]/g, '') + "'", q.to);
  if (q.ok === '1') w.push('status < 400'); else if (q.ok === '0') w.push('status >= 400');
  if (q.q && String(q.q).trim()) { v.push('%' + String(q.q).trim().replace(/[%_\\]/g, '\\$&').slice(0, 80) + '%'); const n = '$' + v.length; w.push(`(coalesce(actor_name,'') ILIKE ${n} OR action ILIKE ${n} OR coalesce(target,'') ILIKE ${n} OR coalesce(ip,'') ILIKE ${n} OR coalesce(detail::text,'') ILIKE ${n})`); }
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const lim = csv ? 20000 : Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 200), off = csv ? 0 : Math.max(parseInt(q.offset, 10) || 0, 0);
  const rows = (await pool.query(`SELECT id, at, actor_type, actor_name, method, action, target, status, ip, detail, path FROM audit_log ${where} ORDER BY id DESC LIMIT ${lim} OFFSET ${off}`, v)).rows;
  const total = csv ? rows.length : (await pool.query(`SELECT count(*)::int AS n FROM audit_log ${where}`, v)).rows[0].n;
  return { total, rows };
}

const ROOT = { id: null, username: 'admin', nm: 'Administrateur principal', master: true, permissions: null, stationId: null, stationNm: null };
const rootKey = () => crypto.createHash('sha256').update(ADMIN_TOKEN).digest('hex').slice(0, 12); // changing ADMIN_TOKEN ends main-account sessions
function adminToken(a) {
  const p = Buffer.from(JSON.stringify(a.id ? { a: a.id, v: a.token_version || 0, e: Date.now() + SESSION_MS } : { a: 'root', k: rootKey(), e: Date.now() + SESSION_MS })).toString('base64url');
  return 'A.' + p + '.' + signAdmin(p);
}
async function authAdmin(req) {
  const h = req.headers.authorization || '', t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (t && sameSecret(t, ADMIN_TOKEN)) return ROOT;          // raw token still works (scripts, old sessions)
  const [pre, p, sig] = t.split('.');
  if (pre !== 'A' || !p || !sig || !sameSecret(sig, signAdmin(p))) return null;
  let j; try { j = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch (e) { return null; }
  if (!j || typeof j.e !== 'number' || j.e < Date.now()) return null;
  if (j.a === 'root') return j.k === rootKey() ? ROOT : null;
  if (typeof j.a !== 'string' || !UUID.test(j.a)) return null;
  const a = (await pool.query('SELECT a.*, s.nm AS station_nm FROM admins a LEFT JOIN stations s ON s.id = a.station_id WHERE a.id = $1', [j.a])).rows[0];
  if (!a || !a.active || a.token_version !== j.v) return null;
  return { id: a.id, username: a.username, nm: a.nm, master: false, permissions: a.permissions && Object.keys(a.permissions).length ? a.permissions : ALL_PERMISSIONS, stationId: a.station_id || null, stationNm: a.station_nm || null };
}
const pubAdmin = a => ({ id: a.id, username: a.username, nm: a.nm, active: a.active, permissions: a.permissions && Object.keys(a.permissions).length ? a.permissions : ALL_PERMISSIONS, stationId: a.station_id || null, createdAt: a.created_at, lastLoginAt: a.last_login_at });
const meOf = w => ({ username: w.username, nm: w.nm, master: w.master, permissions: w.permissions || null, station: w.stationId ? { id: w.stationId, nm: w.stationNm } : null });
// an account attached to a station only sees that station; these parts stay with the general administrators
const globalOnly = who => { if (who.stationId) throw new HttpError(403, 'global_only'); };
async function stationRef(v, field) {           // null = no station / all stations
  if (v === null || v === '' || v === undefined) return null;
  if (typeof v !== 'string' || !UUID.test(v)) bad(field);
  const s = (await pool.query('SELECT id FROM stations WHERE id = $1', [v.toLowerCase()])).rows[0];
  if (!s) bad(field);
  return s.id;
}
// requests an account can see: its station's, plus new requests not yet taken by a station
const SEES = (alias, n) => `($${n}::uuid IS NULL OR ${alias}.station_id = $${n} OR (${alias}.station_id IS NULL AND ${alias}.status = 'new'))`;
function newPassword(v) { if (typeof v !== 'string' || v.length < 8 || v.length > 100) bad('password'); return v; }
const PERM_KEYS=['view','create','edit','delete','approve','export','manage'];
const ALL_PERMISSIONS=Object.fromEntries(['ov','req','sub','drv','sta','fb','pay','co','jr','pri','bcast','acc'].map(m=>[m,Object.fromEntries(PERM_KEYS.map(a=>[a,true]))]));
function cleanPermissions(v){
  if(v==null)return {};
  if(typeof v!=='object'||Array.isArray(v))bad('permissions');
  const out={}; for(const [m,acts] of Object.entries(v)){
    if(!/^(ov|req|sub|drv|sta|fb|pay|co|jr|pri|bcast|acc)$/.test(m)||!acts||typeof acts!=='object'||Array.isArray(acts))bad('permissions');
    out[m]={}; for(const [a,on] of Object.entries(acts)){if(!PERM_KEYS.includes(a)||typeof on!=='boolean')bad('permissions');out[m][a]=on;}
  } return out;
}
function enforceAdminPermission(who,method,path){
  if(who.master||path==='/api/admin/me')return;
  const seg=path.replace(/^\/api\/admin\/?/,'').split('/')[0];
  const map={requests:'req',history:'req',proofs:'req','completion-proofs':'req','broadcast-replies':'req',subscribers:'sub',drivers:'drv','broadcast-drivers':'bcast','broadcast-categories':'bcast','broadcast-applications':'bcast','join-page':'bcast',stations:'sta',feedback:'fb',payments:'pay',company:'co',journal:'jr',pricing:'pri','team-plans':'pri',sms:'pri','service-area':'pri','team-subscriptions':'bcast','team-sub-proofs':'bcast','non-subscriber-fault-pricing':'pri','subscription-packs':'pri','subscription-formulas':'pri',admins:'acc',export:'req',overview:'ov'};
  const mod=map[seg]; if(!mod)return;
  if(mod==='co'||mod==='pri'||mod==='jr')globalOnly(who);
  let action=method==='GET'?'view':method==='POST'?'create':(method==='PATCH'||method==='PUT')?'edit':method==='DELETE'?'delete':'view';
  if(/\/(verify|approve|reject)(\/|$)/.test(path))action='approve';
  if(path.includes('/export/'))action='export';
  const p=who.permissions||{}; if(!(p[mod]&&p[mod].view===true))throw new HttpError(403,'permission_denied');
  if(action!=='view'&&!(p[mod]&&p[mod][action]===true)&&!(p[mod]&&p[mod].manage===true))throw new HttpError(403,'permission_denied');
}

async function adminLogin(b, ip) {
  const user = String(b.username || '').trim().toLowerCase().slice(0, 40), pass = typeof b.password === 'string' ? b.password : '';
  const kIp = 'alogin-ip:' + ip, kPair = 'alogin-pair:' + user + '|' + ip;
  if (blocked(kIp, 20) || blocked(kPair, 5)) throw new HttpError(429, 'too_many');
  let who = null;
  if (user === 'admin' || user === '') { if (sameSecret(pass, ADMIN_TOKEN)) who = ROOT; }
  else {
    const a = (await pool.query('SELECT * FROM admins WHERE username = $1', [user])).rows[0];
    const hash = await hashPin(pass.slice(0, 100) || '-', a ? a.salt : DUMMY_SALT);   // same cost whether the user exists or not
    if (a && a.active && sameSecret(hash, a.pass_hash)) {
      const st = a.station_id ? (await pool.query('SELECT nm FROM stations WHERE id = $1', [a.station_id])).rows[0] : null;
      who = { id: a.id, username: a.username, nm: a.nm, master: false, permissions: a.permissions && Object.keys(a.permissions).length ? a.permissions : ALL_PERMISSIONS, token_version: a.token_version, stationId: a.station_id || null, stationNm: st ? st.nm : null };
      await pool.query('UPDATE admins SET last_login_at = now() WHERE id = $1', [a.id]);
    }
  }
  if (!who) { count(kIp, 900000); count(kPair, 900000); throw new HttpError(401, 'bad_login'); }
  hits.delete(kPair);
  return { token: adminToken(who), user: meOf(who) };
}
async function createAdmin(b) {
  const username = str(b.username, 3, 30, 'username').toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(username) || username === 'admin') bad('username');
  const nm = str(b.nm, 2, 80, 'nm'), salt = crypto.randomBytes(16).toString('hex');
  const hash = await hashPin(newPassword(b.password), salt), station = await stationRef(b.stationId, 'stationId'), permissions=cleanPermissions(b.permissions);
  try {
    const { rows } = await pool.query('INSERT INTO admins (id, username, nm, salt, pass_hash, station_id, permissions) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [crypto.randomUUID(), username, nm, salt, hash, station, JSON.stringify(permissions)]);
    return pubAdmin(rows[0]);
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'duplicate_username'); throw e; }
}
async function patchAdmin(id, b) {
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  const a = (await pool.query('SELECT * FROM admins WHERE id = $1', [id])).rows[0];
  if (!a) throw new HttpError(404, 'not_found');
  let { nm, salt, pass_hash: hash, active, station_id: station } = a, logout = false; let permissions=a.permissions||{}; if('permissions' in b)permissions=cleanPermissions(b.permissions);
  let username = a.username;
  if ('username' in b) {
    username = str(b.username, 3, 30, 'username').toLowerCase();
    if (!/^[a-z0-9._-]{3,30}$/.test(username) || username === 'admin') bad('username');
  }
  if ('nm' in b) nm = str(b.nm, 2, 80, 'nm');
  if ('stationId' in b) station = await stationRef(b.stationId, 'stationId');
  if ('password' in b) { salt = crypto.randomBytes(16).toString('hex'); hash = await hashPin(newPassword(b.password), salt); logout = true; }
  if ('active' in b) { if (typeof b.active !== 'boolean') bad('active'); if (!b.active && active) logout = true; active = b.active; }
  try {
    const { rows } = await pool.query('UPDATE admins SET nm = $2, salt = $3, pass_hash = $4, active = $5, token_version = token_version + $6, station_id = $7, username = $8, permissions = $9::jsonb, updated_at = now() WHERE id = $1 RETURNING *',
      [id, nm, salt, hash, active, logout ? 1 : 0, station, username, JSON.stringify(permissions)]);
    return pubAdmin(rows[0]);
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'duplicate_username'); throw e; }
}

/* ---- Public API ---- */
async function createSubscriber(b) {
  const nm = str(b.nm, 2, 80, 'nm'), ph = phone(b.ph), pl = str(b.pl, 3, 20, 'pl');
  const vt = oneOf(b.vt, VEHICLES, 'vt'), pm = oneOf(b.pm, SUB_PM, 'pm');
  const packMatch = /^f(\d+)([dwm])$/.exec(b.pack || ''); if (!packMatch) bad('pack');
  const formula = Number(packMatch[1]), days = ({d:1,w:7,m:30})[packMatch[2]];
  const formulaRow = (await pool.query('SELECT id FROM subscription_formulas WHERE id=$1 AND active=true',[formula])).rows[0]; if(!formulaRow) bad('pack');
  const packRow = (await pool.query('SELECT amount FROM subscription_pack_pricing WHERE formula=$1 AND vt=$2 AND days=$3', [formula, vt, days])).rows[0];
  const pack = packRow ? { amount: Number(packRow.amount), days } : null; if (!pack) bad('pack');
  const cs = consent(b.consent);
  const now = new Date();
  // card + online payment: the subscription becomes active only when the gateway confirms the payment
  const active = AUTO_ACTIVATE && !(PAY.online && isCard(pm));
  const expires = active ? new Date(now.getTime() + pack.days * DAY_MS) : null;
  const ticket = crypto.randomBytes(18).toString('base64url');   // lets this app follow the validation, never shown elsewhere
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = randomCode();
    // no payment gateway: payment stays "pending" until the admin checks it and marks it paid
    const { rows } = await pool.query(
      `INSERT INTO subscribers (id, code, nm, ph, pl, vt, pack, days, amount, pay_method, pay_amount, pay_status, consent, status, created_at, activated_at, expires_at, ticket)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$9,'pending',$11,$12,$13,$14,$15,$16)
       ON CONFLICT (code) DO NOTHING RETURNING *`,
      [crypto.randomUUID(), code, nm, ph, pl, vt, b.pack, pack.days, pack.amount, pm, cs, active ? 'active' : 'pending', now, active ? now : null, expires, ticket]);
    if (rows.length) return { ...subPublic(rows[0]), ticket, payOnline: PAY.online && isCard(pm) };
  }
  throw new Error('could not generate a unique subscriber code');
}

/* ---- Service area: the east-west motorway ----
   The stations stand along it, so the road is approximated by the line through the stations, west to east. A request farther than
   the distance set by the administrator (Tarifs tab → Service area) from that line is refused with a friendly message (off_road). 0 = no limit.
   HIGHWAY_MAX_KM in .env is only the default, used until the administrator saves a value. No position or fewer than 2 stations = no check. */
const HIGHWAY_MAX_KM = process.env.HIGHWAY_MAX_KM === undefined || process.env.HIGHWAY_MAX_KM === '' ? 15 : Math.max(0, Number(process.env.HIGHWAY_MAX_KM) || 0);
function kmToCorridor(pt, stations) {
  if (stations.length < 2) return 0;
  const kx = 111.32 * Math.cos(pt.lat * Math.PI / 180), ky = 110.57;
  const P = stations.slice().sort((a, b) => a.lng - b.lng).map(q => ({ x: (q.lng - pt.lng) * kx, y: (q.lat - pt.lat) * ky }));   // the customer is the origin
  let best = Infinity;
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1], dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy;
    const u = L2 ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / L2)) : 0;
    best = Math.min(best, Math.hypot(a.x + u * dx, a.y + u * dy));
  }
  return best;
}
let areaCache = { at: 0, v: null };
async function getServiceArea() {
  if (areaCache.v && Date.now() - areaCache.at < 5000) return areaCache.v;
  const row = (await pool.query("SELECT value FROM app_settings WHERE key = 'service_area'")).rows[0];
  const km = row && row.value && Number.isFinite(Number(row.value.highwayMaxKm)) ? Math.max(0, Math.min(1000, Number(row.value.highwayMaxKm))) : HIGHWAY_MAX_KM;
  areaCache = { at: Date.now(), v: { highwayMaxKm: km, fromAdmin: !!row, defaultKm: HIGHWAY_MAX_KM } };
  return areaCache.v;
}
async function saveServiceArea(b) {
  const km = Number(b && b.highwayMaxKm);
  if (b == null || b.highwayMaxKm === '' || b.highwayMaxKm === null || !Number.isFinite(km) || km < 0 || km > 1000) bad('highwayMaxKm');
  await pool.query("INSERT INTO app_settings (key, value) VALUES ('service_area', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    [JSON.stringify({ highwayMaxKm: Math.round(km * 10) / 10 })]);
  areaCache = { at: 0, v: null };
  return getServiceArea();
}
async function createRequest(b, ip) {
  const fault = oneOf(b.fault, FAULTS, 'fault');
  const lang = LANGS.includes(b.lang) ? b.lang : 'fr';
  let lat = null, lng = null, acc = null;
  if (b.location && typeof b.location === 'object') {
    const l = b.location;
    if (Number.isFinite(l.lat) && Number.isFinite(l.lng) && Math.abs(l.lat) <= 90 && Math.abs(l.lng) <= 180) {
      lat = l.lat; lng = l.lng; acc = Number.isFinite(l.acc) ? Math.min(Math.round(l.acc), 2147483647) : null;
    }
  }
  let p;
  if (b.abo === true) {
    // Only WRONG codes count toward this limit, so a real subscriber is never blocked
    const key = 'badcode:' + ip;
    if (blocked(key, 10)) throw new HttpError(429, 'too_many');
    let sub = null;
    try { sub = (await pool.query('SELECT * FROM subscribers WHERE code = $1', [normCode(b.code)])).rows[0]; }
    catch (e) { if (!(e instanceof HttpError)) throw e; }
    if (!sub) { count(key, 600000); throw new HttpError(404, 'invalid_code'); }
    if (sub.status !== 'active') throw new HttpError(403, 'inactive_code');
    if (sub.expires_at && sub.expires_at.getTime() < Date.now()) throw new HttpError(403, 'expired_code');
    p = { type: 'subscriber', subscriberId: sub.id, code: sub.code, nm: sub.nm, ph: sub.ph, pl: sub.pl, vt: sub.vt, consent: null, pm: null, amount: null, payStatus: null };
  } else {
    const pm = oneOf(b.pm, REQ_PM, 'pm');
    const guestVt = oneOf(b.vt, VEHICLES, 'vt');
    const guestFee = await getInterventionFee(guestVt, fault);
    p = { type: 'guest', subscriberId: null, code: null, nm: str(b.nm, 2, 80, 'nm'), ph: phone(b.ph), pl: str(b.pl, 3, 20, 'pl'), vt: guestVt,
      consent: consent(b.consent), pm, amount: guestFee, payStatus: 'pending' };
  }
  const stationsAll = lat === null ? [] : (await pool.query('SELECT id, lat, lng, available FROM stations')).rows;
  const maxKm = (await getServiceArea()).highwayMaxKm;
  if (maxKm > 0 && lat !== null && kmToCorridor({ lat, lng }, stationsAll) > maxKm) throw new HttpError(422, 'off_road');   // before anything is saved or paid
  const now = new Date(), id = crypto.randomBytes(12).toString('base64url');
  const ref = await tx(async c => {
    // the new request comes with the closest available station (straight line, instant): its intervenants see it, the others do not.
    // No position or no available station: left empty, the admin chooses.
    let stationId = null;
    if (lat !== null) {
      let best = Infinity;
      for (const st of stationsAll.filter(x => x.available)) {
        const k = straightKm({ lat, lng }, st);
        if (k < best) { best = k; stationId = st.id; }
      }
    }
    const seq = Number((await c.query("SELECT nextval('request_ref_seq') AS n")).rows[0].n);
    const ref = 'R' + String(seq).padStart(5, '0');
    await c.query(
      `INSERT INTO requests (id, seq, ref, status, fault, lang, lat, lng, acc, payer_type, subscriber_id, payer_code, payer_nm, payer_ph, payer_pl, payer_vt,
         payer_consent, pay_method, pay_amount, pay_status, created_at, updated_at, station_id)
       VALUES ($1,$2,$3,'new',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$20,$21)`,
      [id, seq, ref, fault, lang, lat, lng, acc, p.type, p.subscriberId, p.code, p.nm, p.ph, p.pl, p.vt, p.consent, p.pm, p.amount, p.payStatus, now, stationId]);
    await c.query("INSERT INTO request_history (request_id, status, at) VALUES ($1, 'new', $2)", [id, now]);
    return ref;
  });
  return { id, ref, status: 'new', createdAt: now };
}

/* ---- Admin API ---- */
async function patchRequest(key, b, who) {
  // validate everything before touching the database
  const want = {};
  if ('status' in b) want.status = oneOf(b.status, REQ_STATUS, 'status');
  if ('etaMin' in b) want.etaMin = b.etaMin === null ? null : int(b.etaMin, 0, 600, 'etaMin');
  if ('paymentStatus' in b) want.pay = oneOf(b.paymentStatus, PAY_STATUS, 'paymentStatus');
  if ('note' in b) want.note = str(b.note, 0, 500, 'note');
  if ('driverId' in b) {
    if (b.driverId === null || b.driverId === '') want.driverId = null;
    else if (typeof b.driverId === 'string' && UUID.test(b.driverId)) want.driverId = b.driverId.toLowerCase();
    else bad('driverId');
  }
  if ('stationId' in b) {
    if (b.stationId === null || b.stationId === '') want.stationId = null;
    else if (typeof b.stationId === 'string' && UUID.test(b.stationId)) want.stationId = b.stationId.toLowerCase();
    else bad('stationId');
  }
  if ('broadcastCategoryId' in b) {
    if (b.broadcastCategoryId === null || b.broadcastCategoryId === '') want.broadcastCategoryId = null;
    else if (typeof b.broadcastCategoryId === 'string' && UUID.test(b.broadcastCategoryId)) want.broadcastCategoryId = b.broadcastCategoryId.toLowerCase();
    else bad('broadcastCategoryId');
  }
  if ('broadcastNote' in b) want.broadcastNote = b.broadcastNote == null ? '' : str(b.broadcastNote, 0, 300, 'broadcastNote');
  const S = who && who.stationId ? who.stationId : null;
  if (S && want.stationId !== undefined && want.stationId !== null && want.stationId !== S) throw new HttpError(403, 'other_station');
  return tx(async c => {
    const r = await lockRequest(c, 'id = $1 OR ref = $1', key);
    if (S && !(r.station_id === S || (r.station_id === null && r.status === 'new'))) throw new HttpError(404, 'not_found');
    if (S && r.station_id === null) r.station_id = S;   // a station account that handles a new request takes it for its station
    const now = new Date(), events = [], wasStatus = r.status;
    const move = st => { if (st !== r.status) { r.status = st; events.push(st); } };
    if ('driverId' in want && want.driverId !== r.driver_id) {
      if (!OPEN.includes(r.status)) throw new HttpError(409, 'closed');
      r.accepted_at = null;                                // the (new) intervenant has to accept it
      if (want.driverId === null) {
        r.driver_id = null; r.eta_min = null; move('new'); // back to the pool, so drivers can see and claim it again
      } else {
        const d = (await c.query('SELECT id, active, station_id, is_broadcast, team_sub_required, team_sub_until FROM drivers WHERE id = $1', [want.driverId])).rows[0];
        if (!d || !d.active || (S && d.station_id !== S)) bad('driverId');
        const categoryId = ('broadcastCategoryId' in want) ? want.broadcastCategoryId : r.broadcast_category_id;
        const no = await eligibility(c, d, categoryId);
        if (no) throw new HttpError(403, no);
        if (!r.station_id && d.station_id && !('stationId' in want)) r.station_id = d.station_id;   // the intervenant's station takes the job
        const reassigned = r.driver_id !== null;
        r.driver_id = d.id;
        if (reassigned) { r.eta_min = null; move('assigned'); } // the new driver has not left yet
        else if (r.status === 'new') move('assigned');
      }
    }
    if ('status' in want && want.status !== r.status) {
      if (!adminCanMove(r.status, want.status)) throw new HttpError(409, 'bad_transition');
      if (want.status === 'new') { r.driver_id = null; r.eta_min = null; r.cancel_reason = null; r.accepted_at = null; }
      move(want.status);
    }
    if ('stationId' in want && want.stationId !== r.station_id) {
      if (S && want.stationId === null && r.status !== 'new') throw new HttpError(409, 'closed');   // only a new request goes back to the shared list
      if (want.stationId) {
        const s = (await c.query('SELECT id, available FROM stations WHERE id = $1', [want.stationId])).rows[0];
        if (!s) bad('stationId');
        if (!s.available && OPEN.includes(r.status)) throw new HttpError(409, 'station_unavailable');
      }
      r.station_id = want.stationId;
    }
    if ('etaMin' in want) r.eta_min = want.etaMin;
    if ('pay' in want && r.pay_method) r.pay_status = want.pay;
    if ('note' in want) r.note = want.note;
    let sent = null;
    const newCat = 'broadcastCategoryId' in want && want.broadcastCategoryId !== r.broadcast_category_id;
    if (newCat || 'broadcastNote' in want) {
      if (!OPEN.includes(wasStatus) || !OPEN.includes(r.status)) throw new HttpError(409, 'closed');   // a closed case can no longer be broadcast
      if ('broadcastCategoryId' in want) r.broadcast_category_id = want.broadcastCategoryId;
      r.broadcast_note = r.broadcast_category_id ? (want.broadcastNote || null) : null;
      r.broadcast_at = r.broadcast_category_id ? now : null;
      if (r.broadcast_category_id) {
        const cat = (await c.query('SELECT nm FROM broadcast_categories WHERE id = $1', [r.broadcast_category_id])).rows[0];
        if (!cat) bad('broadcastCategoryId');
        sent = '📣 ' + cat.nm + (r.broadcast_note ? ' : ' + r.broadcast_note : '');
      }
    }
    await writeRequest(c, r, events, 'admin:' + (who ? who.username : 'admin'), now);
    if (sent) await c.query('INSERT INTO request_history (request_id, status, at, by, note) VALUES ($1, $2, $3, $4, $5)',
      [r.id, r.status, now, 'admin:' + (who ? who.username : 'admin'), sent]);
    await settleOffers(c, r, 'admin:' + (who ? who.username : 'admin'), now);   // assigned by hand: the matching proposal counts as accepted
    return loadRequest(c, r.id);
  });
}

async function patchSubscriber(code, b, who) {
  const want = {};
  if ('status' in b) want.status = oneOf(b.status, ['pending', 'active', 'suspended'], 'status');
  if ('paymentStatus' in b) want.pay = oneOf(b.paymentStatus, PAY_STATUS, 'paymentStatus');
  if ('extendDays' in b) want.extendDays = int(b.extendDays, 1, 365, 'extendDays');
  if ('nm' in b) want.nm = str(b.nm, 2, 80, 'nm');
  if ('ph' in b) want.ph = phone(b.ph);
  if ('pl' in b) want.pl = str(b.pl, 3, 20, 'pl');
  if ('vt' in b) want.vt = oneOf(b.vt, VEHICLES, 'vt');
  return tx(async c => {
    const s = (await c.query('SELECT * FROM subscribers WHERE code = $1 FOR UPDATE', [String(code).toUpperCase()])).rows[0];
    if (!s) throw new HttpError(404, 'not_found');
    const now = new Date();
    if ('status' in want) {
      if (want.status === 'active' && !s.activated_at) { s.status = 'active'; s.activated_at = now; s.expires_at = new Date(now.getTime() + s.days * DAY_MS); }
      else s.status = want.status;
    }
    if ('pay' in want) s.pay_status = want.pay;
    if ('extendDays' in want) {
      const base = Math.max(now.getTime(), s.expires_at ? s.expires_at.getTime() : 0);
      s.expires_at = new Date(base + want.extendDays * DAY_MS);
      if (s.status !== 'suspended') { s.status = 'active'; s.activated_at = s.activated_at || now; }
    }
    for (const f of ['nm', 'ph', 'pl', 'vt']) if (f in want) s[f] = want[f];
    // first activation by an admin = validation: the customer can now see the code
    if (s.status === 'active' && !s.validated_at) { s.validated_at = now; s.validated_by = who ? who.username : 'admin'; }
    const { rows } = await c.query(
      `UPDATE subscribers SET status = $2, pay_status = $3, activated_at = $4, expires_at = $5, nm = $6, ph = $7, pl = $8, vt = $9, updated_at = $10,
         validated_at = $11, validated_by = $12
       WHERE id = $1 RETURNING *`,
      [s.id, s.status, s.pay_status, s.activated_at, s.expires_at, s.nm, s.ph, s.pl, s.vt, now, s.validated_at || null, s.validated_by || null]);
    return subObj(rows[0]);
  });
}

async function createDriver(b, who) {
  const nm = str(b.nm, 2, 80, 'nm'), ph = phone(b.ph), pin = newPin(b.pin);
  const station = who && who.stationId ? who.stationId : await stationRef(b.stationId, 'stationId');   // a station account adds to its own station
  const { salt, pinHash } = await pinFields(pin);
  try {
    const { rows } = await pool.query('INSERT INTO drivers (id, nm, ph, active, salt, pin_hash, created_at, station_id) VALUES ($1,$2,$3,true,$4,$5,now(),$6) RETURNING *',
      [crypto.randomUUID(), nm, ph, salt, pinHash, station]);
    return pubDriver(rows[0]);
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'duplicate_phone'); throw e; }
}
async function createBroadcastDriver(b, who) {
  const cats = Array.isArray(b.categories) ? b.categories : [];
  if (!cats.length) bad('categories');
  for (const cid of cats) {
    if (!UUID.test(cid)) bad('categories');
    const exists = (await pool.query('SELECT 1 FROM broadcast_categories WHERE id = $1', [cid])).rowCount;
    if (!exists) bad('categories');
  }
  // Station accounts are always bound to their own station; only the main administrator can choose another station.
  const station = who && who.stationId ? who.stationId : await stationRef(b.stationId, 'stationId');
  const d = await createDriver({ ...b, stationId: station }, null);
  await pool.query('UPDATE drivers SET is_broadcast = true WHERE id = $1', [d.id]);
  for (const cid of cats) await pool.query('INSERT INTO driver_categories (driver_id, category_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [d.id, cid]);
  const st = station ? (await pool.query('SELECT nm FROM stations WHERE id=$1', [station])).rows[0] : null;
  return { ...d, stationNm: st ? st.nm : null };
}
/* ---- Team subscription ----
   Intervenants and services who joined through /join.html pay a plan set by the administrator (Tarifs tab). Until a plan is paid and
   validated, or the administrator grants a free forfait, a member who is "required" no longer receives new jobs and cannot propose
   himself; the missions he already holds can always be finished. Members created by an administrator are not required unless asked. */
const TEAM_PM = ['cash', 'baridi'], TEAM_KINDS = ['intervention', 'service'];
const TEAM_PROOF = ['baridi'];          // a transfer must come with the proof of payment (photo of the receipt) before an administrator can validate it; cash is handed over in person
async function teamSubSettings(q = pool) {
  const row = (await q.query("SELECT value FROM app_settings WHERE key = 'team_sub'")).rows[0];
  return { required: !(row && row.value && row.value.required === false) };      // default: new members must subscribe
}
const teamSubState = d => {
  const until = d.team_sub_until ? new Date(d.team_sub_until) : null, active = !!until && until.getTime() > Date.now();
  const blocked = !!d.team_sub_required && !active;
  return { required: !!d.team_sub_required, active, until: until ? until.toISOString() : null, blocked, payOnly: blocked && !until };   // payOnly = never paid: the account stays closed (payment screen only) until the administration validates
};
async function driverKind(q, id) {          // a member whose specialities are all "service" pays the service plans
  const { rows } = await q.query('SELECT bc.kind FROM driver_categories dc JOIN broadcast_categories bc ON bc.id = dc.category_id WHERE dc.driver_id = $1', [id]);
  return rows.length && rows.every(x => x.kind === 'service') ? 'service' : 'intervention';
}
const teamSubRow = x => ({ id: x.id, planNm: x.plan_nm, days: x.days, amount: x.amount, method: x.method, status: x.status,
  startsAt: x.starts_at || null, endsAt: x.ends_at || null, note: x.note || null, createdAt: x.created_at });
async function driverSubscription(d) {
  const kind = await driverKind(pool, d.id);
  const [plans, pend, hist] = await Promise.all([
    pool.query('SELECT id, nm, days, amount FROM team_sub_plans WHERE active AND kind = $1 ORDER BY ord, days, id', [kind]),
    pool.query("SELECT s.*, (SELECT count(*)::int FROM team_sub_proofs p WHERE p.sub_id = s.id) AS proofs FROM team_subscriptions s WHERE s.driver_id = $1 AND s.status = 'pending'", [d.id]),
    pool.query("SELECT * FROM team_subscriptions WHERE driver_id = $1 AND status <> 'pending' ORDER BY created_at DESC LIMIT 5", [d.id])]);
  return { ...teamSubState(d), kind, plans: plans.rows, pending: pend.rows[0] ? { ...teamSubRow(pend.rows[0]), proofs: pend.rows[0].proofs, proofRequired: TEAM_PROOF.includes(pend.rows[0].method) } : null, history: hist.rows.map(teamSubRow), bank: BANK };
}
async function extendTeamSub(c, driverId, days) {      // a new period starts when the current one ends: renewing early never loses days
  const cur = (await c.query('SELECT team_sub_until FROM drivers WHERE id = $1 FOR UPDATE', [driverId])).rows[0];
  const now = Date.now(), start = new Date(cur && cur.team_sub_until && cur.team_sub_until.getTime() > now ? cur.team_sub_until.getTime() : now);
  const ends = new Date(start.getTime() + days * 86400000);
  await c.query('UPDATE drivers SET team_sub_until = $2, updated_at = now() WHERE id = $1', [driverId, ends]);
  return { start, ends };
}
async function driverSubscribe(d, b) {
  const planId = int(b.planId, 1, 2147483647, 'planId'), method = oneOf(b.method, TEAM_PM, 'method');
  return tx(async c => {
    await c.query('SELECT 1 FROM drivers WHERE id = $1 FOR UPDATE', [d.id]);                       // two taps at once = one request
    const plan = (await c.query('SELECT * FROM team_sub_plans WHERE id = $1 AND active AND kind = $2', [planId, await driverKind(c, d.id)])).rows[0];
    if (!plan) throw new HttpError(404, 'no_plan');
    if ((await c.query("SELECT 1 FROM team_subscriptions WHERE driver_id = $1 AND status = 'pending'", [d.id])).rowCount) throw new HttpError(409, 'sub_pending');
    if (plan.amount === 0) {                                                                        // a free plan needs no payment and no validation
      const { start, ends } = await extendTeamSub(c, d.id, plan.days);
      await c.query("INSERT INTO team_subscriptions (driver_id, plan_id, plan_nm, days, amount, method, status, starts_at, ends_at, decided_by, decided_at) VALUES ($1,$2,$3,$4,0,'forfait','active',$5,$6,'system',now())",
        [d.id, plan.id, plan.nm, plan.days, start, ends]);
      return { status: 'active' };
    }
    await c.query('INSERT INTO team_subscriptions (driver_id, plan_id, plan_nm, days, amount, method) VALUES ($1,$2,$3,$4,$5,$6)', [d.id, plan.id, plan.nm, plan.days, plan.amount, method]);
    return { status: 'pending' };
  });
}
async function addTeamSubProof(d, req, ip) {            // the member attaches the proof of his transfer to his pending request
  if (blocked('tsproof:' + ip, 30)) throw new HttpError(429, 'too_many');
  const buf = await readRaw(req, PROOF_MAX);
  count('tsproof:' + ip, 3600000);
  if (!buf.length) bad('file');
  const mime = sniffFile(buf);
  if (!mime || mime === 'image/gif') throw new HttpError(415, 'bad_file');             // photo (JPEG, PNG, WebP) or PDF only
  return tx(async c => {
    const sub = (await c.query("SELECT id FROM team_subscriptions WHERE driver_id = $1 AND status = 'pending' FOR UPDATE", [d.id])).rows[0];
    if (!sub) throw new HttpError(404, 'no_pending');
    const n = (await c.query('SELECT count(*)::int AS n FROM team_sub_proofs WHERE sub_id = $1', [sub.id])).rows[0].n;
    if (n >= PROOF_PER_ITEM) throw new HttpError(429, 'too_many_proofs');
    const id = crypto.randomBytes(15).toString('base64url');
    await c.query('INSERT INTO team_sub_proofs (id, sub_id, mime, size, data) VALUES ($1,$2,$3,$4,$5)', [id, sub.id, mime, buf.length, buf]);
    return { id, mime, size: buf.length, n: n + 1 };
  });
}
async function teamSubProofFile(id, S) {                // administrator: open one proof (a station administrator only sees his own members')
  const p = (await pool.query('SELECT p.mime, p.size, p.data, p.id, d.station_id FROM team_sub_proofs p JOIN team_subscriptions s ON s.id = p.sub_id JOIN drivers d ON d.id = s.driver_id WHERE p.id = $1', [id])).rows[0];
  if (!p || (S && p.station_id !== S)) throw new HttpError(404, 'not_found');
  return p;
}
async function driverSubCancel(d) {
  await pool.query("DELETE FROM team_subscriptions WHERE driver_id = $1 AND status = 'pending'", [d.id]);
  return { ok: true };
}
async function decideTeamSub(id, b, who, S) {            // administrator: the member paid (cash / Baridi Mob / CCP) → validate, or refuse
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  const action = oneOf(b.action, ['validate', 'refuse'], 'action');
  const note = b.note == null || b.note === '' ? null : str(b.note, 1, 300, 'note');
  const out = await tx(async c => {
    const x = (await c.query('SELECT s.*, d.station_id FROM team_subscriptions s JOIN drivers d ON d.id = s.driver_id WHERE s.id = $1 FOR UPDATE OF s', [id.toLowerCase()])).rows[0];
    if (!x || (S && x.station_id !== S)) throw new HttpError(404, 'not_found');
    if (x.status !== 'pending') throw new HttpError(409, 'already_decided');
    if (action === 'validate' && TEAM_PROOF.includes(x.method) && !(await c.query('SELECT 1 FROM team_sub_proofs WHERE sub_id = $1 LIMIT 1', [x.id])).rowCount) throw new HttpError(409, 'proof_required');
    if (action === 'refuse') {
      await c.query("UPDATE team_subscriptions SET status = 'refused', decided_by = $2, decided_at = now(), note = $3 WHERE id = $1", [x.id, who.username, note]);
      return { id: x.id, status: 'refused' };
    }
    const { start, ends } = await extendTeamSub(c, x.driver_id, x.days);
    await c.query("UPDATE team_subscriptions SET status = 'active', starts_at = $2, ends_at = $3, decided_by = $4, decided_at = now(), note = $5 WHERE id = $1", [x.id, start, ends, who.username, note]);
    return { id: x.id, status: 'active', endsAt: ends };
  });
  void subSms(out);
  return out;
}
async function setDriverSubscription(id, b, who, S) {    // administrator: require / do not require, grant a free forfait, end the period now
  const d0 = (await pool.query('SELECT station_id FROM drivers WHERE id = $1 AND is_broadcast = true', [id])).rows[0];
  if (!d0 || (S && d0.station_id !== S)) throw new HttpError(404, 'not_found');
  if (!('required' in b) && b.grantDays === undefined && b.endNow !== true) bad('body');
  if ('required' in b && typeof b.required !== 'boolean') bad('required');
  const days = b.grantDays === undefined ? null : int(b.grantDays, 1, 3660, 'grantDays');
  const note = b.note == null || b.note === '' ? null : str(b.note, 1, 300, 'note');
  let grantedId = null;
  const out = await tx(async c => {
    if ('required' in b) await c.query('UPDATE drivers SET team_sub_required = $2, updated_at = now() WHERE id = $1', [id, b.required]);
    if (days) {
      const { start, ends } = await extendTeamSub(c, id, days);
      grantedId = (await c.query("INSERT INTO team_subscriptions (driver_id, plan_nm, days, amount, method, status, starts_at, ends_at, decided_by, decided_at, note) VALUES ($1,'Forfait offert',$2,0,'forfait','active',$3,$4,$5,now(),$6) RETURNING id",
        [id, days, start, ends, who.username, note])).rows[0].id;
    }
    if (b.endNow === true) await c.query('UPDATE drivers SET team_sub_until = now(), updated_at = now() WHERE id = $1 AND team_sub_until > now()', [id]);
    const d = (await c.query('SELECT team_sub_required, team_sub_until FROM drivers WHERE id = $1', [id])).rows[0];
    return teamSubState(d);
  });
  if (grantedId) void subSms({ id: grantedId });
  return out;
}
async function getTeamPlans() {
  const { rows } = await pool.query('SELECT id, kind, nm, days, amount, active FROM team_sub_plans ORDER BY kind, ord, days, id');
  return { required: (await teamSubSettings()).required, plans: rows };
}
async function saveTeamPlans(b) {
  if (!b || typeof b.required !== 'boolean') bad('required');
  if (!Array.isArray(b.plans) || b.plans.length > 60) bad('plans');
  const clean = b.plans.map(p => {
    if (!p || typeof p !== 'object') bad('plans');
    return { id: p.id == null ? null : int(p.id, 1, 2147483647, 'id'), kind: oneOf(p.kind, TEAM_KINDS, 'kind'), nm: str(p.nm, 1, 60, 'nm'),
      days: int(p.days, 1, 3660, 'days'), amount: int(p.amount, 0, 100000000, 'amount'), active: p.active !== false };
  });
  await tx(async c => {
    await c.query("INSERT INTO app_settings (key, value) VALUES ('team_sub', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify({ required: b.required })]);
    await c.query('DELETE FROM team_sub_plans WHERE NOT (id = ANY($1::int[]))', [clean.filter(p => p.id).map(p => p.id)]);
    let ord = 0;
    for (const p of clean) {
      ord++;
      if (p.id) {
        const r = await c.query('UPDATE team_sub_plans SET kind = $2, nm = $3, days = $4, amount = $5, active = $6, ord = $7 WHERE id = $1', [p.id, p.kind, p.nm, p.days, p.amount, p.active, ord]);
        if (!r.rowCount) throw new HttpError(404, 'not_found');
      } else await c.query('INSERT INTO team_sub_plans (kind, nm, days, amount, active, ord) VALUES ($1,$2,$3,$4,$5,$6)', [p.kind, p.nm, p.days, p.amount, p.active, ord]);
    }
  });
  return getTeamPlans();
}
/* ---- SMS notifications (gateway account in .env, see sms.js; the administrator chooses what is sent and the texts) ---- */
async function smsSettings() {
  const row = (await pool.query("SELECT value FROM app_settings WHERE key = 'sms'")).rows[0], v = (row && row.value) || {};
  const events = {}, templates = {}, custom = {};
  for (const e of sms.EVENTS) events[e] = v.events && e in v.events ? v.events[e] === true : sms.DEFAULT_ON[e];
  for (const l of sms.LANGS) {
    templates[l] = {}; custom[l] = {};
    for (const e of sms.EVENTS) { const t = v.templates && v.templates[l] && v.templates[l][e]; custom[l][e] = typeof t === 'string' && t.trim() !== ''; templates[l][e] = custom[l][e] ? t : sms.DEFAULTS[l][e]; }
  }
  return { enabled: v.enabled === true, events, templates, custom };
}
/* ---- SMS gateway settings made in the admin panel. They win over .env, an empty field falls back to .env.
   Secrets (Twilio token, gateway address with its key, headers) are stored encrypted with a key derived from SESSION_SECRET
   and are never sent back to the screen: it only shows that one is set. ---- */
const smsKey = () => crypto.createHash('sha256').update('scrv-sms-gateway:' + SESSION_SECRET).digest();
function sealSecret(v) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', smsKey(), iv), ct = Buffer.concat([c.update(String(v), 'utf8'), c.final()]);
  return ['v1', iv, c.getAuthTag(), ct].map(x => Buffer.isBuffer(x) ? x.toString('base64url') : x).join('.');
}
function openSecret(s) {
  try {
    const [v, iv, tag, ct] = String(s).split('.'); if (v !== 'v1') return null;
    const d = crypto.createDecipheriv('aes-256-gcm', smsKey(), Buffer.from(iv, 'base64url')); d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  } catch (e) { return null; }
}
const SMS_GW_PROVIDERS = ['', 'none', 'twilio', 'http'];
const SMS_PH = /\{(?:to|digits|local|text|from)\}/g;
async function smsGwRaw() { const r = (await pool.query("SELECT value FROM app_settings WHERE key = 'sms_gateway'")).rows[0]; return (r && r.value) || {}; }
function smsEnvFrom(g) {
  const e = { ...process.env }, put = (k, v) => { if (typeof v === 'string' && v !== '') e[k] = v; };
  put('SMS_PROVIDER', g.provider);
  put('TWILIO_FROM', g.sender); put('SMS_SENDER', g.sender);
  if (g.sender && !g.twilioService) delete e.TWILIO_MESSAGING_SERVICE_SID;       // a sender typed here must not be overruled by a service left in .env
  put('TWILIO_ACCOUNT_SID', g.twilioSid); put('TWILIO_MESSAGING_SERVICE_SID', g.twilioService);
  put('TWILIO_AUTH_TOKEN', g.twilioToken ? openSecret(g.twilioToken) : '');
  put('SMS_HTTP_URL', g.httpUrl ? openSecret(g.httpUrl) : ''); put('SMS_HTTP_HEADERS', g.httpHeaders ? openSecret(g.httpHeaders) : '');
  put('SMS_HTTP_METHOD', g.httpMethod); put('SMS_HTTP_BODY', g.httpBody); put('SMS_HTTP_CONTENT_TYPE', g.httpCtype); put('SMS_HTTP_OK_REGEX', g.httpOk);
  return e;
}
async function reloadSms() {
  const g = await smsGwRaw();
  SMS = sms.load(smsEnvFrom(g));
  SMS_SITE = typeof g.siteUrl === 'string' ? g.siteUrl : '';
}
const smsSite = () => SMS_SITE || PUBLIC_URL;
function smsGwPublic(g) {
  const env = process.env, url = g.httpUrl ? openSecret(g.httpUrl) : null, hdr = g.httpHeaders ? openSecret(g.httpHeaders) : null;
  let names = []; try { names = Object.keys(JSON.parse(hdr || '{}')); } catch (e) { names = []; }
  let host = ''; try { host = new URL(String(url || '').replace(SMS_PH, 'x')).origin + '/…'; } catch (e) { host = ''; }
  return {
    provider: g.provider || '', sender: g.sender || '', siteUrl: g.siteUrl || '',
    twilio: { sid: g.twilioSid || '', service: g.twilioService || '', tokenSet: !!g.twilioToken, tokenReadable: !g.twilioToken || openSecret(g.twilioToken) !== null },
    http: { urlSet: !!g.httpUrl, urlReadable: !g.httpUrl || url !== null, urlHost: host, method: g.httpMethod || '', body: g.httpBody || '', contentType: g.httpCtype || '',
            headersSet: !!g.httpHeaders, headerNames: names, okRegex: g.httpOk || '' },
    env: { provider: String(env.SMS_PROVIDER || '').toLowerCase(), publicUrl: !!env.PUBLIC_URL, sender: !!(env.TWILIO_FROM || env.SMS_SENDER), twilio: !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN), http: !!env.SMS_HTTP_URL },
  };
}
const SMS_SENDER_RE = /^[+0-9A-Za-z][0-9A-Za-z +._-]{0,19}$/, SMS_SID_RE = /^[A-Za-z0-9]{10,64}$/;
async function saveSmsGateway(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) bad('body');
  const g = { ...(await smsGwRaw()) };
  const opt = (v, max, re, field) => {
    if (v == null || v === '') return '';
    if (typeof v !== 'string') bad(field);
    v = v.trim(); if (v.length > max || /\u0000/.test(v) || (re && !re.test(v))) bad(field);
    return v;
  };
  if ('provider' in b) { if (!SMS_GW_PROVIDERS.includes(b.provider)) bad('provider'); g.provider = b.provider; }
  if ('sender' in b) g.sender = opt(b.sender, 20, SMS_SENDER_RE, 'sender');
  if ('siteUrl' in b) {
    let u = opt(b.siteUrl, 120, null, 'siteUrl').replace(/\/+$/, '');
    if (u && !/^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~\/-]*)?$/.test(u)) bad('siteUrl');
    g.siteUrl = u;
  }
  const tw = b.twilio && typeof b.twilio === 'object' ? b.twilio : {}, ht = b.http && typeof b.http === 'object' ? b.http : {};
  if ('sid' in tw) g.twilioSid = opt(tw.sid, 64, SMS_SID_RE, 'twilioSid');
  if ('service' in tw) g.twilioService = opt(tw.service, 64, SMS_SID_RE, 'twilioService');
  if (tw.token) g.twilioToken = sealSecret(opt(tw.token, 200, /^\S{8,200}$/, 'twilioToken'));
  if ('method' in ht) { const m = opt(ht.method, 4, null, 'httpMethod').toUpperCase(); if (m && !['GET', 'POST'].includes(m)) bad('httpMethod'); g.httpMethod = m; }
  if ('body' in ht) g.httpBody = opt(ht.body, 600, null, 'httpBody');
  if ('contentType' in ht) g.httpCtype = opt(ht.contentType, 80, /^[\w\/+.\-; =]+$/, 'httpContentType');
  if ('okRegex' in ht) { const r = opt(ht.okRegex, 200, null, 'httpOk'); if (r) { try { new RegExp(r); } catch (e) { bad('httpOk'); } } g.httpOk = r; }
  if (ht.url) {
    const u = opt(ht.url, 700, /^https?:\/\/\S+$/, 'httpUrl'); let host;
    try { host = new URL(u.replace(SMS_PH, 'x')).hostname; } catch (e) { bad('httpUrl'); }
    if (/^(169\.254\.|metadata\.google\.internal$)/i.test(host)) bad('httpUrl');
    g.httpUrl = sealSecret(u);
  }
  if (ht.headers) {
    let o; try { o = JSON.parse(String(ht.headers)); } catch (e) { bad('httpHeaders'); }
    if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).length > 10 || !Object.entries(o).every(([k, v]) => /^[A-Za-z0-9-]{1,40}$/.test(k) && typeof v === 'string' && v.length <= 300 && !/[\r\n]/.test(v))) bad('httpHeaders');
    g.httpHeaders = sealSecret(JSON.stringify(o));
  }
  for (const k of Array.isArray(b.clear) ? b.clear : []) { if (!['twilioToken', 'httpUrl', 'httpHeaders'].includes(k)) bad('clear'); delete g[k]; }
  await pool.query("INSERT INTO app_settings (key, value) VALUES ('sms_gateway', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(g)]);
  await reloadSms();
  return getSmsAdmin();
}

/* ---- Company configuration made in the admin panel: payment account, online card payment, intervenant application on/off ----
   Layered over .env: a non-empty saved value wins, an empty one falls back to .env. Secrets are stored encrypted and never shown again. */
async function cfgRaw(key) { const r = (await pool.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]; return (r && r.value) || {}; }
async function cfgPut(key, v) { await pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()', [key, JSON.stringify(v)]); }
const envBank = () => ({ holder: process.env.PAY_HOLDER || '', ccp: process.env.PAY_CCP || '', rip: process.env.PAY_RIP || '', rib: process.env.PAY_RIB || '' });
function bankFrom(g) { const e = envBank(), o = {}; for (const k of Object.keys(e)) o[k] = typeof g[k] === 'string' && g[k] !== '' ? g[k] : e[k]; return o; }
function payEnvFrom(g) {
  const e = { ...process.env }, put = (k, v) => { if (typeof v === 'string' && v !== '') e[k] = v; };
  put('PAY_PROVIDER', g.provider); put('SATIM_USERNAME', g.satimUser); put('SATIM_TERMINAL_ID', g.satimTerminal); put('SATIM_API_URL', g.satimUrl);
  put('SATIM_PASSWORD', g.satimPass ? openSecret(g.satimPass) : ''); put('CHARGILY_SECRET_KEY', g.chargilyKey ? openSecret(g.chargilyKey) : '');
  put('CHARGILY_MODE', g.chargilyMode); put('CHARGILY_API_URL', g.chargilyUrl);
  return e;
}
async function reloadAppCfg() {
  BANK = bankFrom(await cfgRaw('bank'));
  const pg = await cfgRaw('pay_provider');
  try { PAY = payments.load(payEnvFrom(pg)); } catch (e) { console.error('[scrv] online payment settings:', e.message, '— online payment is OFF'); PAY = { name: 'none', online: false }; }
  DRIVER_APP_ON = (await cfgRaw('driver_app')).enabled !== false;
}
async function getAppCfg() {
  const pg = await cfgRaw('pay_provider'), eff = payEnvFrom(pg);
  return {
    bank: BANK, bankDb: await cfgRaw('bank'),
    driverApp: { enabled: DRIVER_APP_ON },
    pay: { provider: pg.provider || '', effective: PAY.name, online: !!PAY.online, envProvider: (process.env.PAY_PROVIDER || 'none').toLowerCase(),
      satimUser: eff.SATIM_USERNAME || '', satimTerminal: eff.SATIM_TERMINAL_ID || '', satimUrl: pg.satimUrl || '', satimPassSet: !!(pg.satimPass || process.env.SATIM_PASSWORD),
      chargilyKeySet: !!(pg.chargilyKey || process.env.CHARGILY_SECRET_KEY), chargilyMode: pg.chargilyMode || '', chargilyUrl: pg.chargilyUrl || '' }
  };
}
async function saveAppCfg(b) {
  if (!b || typeof b !== 'object') bad('body');
  if (b.bank !== undefined) {
    const x = b.bank; if (!x || typeof x !== 'object') bad('bank');
    const o = {}, txt = (k, re) => { const v = String(x[k] == null ? '' : x[k]).replace(/\s+/g, ' ').trim(); if (v !== '' && !re.test(v)) bad('bank.' + k); o[k] = v; };
    txt('holder', /^[^\u0000-\u001f<>]{1,80}$/u); txt('ccp', /^[\p{L}\p{N} .\-\/]{1,50}$/u);
    txt('rip', /^[0-9 ]{20,30}$/); txt('rib', /^[0-9 ]{20,30}$/);
    for (const k of ['rip', 'rib']) if (o[k] && o[k].replace(/ /g, '').length !== 20) bad('bank.' + k);
    await cfgPut('bank', o);
  }
  if (b.driverApp !== undefined) {
    if (!b.driverApp || typeof b.driverApp.enabled !== 'boolean') bad('driverApp');
    await cfgPut('driver_app', { enabled: b.driverApp.enabled });
  }
  if (b.pay !== undefined) {
    const x = b.pay; if (!x || typeof x !== 'object') bad('pay');
    const g = { ...(await cfgRaw('pay_provider')) };
    const prov = String(x.provider == null ? g.provider || '' : x.provider); if (!['', 'none', 'test', 'satim', 'chargily'].includes(prov)) bad('pay.provider'); g.provider = prov;
    const url = (k, f) => { if (x[k] === undefined) return; const v = String(x[k]).trim().replace(/\/+$/, ''); if (v !== '' && !/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[^\s?#]*)?$/.test(v)) bad('pay.' + f); g[f] = v; };
    url('satimUrl', 'satimUrl'); url('chargilyUrl', 'chargilyUrl');
    if (x.satimUser !== undefined) { const v = String(x.satimUser).trim(); if (v !== '' && !/^\S{2,80}$/.test(v)) bad('pay.satimUser'); g.satimUser = v; }
    if (x.satimTerminal !== undefined) { const v = String(x.satimTerminal).trim(); if (v !== '' && !/^[A-Za-z0-9]{3,30}$/.test(v)) bad('pay.satimTerminal'); g.satimTerminal = v; }
    if (x.chargilyMode !== undefined) { const v = String(x.chargilyMode); if (!['', 'test', 'live'].includes(v)) bad('pay.chargilyMode'); g.chargilyMode = v; }
    if (typeof x.satimPass === 'string' && x.satimPass !== '') { if (!/^\S{4,200}$/.test(x.satimPass)) bad('pay.satimPass'); g.satimPass = sealSecret(x.satimPass); }
    if (typeof x.chargilyKey === 'string' && x.chargilyKey !== '') { if (!/^\S{8,300}$/.test(x.chargilyKey)) bad('pay.chargilyKey'); g.chargilyKey = sealSecret(x.chargilyKey); }
    for (const k of Array.isArray(x.clear) ? x.clear : []) { if (!['satimPass', 'chargilyKey'].includes(k)) bad('pay.clear'); delete g[k]; }
    try { payments.load(payEnvFrom(g)); } catch (e) { throw new HttpError(400, 'pay_incomplete', 'pay.' + (prov === 'chargily' ? 'chargilyKey' : 'satimUser')); }     // refuse settings that cannot work
    await cfgPut('pay_provider', g);
  }
  await reloadAppCfg();
  return getAppCfg();
}
async function getSmsAdmin() {
  const st = await smsSettings();
  const log = (await pool.query('SELECT id, created_at, event, ref, to_ph, body, status, error FROM sms_log ORDER BY id DESC LIMIT 40')).rows
    .map(x => ({ id: x.id, at: x.created_at, event: x.event, to: x.to_ph, body: x.body, status: x.status, error: x.error }));
  return { provider: SMS.name, configured: SMS.configured, missing: SMS.missing || [], publicUrl: smsSite(), urlIsLocal: /^https?:\/\/(localhost|127\.|0\.0\.0\.0)/i.test(smsSite()), gateway: smsGwPublic(await smsGwRaw()),
    enabled: st.enabled, events: st.events, templates: st.templates, custom: st.custom, defaults: sms.DEFAULTS, eventList: sms.EVENTS, placeholders: sms.PLACEHOLDERS, maxLength: sms.MAX_TEMPLATE, log };
}
async function saveSmsAdmin(b) {
  if (typeof b.enabled !== 'boolean') bad('enabled');
  if (!b.events || typeof b.events !== 'object' || Array.isArray(b.events)) bad('events');
  const events = {};
  for (const e of sms.EVENTS) { if (typeof b.events[e] !== 'boolean') bad('events'); events[e] = b.events[e]; }
  if (!b.templates || typeof b.templates !== 'object' || Array.isArray(b.templates)) bad('templates');
  const templates = {};
  for (const l of sms.LANGS) {
    templates[l] = {};
    for (const e of sms.EVENTS) {
      const t = b.templates[l] && b.templates[l][e];
      if (t == null || t === '') { templates[l][e] = ''; continue; }                       // empty = the default text
      if (typeof t !== 'string' || t.length > sms.MAX_TEMPLATE || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t)) bad('templates');
      templates[l][e] = t.trim();
    }
  }
  await pool.query("INSERT INTO app_settings (key, value) VALUES ('sms', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify({ enabled: b.enabled, events, templates })]);
  return getSmsAdmin();
}
async function logSms(r) {
  try {
    await pool.query('INSERT INTO sms_log (event, ref, to_ph, body, provider, status, error, provider_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [r.event, r.ref || null, r.to_ph || null, r.body || null, r.provider || null, r.status, r.error || null, r.provider_id || null]);
    await pool.query('DELETE FROM sms_log WHERE id < (SELECT max(id) - 1000 FROM sms_log)');
  } catch (e) { console.error('[scrv] sms log failed:', e.message); }
  return r.status;
}
const smsDate = v => v ? new Intl.DateTimeFormat('fr-FR', { timeZone: APP_TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(v)) : '';
async function notifySms(event, { ph, lang, ref, vars }) {      // never throws and never blocks the action that triggered it
  try {
    const st = await smsSettings();
    if (!st.enabled || !st.events[event]) return null;
    const l = sms.LANGS.includes(lang) ? lang : 'fr';
    const body = sms.render(st.templates[l][event], { url: smsSite(), ...vars });
    const to = sms.toE164(ph), base = { event, ref, to_ph: to || String(ph || '').slice(0, 30), body, provider: SMS.name };
    if (!to) return logSms({ ...base, status: 'failed', error: 'invalid_number' });
    if (!SMS.configured) return logSms({ ...base, status: 'skipped', error: 'no_provider' });
    try { const r = await SMS.send(to, body); return await logSms({ ...base, status: 'sent', provider_id: r && r.id }); }
    catch (e) { return await logSms({ ...base, status: 'failed', error: String((e && e.message) || e).slice(0, 200) }); }
  } catch (e) { console.error('[scrv] sms notify failed:', e.message); return null; }
}
async function applicationSmsData(id) {
  const a = (await pool.query('SELECT id, nm, ph, lang, status, reject_reason FROM broadcast_applications WHERE id = $1', [id])).rows[0];
  return a || null;
}
async function applicationSms(event, id) {
  const a = await applicationSmsData(id); if (!a) return null;
  return notifySms(event, { ph: a.ph, lang: a.lang, ref: String(a.id), vars: { nm: a.nm, reason: a.reject_reason || '' } });
}
async function subSms(out) {              // a team subscription was validated / refused / granted
  const x = (await pool.query('SELECT s.id, s.status, s.plan_nm, s.ends_at, s.note, d.ph, d.nm, (SELECT a.lang FROM broadcast_applications a WHERE a.driver_id = d.id ORDER BY a.created_at DESC LIMIT 1) AS lang FROM team_subscriptions s JOIN drivers d ON d.id = s.driver_id WHERE s.id = $1', [out.id])).rows[0];
  if (!x) return null;
  const ev = x.status === 'active' ? 'sub_validated' : x.status === 'refused' ? 'sub_refused' : null; if (!ev) return null;
  return notifySms(ev, { ph: x.ph, lang: x.lang, ref: String(x.id), vars: { nm: x.nm, plan: x.plan_nm, until: smsDate(x.ends_at), reason: x.note || '' } });
}
async function smsTest(b, ip) {           // administrator: one test message through the real gateway
  if (blocked('smstest:' + ip, 10)) throw new HttpError(429, 'too_many');
  const to = sms.toE164(b && b.to); if (!to) bad('to');
  const l = sms.LANGS.includes(b.lang) ? b.lang : 'fr';
  count('smstest:' + ip, 3600000);
  if (!SMS.configured) return { ok: false, error: 'no_provider' };
  const text = { fr: 'S.C.R.V : SMS de test. La passerelle fonctionne.', en: 'S.C.R.V: test SMS. The gateway works.', ar: 'S.C.R.V: رسالة تجريبية. البوابة تعمل.' }[l];
  try { await SMS.send(to, text); await logSms({ event: 'test', to_ph: to, body: text, provider: SMS.name, status: 'sent' }); return { ok: true, to }; }
  catch (e) { const error = String((e && e.message) || e).slice(0, 200); await logSms({ event: 'test', to_ph: to, body: text, provider: SMS.name, status: 'failed', error }); return { ok: false, error }; }
}
async function applicationSmsText(id) {  // the same message, to send by hand from the administrator's own phone (no gateway needed)
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  const a = await applicationSmsData(id.toLowerCase());
  if (!a || a.status === 'pending') throw new HttpError(404, 'not_found');
  const st = await smsSettings(), l = sms.LANGS.includes(a.lang) ? a.lang : 'fr', ev = a.status === 'approved' ? 'app_approved' : 'app_rejected';
  return { to: sms.toE164(a.ph) || a.ph, body: sms.render(st.templates[l][ev], { url: smsSite(), nm: a.nm, reason: a.reject_reason || '' }) };
}
/* ---- Join requests: external intervenants / services ask to be part of the team; an administrator checks the documents ---- */
const APP_DOC_LABELS = ['id', 'license', 'insurance', 'other'], APP_DOCS_MAX = 6;
const APP_COLS = `a.id, a.kind, a.nm, a.company, a.ph, a.email, a.address, a.message, a.categories, a.status, a.reject_reason, a.reviewed_by, a.reviewed_at, a.driver_id, a.created_at, a.lang`;
async function appCategories(list, kind) {
  if (!Array.isArray(list) || !list.length || list.length > 12 || !list.every(x => typeof x === 'string' && UUID.test(x))) bad('categories');
  const ids = [...new Set(list.map(x => x.toLowerCase()))];
  const ok = (await pool.query('SELECT id FROM broadcast_categories WHERE id = ANY($1::uuid[])' + (kind ? ' AND kind = $2' : ''), kind ? [ids, kind] : [ids])).rows;
  if (ok.length !== ids.length) bad('categories');
  return ids;
}
async function createApplication(b, ip) {
  if (blocked('apply:' + ip, 5)) throw new HttpError(429, 'too_many');
  const kind = oneOf(b.kind, ['intervention', 'service'], 'kind');
  const nm = str(b.nm, 2, 80, 'nm'), ph = phone(b.ph), pin = newPin(b.pin);
  const opt = (v, max, f) => (v == null || v === '') ? null : str(v, 1, max, f);
  const company = opt(b.company, 100, 'company'), address = opt(b.address, 200, 'address'), message = opt(b.message, 500, 'message');
  let email = opt(b.email, 120, 'email'); if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('email');
  if (b.agree !== true) throw new HttpError(400, 'consent');
  const categories = await appCategories(b.categories, kind);
  if ((await pool.query("SELECT 1 FROM drivers WHERE regexp_replace(ph, '[ ()-]', '', 'g') = ANY($1)", [sms.phoneVariants(ph)])).rowCount) throw new HttpError(409, 'duplicate_phone');
  count('apply:' + ip, 3600000);
  const lang = ['fr', 'en', 'ar'].includes(b.lang) ? b.lang : 'fr';
  const { salt, pinHash } = await pinFields(pin), ticket = crypto.randomBytes(18).toString('base64url');
  try {
    await pool.query(`INSERT INTO broadcast_applications (id, ticket, kind, nm, company, ph, email, address, message, categories, salt, pin_hash, lang)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [crypto.randomUUID(), ticket, kind, nm, company, ph, email, address, message, categories, salt, pinHash, lang]);
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'already_pending'); throw e; }
  return { ticket };
}
async function addApplicationDoc(ticket, req, url, ip) {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(ticket)) throw new HttpError(404, 'not_found');
  if (blocked('appdoc:' + ip, 40)) throw new HttpError(429, 'too_many');
  const buf = await readRaw(req, PROOF_MAX);
  count('appdoc:' + ip, 3600000);
  if (!buf.length) bad('file');
  const mime = sniffFile(buf);
  if (!mime || mime === 'image/gif') throw new HttpError(415, 'bad_file');
  const label = APP_DOC_LABELS.includes(url.searchParams.get('label')) ? url.searchParams.get('label') : 'other';
  return tx(async c => {
    const a = (await c.query('SELECT id, status FROM broadcast_applications WHERE ticket = $1 FOR UPDATE', [ticket])).rows[0];
    if (!a) throw new HttpError(404, 'not_found');
    if (a.status !== 'pending') throw new HttpError(409, 'closed');
    const n = (await c.query('SELECT count(*)::int AS n FROM broadcast_application_docs WHERE application_id = $1', [a.id])).rows[0].n;
    if (n >= APP_DOCS_MAX) throw new HttpError(429, 'too_many_docs');
    const id = crypto.randomBytes(15).toString('base64url');
    await c.query('INSERT INTO broadcast_application_docs (id, application_id, label, mime, size, data) VALUES ($1,$2,$3,$4,$5,$6)', [id, a.id, label, mime, buf.length, buf]);
    return { id, label, mime, size: buf.length, n: n + 1 };
  });
}
async function applicationStatus(ticket) {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(ticket)) throw new HttpError(404, 'not_found');
  const a = (await pool.query('SELECT a.status, a.reject_reason, a.nm, a.ph, (SELECT count(*)::int FROM broadcast_application_docs d WHERE d.application_id = a.id) AS docs FROM broadcast_applications a WHERE a.ticket = $1', [ticket])).rows[0];
  if (!a) throw new HttpError(404, 'not_found');
  return { status: a.status, reason: a.status === 'rejected' ? a.reject_reason : null, nm: a.nm, ph: a.ph, docs: a.docs };
}
async function driverLogin(b, ip) {
  const ph = String(b.ph || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const pin = typeof b.pin === 'string' || typeof b.pin === 'number' ? String(b.pin) : '';
  // Three counters, failures only: per IP, per phone+IP (stops one attacker), per phone per day (stops many IPs).
  // A stranger can no longer lock a driver out from one IP; an admin PIN reset clears the counters.
  const kIp = 'dlogin-ip:' + ip, kPair = 'dlogin-pair:' + ph + '|' + ip, kPh = 'dlogin-ph:' + ph;
  if (blocked(kIp, 20) || blocked(kPair, 5) || blocked(kPh, 50)) throw new HttpError(429, 'too_many');
  // the same number may be typed 0661…, +213661… or 213661…: all of them find the same account
  const rows = (await pool.query("SELECT * FROM drivers WHERE regexp_replace(ph, '[ ()-]', '', 'g') = ANY($1) ORDER BY created_at LIMIT 3", [sms.phoneVariants(ph)])).rows;
  let d = null;
  for (const r of rows) if (await checkPin(r, pin)) { d = r; break; }
  if (!rows.length) await checkPin(null, pin);                         // same cost whether the number exists or not
  if (!d) { count(kIp, 900000); count(kPair, 900000); count(kPh, DAY_MS); throw new HttpError(401, 'bad_login'); }
  hits.delete(kPair);
  if (!d.active) { const e = new HttpError(403, 'driver_inactive'); e.driver = d; throw e; }      // right PIN, account switched off: tell him why and whom to call
  if (!DRIVER_APP_ON) throw new HttpError(503, 'driver_app_off');
  return { token: driverToken(d), driver: pubDriver(d) };
}
let DRIVER_APP_ON = true;
async function entryLogin(b, ip) {       // one login for everybody: a member signs in at once, an applicant sees where the request stands
  try { return { state: 'member', ...(await driverLogin(b, ip)) }; }
  catch (e) {
    if (e instanceof HttpError && e.code === 'driver_inactive' && e.driver) {
      const co = await getCompany();
      return { state: 'inactive', nm: e.driver.nm, reason: e.driver.inactive_reason || null, contact: { phone: String(co.phone || ''), email: String(co.email || '') } };
    }
    if (!(e instanceof HttpError) || e.code !== 'bad_login') throw e;
  }
  try { return { state: 'application', ...(await trackApplication(b, ip)) }; }
  catch (e) { if (e instanceof HttpError && e.code === 'track_bad') throw new HttpError(401, 'bad_login'); throw e; }   // unknown number and wrong PIN look the same
}
async function trackApplication(b, ip) {       // follow a request with the phone number and the PIN chosen at registration
  const ph = String(b && b.ph || '').replace(/[ ()-]/g, ''), pin = String(b && b.pin || '');
  if (!/^\+?[0-9]{8,20}$/.test(ph) || !/^[0-9]{6,8}$/.test(pin)) throw new HttpError(401, 'track_bad');
  const kIp = 'track-ip:' + ip, kPh = 'track-ph:' + ph;
  if (blocked(kIp, 15) || blocked(kPh, 8)) throw new HttpError(429, 'too_many');
  // a decided request no longer holds the PIN: an accepted one is checked against the account created from it
  const rows = (await pool.query(`SELECT a.ticket, a.status, a.reject_reason, a.nm, a.ph, COALESCE(d.salt, a.salt) AS salt, COALESCE(d.pin_hash, a.pin_hash) AS pin_hash,
      (SELECT count(*)::int FROM broadcast_application_docs x WHERE x.application_id = a.id) AS docs
    FROM broadcast_applications a LEFT JOIN drivers d ON d.id = a.driver_id
    WHERE regexp_replace(a.ph, '[ ()-]', '', 'g') = ANY($1) ORDER BY a.created_at DESC LIMIT 5`, [sms.phoneVariants(ph)])).rows;
  for (const a of rows) {
    if (!a.salt || !a.pin_hash) continue;
    if (sameSecret(await hashPin(pin, a.salt), a.pin_hash))
      return { status: a.status, reason: a.status === 'rejected' ? a.reject_reason : null, nm: a.nm, ph: a.ph, docs: a.docs, ticket: a.status === 'pending' ? a.ticket : null };
  }
  if (!rows.length) await hashPin(pin, DUMMY_SALT);      // same cost whether the number exists or not
  count(kIp, 900000); count(kPh, 900000);
  throw new HttpError(401, 'track_bad');
}
async function listApplications(q) {
  const st = q.get('status');
  const { rows } = await pool.query(`SELECT ${APP_COLS},
      COALESCE((SELECT json_agg(json_build_object('id', d.id, 'label', d.label, 'mime', d.mime, 'size', d.size) ORDER BY d.created_at) FROM broadcast_application_docs d WHERE d.application_id = a.id), '[]'::json) AS docs,
      (SELECT json_build_object('status', l.status, 'at', l.created_at, 'error', l.error) FROM sms_log l WHERE l.ref = a.id::text ORDER BY l.id DESC LIMIT 1) AS sms
    FROM broadcast_applications a WHERE ($1::text IS NULL OR a.status = $1) ORDER BY (a.status = 'pending') DESC, a.created_at DESC LIMIT 300`, [['pending', 'approved', 'rejected'].includes(st) ? st : null]);
  return rows.map(a => ({ id: a.id, kind: a.kind, nm: a.nm, company: a.company, ph: a.ph, email: a.email, address: a.address, message: a.message,
    categories: a.categories || [], status: a.status, rejectReason: a.reject_reason, reviewedBy: a.reviewed_by, reviewedAt: a.reviewed_at, driverId: a.driver_id, createdAt: a.created_at, lang: a.lang || 'fr', sms: a.sms || null, docs: a.docs }));
}
async function approveApplication(id, b, who) {
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  if (b.verified !== true) bad('verified');                     // the administrator confirms the documents were checked
  const station = await stationRef(b.stationId, 'stationId');
  const res = await tx(async c => {
    const a = (await c.query('SELECT * FROM broadcast_applications WHERE id = $1 FOR UPDATE', [id.toLowerCase()])).rows[0];
    if (!a) throw new HttpError(404, 'not_found');
    if (a.status !== 'pending') throw new HttpError(409, 'already_decided');
    if (!(await c.query('SELECT 1 FROM broadcast_application_docs WHERE application_id = $1 LIMIT 1', [a.id])).rowCount) throw new HttpError(409, 'no_documents');
    const wanted = Array.isArray(b.categories) ? b.categories : a.categories;
    if (!Array.isArray(wanted) || !wanted.length || !wanted.every(x => typeof x === 'string' && UUID.test(x))) bad('categories');
    const cats = [...new Set(wanted.map(x => x.toLowerCase()))];
    if ((await c.query('SELECT count(*)::int AS n FROM broadcast_categories WHERE id = ANY($1::uuid[])', [cats])).rows[0].n !== cats.length) bad('categories');
    const did = crypto.randomUUID();
    try {
      await c.query('INSERT INTO drivers (id, nm, ph, active, salt, pin_hash, created_at, station_id, is_broadcast, team_sub_required) VALUES ($1,$2,$3,true,$4,$5,now(),$6,true,$7)', [did, a.nm, a.ph, a.salt, a.pin_hash, station, (await teamSubSettings(c)).required]);
    } catch (e) { if (e.code === '23505') throw new HttpError(409, 'duplicate_phone'); throw e; }
    for (const cid of cats) await c.query('INSERT INTO driver_categories (driver_id, category_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [did, cid]);
    await c.query("UPDATE broadcast_applications SET status = 'approved', reviewed_by = $2, reviewed_at = now(), driver_id = $3, categories = $4, salt = NULL, pin_hash = NULL, reject_reason = NULL WHERE id = $1", [a.id, who.username, did, cats]);
    return { id: a.id, status: 'approved', driverId: did };
  });
  void applicationSms('app_approved', res.id);
  return res;
}
async function rejectApplication(id, b, who) {
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  const reason = b.reason == null || b.reason === '' ? null : str(b.reason, 1, 300, 'reason');
  const { rowCount } = await pool.query("UPDATE broadcast_applications SET status = 'rejected', reviewed_by = $2, reviewed_at = now(), reject_reason = $3 WHERE id = $1 AND status = 'pending'", [id.toLowerCase(), who.username, reason]);
  if (!rowCount) {
    const known = (await pool.query('SELECT 1 FROM broadcast_applications WHERE id = $1', [id.toLowerCase()])).rowCount;
    throw new HttpError(known ? 409 : 404, known ? 'already_decided' : 'not_found');
  }
  void applicationSms('app_rejected', id.toLowerCase());
  return { id, status: 'rejected' };
}

async function patchDriver(id, b, who) {
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  const want = {};
  if ('stationId' in b) { if (who && who.stationId) throw new HttpError(403, 'global_only'); want.station = await stationRef(b.stationId, 'stationId'); }
  if ('nm' in b) want.nm = str(b.nm, 2, 80, 'nm');
  if ('ph' in b) want.ph = phone(b.ph);
  if ('pin' in b) Object.assign(want, await pinFields(newPin(b.pin)));
  if ('active' in b) { if (typeof b.active !== 'boolean') bad('active'); want.active = b.active; }
  if ('reason' in b) want.reason = typeof b.reason === 'string' ? (b.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || null) : null;
  const wantCats = Array.isArray(b.categories) ? b.categories : null;
  try {
    return await tx(async c => {
      const d = (await c.query('SELECT * FROM drivers WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!d || (who && who.stationId && d.station_id !== who.stationId)) throw new HttpError(404, 'not_found');
      const logout = 'pinHash' in want || (want.active === false && d.active);
      const { rows } = await c.query(
        `UPDATE drivers SET nm = $2, ph = $3, salt = $4, pin_hash = $5, active = $6, token_version = token_version + $7, station_id = $8, inactive_reason = $9, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id, want.nm ?? d.nm, want.ph ?? d.ph, want.salt ?? d.salt, want.pinHash ?? d.pin_hash, want.active ?? d.active, logout ? 1 : 0,
         'station' in want ? want.station : d.station_id,
         want.active === true ? null : want.active === false ? (want.reason ?? null) : ('reason' in want && !d.active ? want.reason : d.inactive_reason)]);
      if ('pinHash' in want || want.active === true) { // admin reset = unlock the login limiter for this phone
        for (const k of hits.keys()) if (k === 'dlogin-ph:' + d.ph || k.startsWith('dlogin-pair:' + d.ph + '|')) hits.delete(k);
      }
      // broadcast categories
      if (wantCats) {
        await c.query('DELETE FROM driver_categories WHERE driver_id = $1', [id]);
        for (const cid of wantCats) {
          if (UUID.test(cid)) await c.query('INSERT INTO driver_categories (driver_id, category_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, cid]);
        }
      }
      return pubDriver(rows[0]);
    });
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'duplicate_phone'); throw e; }
}

async function addCompletionProof(d, id, req, url) {
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!['image/jpeg','image/png','image/webp','application/pdf'].includes(mime)) throw new HttpError(415, 'proof_type');
  const buf = await readRaw(req, 6 * 1024 * 1024);
  if (!buf.length) throw new HttpError(400, 'proof_empty');
  return tx(async c => {
    const r = await lockRequest(c, 'id = $1', id);
    if (r.driver_id !== d.id || !['arrived','done'].includes(r.status)) throw new HttpError(403, 'not_yours');
    const latest = (await c.query('SELECT status FROM job_completion_proofs WHERE request_id=$1 AND driver_id=$2 ORDER BY created_at DESC LIMIT 1', [id,d.id])).rows[0];
    const pendingCount = (await c.query("SELECT count(*)::int AS n FROM job_completion_proofs WHERE request_id=$1 AND driver_id=$2 AND status='new'", [id,d.id])).rows[0].n;
    if (r.status === 'done' && pendingCount === 0 && (!latest || latest.status !== 'refused')) throw new HttpError(409, 'proof_not_rejected');
    if (pendingCount >= 5) throw new HttpError(429, 'too_many_proofs');
    const note = String(url.searchParams.get('note') || '').trim().slice(0,1000) || null;
    const n = (await c.query('SELECT count(*)::int AS n FROM job_completion_proofs WHERE request_id=$1 AND driver_id=$2', [id,d.id])).rows[0].n;
    const pid = crypto.randomUUID();
    await c.query('INSERT INTO job_completion_proofs (id, request_id, driver_id, mime, size, data, note) VALUES ($1,$2,$3,$4,$5,$6,$7)', [pid,id,d.id,mime,buf.length,buf,note]);
    if (note && n === 0) await c.query("INSERT INTO request_history (request_id,status,at,by,note) VALUES ($1,$2,now(),$3,$4)", [id,r.status,'driver:'+d.nm,'Note de fin d’intervention: '+note]);
    return { id:pid, count:n+1, note };
  });
}

async function addBroadcastReply(d, id, req, url) {
  if (teamSubState(d).blocked) throw new HttpError(402, 'subscription_required');
  const available = url.searchParams.get('available');
  if (!['0', '1'].includes(available)) bad('available');
  const note = String(url.searchParams.get('note') || '').trim().slice(0, 300) || null;
  const buf = await readRaw(req, 6 * 1024 * 1024);
  const mime = buf.length ? sniffFile(buf) : null;
  if (buf.length && !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) throw new HttpError(415, 'bad_file');
  return tx(async c => {
    const r = await lockRequest(c, 'id = $1', id);
    if (!d.is_broadcast || !r.broadcast_category_id || (await eligibility(c, d, r.broadcast_category_id)) !== 'reply_only') throw new HttpError(403, 'speciality_mismatch');
    if (!OPEN.includes(r.status)) throw new HttpError(409, 'closed');
    const now = new Date();
    // a corrected answer without a new picture keeps the previous one, but not one taken for an older message
    await c.query(`INSERT INTO broadcast_replies (request_id, driver_id, available, note, mime, photo, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (request_id, driver_id) DO UPDATE SET available = $3, note = $4, updated_at = $7,
        mime  = CASE WHEN $6::bytea IS NOT NULL THEN $5 WHEN $3 AND broadcast_replies.updated_at >= $8 THEN broadcast_replies.mime END,
        photo = CASE WHEN $6::bytea IS NOT NULL THEN $6 WHEN $3 AND broadcast_replies.updated_at >= $8 THEN broadcast_replies.photo END`,
      [r.id, d.id, available === '1', note, mime, buf.length ? buf : null, now, r.broadcast_at || new Date(0)]);
    await c.query('INSERT INTO request_history (request_id, status, at, by, note) VALUES ($1,$2,$3,$4,$5)',
      [r.id, r.status, now, 'broadcast:' + d.nm, '📣 ' + (available === '1' ? 'Disponible' : 'Non disponible') + (note ? ' : ' + note : '')]);
    return { ok: true };
  });
}

async function driverPatchRequest(d, id, b) {
  const claim = b.action === 'claim', accept = b.action === 'accept', refuse = b.action === 'refuse', withdraw = b.action === 'withdraw';
  let st, eta, reason, cash = false;
  if (b.action !== undefined && !claim && !accept && !refuse && !withdraw) bad('action');   // never ignore an action silently
  if (refuse) reason = str(b.reason, 3, 200, 'reason');
  if (claim && teamSubState(d).blocked) throw new HttpError(402, 'subscription_required');
  if (!claim && !accept && !refuse && !withdraw) {
    if ('status' in b) st = oneOf(b.status, ['enroute', 'arrived', 'done', 'cancelled'], 'status');
    if (st === 'cancelled') reason = str(b.reason, 3, 200, 'reason');   // the intervenant must say why
    if ('etaMin' in b) eta = b.etaMin === null ? null : int(b.etaMin, 0, 600, 'etaMin');
    if ('paymentStatus' in b) { if (b.paymentStatus !== 'paid') throw new HttpError(403, 'cash_only'); cash = true; }
  }
  return tx(async c => {
    // FOR UPDATE: two drivers claiming at the same moment are served one after the other
    const r = await lockRequest(c, 'id = $1', id);
    const now = new Date(), events = [];
    if (claim || withdraw) {
      // "Take this request" is a PROPOSAL: the job stays in the pool until an admin accepts the offer (see decideOffer)
      const o = (await c.query('SELECT * FROM request_offers WHERE request_id = $1 AND driver_id = $2 FOR UPDATE', [r.id, d.id])).rows[0];
      if (withdraw) {
        if (!o || o.status !== 'pending') throw new HttpError(409, 'no_offer');
        await c.query("UPDATE request_offers SET status = 'withdrawn', decided_at = $2, decided_by = $3 WHERE id = $1", [o.id, now, 'driver:' + d.nm]);
      } else if (r.driver_id !== d.id) {
        if (r.driver_id) throw new HttpError(409, 'already_taken');
        if (r.status !== 'new') throw new HttpError(409, 'closed');
        const no = await eligibility(c, d, r.broadcast_category_id);
        if (no) throw new HttpError(403, no);
        if (!d.is_broadcast && d.station_id && r.station_id !== d.station_id) throw new HttpError(409, 'already_taken');   // not his station's job
        if (o && o.status === 'refused') throw new HttpError(409, 'offer_refused');           // the admin already said no for this request
        if (!o || o.status !== 'pending') {
          const n = (await c.query(`SELECT count(*)::int AS n FROM request_offers o JOIN requests q ON q.id = o.request_id
            WHERE o.driver_id = $1 AND o.status = 'pending' AND q.status = 'new'`, [d.id])).rows[0].n;
          if (n >= MAX_PENDING_OFFERS) throw new HttpError(409, 'too_many_offers');
          if (!o) await c.query('INSERT INTO request_offers (request_id, driver_id) VALUES ($1, $2)', [r.id, d.id]);
          else await c.query("UPDATE request_offers SET status = 'pending', created_at = $2, decided_at = NULL, decided_by = NULL, note = NULL WHERE id = $1", [o.id, now]);
        }
      }
    } else if (accept || refuse) {
      if (r.driver_id !== d.id) throw new HttpError(403, 'not_yours');
      if (r.status !== 'assigned') throw new HttpError(409, 'closed');
      if (accept) r.accepted_at = r.accepted_at || now;
      else {                                              // refused: back to the admin, who picks another intervenant
        if (r.accepted_at) throw new HttpError(409, 'bad_transition');
        r.driver_id = null; r.eta_min = null; r.accepted_at = null; r.status = 'new'; events.push('new');
      }
    } else {
      if (r.driver_id !== d.id) throw new HttpError(403, 'not_yours');
      if (r.status === 'cancelled') throw new HttpError(409, 'closed');
      // an assigned mission must be accepted before it moves on
      if (st !== undefined && st !== r.status && st !== 'cancelled' && r.status === 'assigned' && !r.accepted_at) throw new HttpError(409, 'accept_first');
      if (st === 'done' && r.status !== 'done') {
        const proofCount = (await c.query('SELECT count(*)::int AS n FROM job_completion_proofs WHERE request_id = $1 AND driver_id = $2', [r.id, d.id])).rows[0].n;
        if (!proofCount) throw new HttpError(409, 'completion_proof_required');
      }
      if (st !== undefined && st !== r.status) {
        if (!driverCanMove(r.status, st)) throw new HttpError(409, 'bad_transition');
        r.status = st; events.push(st);
        if (st === 'cancelled') { r.cancel_reason = reason; r.eta_min = null; }
      }
      if (eta !== undefined) { if (r.status === 'done') throw new HttpError(409, 'closed'); r.eta_min = eta; }
      if (cash) { if (r.pay_method !== 'cash') throw new HttpError(403, 'cash_only'); r.pay_status = 'paid'; } // drivers may only confirm cash
    }
    if (!claim && !withdraw) await writeRequest(c, r, events, 'driver:' + d.nm, now, refuse ? 'refused: ' + reason : reason);
    const v = await loadRequest(c, r.id);
    return { ...driverView(v, v.driverId === d.id), offer: await myOffer(c, r.id, d.id) };
  });
}

/* ---- Payment proofs ---- */
async function addProof(kind, key, req, ip) {
  if (blocked('proof:' + ip, 30)) throw new HttpError(429, 'too_many');
  const buf = await readRaw(req, PROOF_MAX);
  count('proof:' + ip, 3600000);
  if (!buf.length) bad('file');
  const mime = sniffFile(buf);
  if (!mime || mime === 'image/gif') throw new HttpError(415, 'bad_file');             // photo (JPEG, PNG, WebP) or PDF only
  return tx(async c => {
    const col = kind === 'request' ? 'request_id' : 'subscriber_id';
    const t = kind === 'request'
      ? (await c.query('SELECT id, pay_method, pay_status, status FROM requests WHERE id = $1 FOR UPDATE', [key])).rows[0]
      : (await c.query('SELECT id, pay_method, pay_status, status FROM subscribers WHERE ticket = $1 FOR UPDATE', [key])).rows[0];
    if (!t) throw new HttpError(404, 'not_found');
    if (!PROOF_PM.includes(t.pay_method)) throw new HttpError(409, 'no_proof_needed');
    if (t.pay_status === 'paid') throw new HttpError(409, 'already_paid');
    if (t.status === 'cancelled' || t.status === 'suspended') throw new HttpError(409, 'closed');
    const n = (await c.query(`SELECT count(*)::int AS n FROM payment_proofs WHERE ${col} = $1`, [t.id])).rows[0].n;
    if (n >= PROOF_PER_ITEM) throw new HttpError(429, 'too_many_proofs');
    const id = crypto.randomBytes(15).toString('base64url');
    await c.query(`INSERT INTO payment_proofs (id, ${col}, mime, size, data) VALUES ($1, $2, $3, $4, $5)`, [id, t.id, mime, buf.length, buf]);
    // a refused payment becomes "to check" again
    await c.query(`UPDATE ${kind === 'request' ? 'requests' : 'subscribers'} SET pay_status = 'pending', updated_at = now() WHERE id = $1`, [t.id]);
    return { id, mime, size: buf.length, status: 'new', at: new Date().toISOString(), n: n + 1 };
  });
}
const proofMeta = p => ({ id: p.id, mime: p.mime, size: p.size, status: p.status, note: p.note, at: p.created_at, reviewedAt: p.reviewed_at, reviewedBy: p.reviewed_by });
async function proofTarget(c, p, who, lock) {      // the request / subscription a proof belongs to, if this account may see it
  if (p.request_id) {
    const r = (await c.query(`SELECT * FROM requests WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [p.request_id])).rows[0];
    const S = who.stationId;
    if (S && !(r.station_id === S || (r.station_id === null && r.status === 'new'))) throw new HttpError(404, 'not_found');
    return { kind: 'request', row: r };
  }
  if (who.stationId) throw new HttpError(403, 'global_only');
  return { kind: 'subscription', row: (await c.query(`SELECT * FROM subscribers WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [p.subscriber_id])).rows[0] };
}
async function listProofs(q, who) {
  let rows;
  if (q.get('requestId')) {
    const r = (await pool.query('SELECT id, station_id, status FROM requests WHERE id = $1 OR ref = $1', [q.get('requestId')])).rows[0];
    if (!r || (who.stationId && !(r.station_id === who.stationId || (r.station_id === null && r.status === 'new')))) throw new HttpError(404, 'not_found');
    rows = (await pool.query('SELECT id, mime, size, status, note, created_at, reviewed_at, reviewed_by FROM payment_proofs WHERE request_id = $1 ORDER BY created_at DESC', [r.id])).rows;
  } else if (q.get('subscriberCode')) {
    globalOnly(who);
    rows = (await pool.query(`SELECT p.id, p.mime, p.size, p.status, p.note, p.created_at, p.reviewed_at, p.reviewed_by FROM payment_proofs p
      JOIN subscribers s ON s.id = p.subscriber_id WHERE s.code = $1 ORDER BY p.created_at DESC`, [String(q.get('subscriberCode')).toUpperCase()])).rows;
  } else bad('requestId');
  return rows.map(proofMeta);
}
async function reviewCompletionProof(id, b, who) {
  const status = oneOf(b.status, ['accepted','refused'], 'status');
  const note = b.note == null || b.note === '' ? null : str(b.note, 1, 500, 'note');
  return tx(async c => {
    const p = (await c.query(`SELECT jp.*, r.station_id FROM job_completion_proofs jp JOIN requests r ON r.id=jp.request_id WHERE jp.id=$1 FOR UPDATE OF jp`, [id])).rows[0];
    if (!p) throw new HttpError(404, 'not_found');
    if (who.stationId && p.station_id !== who.stationId) throw new HttpError(404, 'not_found');
    await c.query("UPDATE job_completion_proofs SET status=$2, review_note=$3, reviewed_at=now(), reviewed_by=$4 WHERE request_id=$1 AND status='new'", [p.request_id,status,note,who.username]);
    await c.query('UPDATE requests SET updated_at=now() WHERE id=$1', [p.request_id]);
    await c.query("INSERT INTO request_history (request_id,status,at,by,note) VALUES ($1,$2,now(),$3,$4)",
      [p.request_id, 'done', 'admin:'+who.username, (status==='accepted'?'Evidence accepted':'Evidence rejected')+(note?': '+note:'')]);
    return {id,status,reviewNote:note};
  });
}
async function proofFile(id, who) {
  const p = (await pool.query('SELECT * FROM payment_proofs WHERE id = $1', [id])).rows[0];
  if (!p) throw new HttpError(404, 'not_found');
  await proofTarget(pool, p, who, false);
  return p;
}
async function reviewProof(id, b, who) {
  const status = oneOf(b.status, ['accepted', 'refused'], 'status');
  const note = b.note == null || b.note === '' ? null : str(b.note, 1, 200, 'note');
  return tx(async c => {
    const p = (await c.query('SELECT * FROM payment_proofs WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p) throw new HttpError(404, 'not_found');
    const t = await proofTarget(c, p, who, true);
    await c.query('UPDATE payment_proofs SET status = $2, note = $3, reviewed_at = now(), reviewed_by = $4 WHERE id = $1', [id, status, note, who.username]);
    const table = t.kind === 'request' ? 'requests' : 'subscribers';
    // accepted = payment received; refused = the customer is asked to send another proof
    if (t.row.pay_status !== 'paid' || status === 'accepted') await c.query(`UPDATE ${table} SET pay_status = $2, updated_at = now() WHERE id = $1`, [t.row.id, status === 'accepted' ? 'paid' : 'failed']);
    return { ...proofMeta({ ...p, status, note, reviewed_at: new Date(), reviewed_by: who.username }), kind: t.kind };
  });
}

/* ---- Stations (intervention sites / positions) ---- */
const STATION_SQL = `SELECT s.*,
  (SELECT count(*) FROM requests r WHERE r.station_id = s.id AND r.status = ANY($1))::int AS open_count,
  (SELECT count(*) FROM requests r WHERE r.station_id = s.id)::int AS total_count,
  (SELECT count(*) FROM drivers d WHERE d.station_id = s.id)::int AS drivers_count,
  (SELECT count(*) FROM admins a WHERE a.station_id = s.id)::int AS admins_count
  FROM stations s`;
function stationObj(s) {
  return { id: s.id, nm: s.nm, lat: s.lat, lng: s.lng, place: s.place, ph: s.ph, available: s.available,
    open: s.open_count || 0, total: s.total_count || 0, drivers: s.drivers_count || 0, admins: s.admins_count || 0, createdAt: s.created_at, updatedAt: s.updated_at };
}
async function listStations(only) {
  return (await pool.query(STATION_SQL + ' WHERE ($2::uuid IS NULL OR s.id = $2) ORDER BY lower(s.nm)', [OPEN, only || null])).rows.map(stationObj);
}
async function getStation(id) {
  const s = (await pool.query(STATION_SQL + ' WHERE s.id = $2', [OPEN, id])).rows[0];
  if (!s) throw new HttpError(404, 'not_found');
  return stationObj(s);
}
function stationInput(b, partial) {
  const o = {};
  if (!partial || 'nm' in b) o.nm = str(b.nm, 2, 80, 'nm');
  if (!partial || 'lat' in b || 'lng' in b) { o.lat = num(b.lat, -90, 90, 'lat'); o.lng = num(b.lng, -180, 180, 'lng'); }
  if ('place' in b) o.place = b.place == null ? '' : str(b.place, 0, 160, 'place');
  if ('ph' in b) {
    o.ph = b.ph == null ? '' : str(b.ph, 0, 20, 'ph');
    if (o.ph && !/^\+?[0-9 ()-]{8,20}$/.test(o.ph)) bad('ph');
  }
  if ('available' in b) { if (typeof b.available !== 'boolean') bad('available'); o.available = b.available; }
  return o;
}
async function createStation(b) {
  const o = stationInput(b, false), id = crypto.randomUUID();
  try {
    await pool.query('INSERT INTO stations (id, nm, lat, lng, place, ph, available) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, o.nm, o.lat, o.lng, o.place || '', o.ph || '', o.available !== false]);
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'duplicate_name'); throw e; }
  return getStation(id);
}
async function patchStation(id, b) {
  const o = stationInput(b, true), cols = Object.keys(o);
  if (!cols.length) return getStation(id);
  try {
    const { rowCount } = await pool.query(`UPDATE stations SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
      [id, ...cols.map(k => o[k])]);
    if (!rowCount) throw new HttpError(404, 'not_found');
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'duplicate_name'); throw e; }
  return getStation(id);
}
async function deleteStation(id, force) {   // in use: refused, unless force (requests and intervenants are detached; accounts must be moved first)
  return tx(async c => {
    const s = (await c.query('SELECT id FROM stations WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!s) throw new HttpError(404, 'not_found');
    if ((await c.query('SELECT 1 FROM admins WHERE station_id = $1 LIMIT 1', [id])).rowCount) throw new HttpError(409, 'has_accounts');   // a detached account would become a general administrator
    const used = await c.query('SELECT 1 FROM requests WHERE station_id = $1 UNION ALL SELECT 1 FROM drivers WHERE station_id = $1 LIMIT 1', [id]);
    if (used.rowCount) {
      if (!force) throw new HttpError(409, 'in_use');
      await c.query('UPDATE requests SET station_id = NULL WHERE station_id = $1', [id]);
      await c.query('UPDATE drivers SET station_id = NULL WHERE station_id = $1', [id]);
    }
    await c.query('DELETE FROM stations WHERE id = $1', [id]);
    return { ok: true };
  });
}

/* ---- Deletions (v2.12) ---- */
function idList(v, field, re) {            // body: { ids: [...] } -> clean, unique list (max 500)
  if (!Array.isArray(v) || !v.length || v.length > 500) bad(field);
  const out = [...new Set(v.map(x => String(x)))];
  if (!out.every(x => re.test(x))) bad(field);
  return out;
}
// Requests: history, offers and payment proofs go with them (ON DELETE CASCADE); online payments of these requests are removed too.
async function deleteRequests(b, S) {
  const ids = idList(b.ids, 'ids', /^[A-Za-z0-9_-]{10,40}$/);
  return tx(async c => {
    const ok = (await c.query(`SELECT r.id FROM requests r WHERE r.id = ANY($1) AND ${SEES('r', 2)} FOR UPDATE`, [ids, S || null])).rows.map(x => x.id);
    if (!ok.length) return { ok: true, deleted: 0 };
    await c.query('DELETE FROM payments WHERE request_id = ANY($1)', [ok]);
    const r = await c.query('DELETE FROM requests WHERE id = ANY($1)', [ok]);
    return { ok: true, deleted: r.rowCount };
  });
}
// Subscribers (general administrators only): their requests are kept as guests-history (payer data stays), only the link is cut.
async function deleteSubscribers(b) {
  const codes = idList(b.codes, 'codes', /^[A-Za-z0-9-]{3,40}$/).map(x => x.toUpperCase());
  return tx(async c => {
    const ids = (await c.query('SELECT id FROM subscribers WHERE code = ANY($1) FOR UPDATE', [codes])).rows.map(x => x.id);
    if (!ids.length) return { ok: true, deleted: 0 };
    await c.query('UPDATE requests SET subscriber_id = NULL WHERE subscriber_id = ANY($1)', [ids]);
    await c.query('DELETE FROM payments WHERE subscriber_id = ANY($1)', [ids]);
    const r = await c.query('DELETE FROM subscribers WHERE id = ANY($1)', [ids]);   // payment_proofs cascade
    return { ok: true, deleted: r.rowCount };
  });
}
// Intervenant: open missions go back to "new" for another intervenant; finished ones keep their data without the name.
async function deleteDriver(id, who) {
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  const by = 'admin:' + (who ? who.username : 'admin');
  return tx(async c => {
    const d = (await c.query('SELECT * FROM drivers WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!d || (who && who.stationId && d.station_id !== who.stationId)) throw new HttpError(404, 'not_found');
    const open = (await c.query("SELECT id FROM requests WHERE driver_id = $1 AND status IN ('assigned','enroute','arrived') FOR UPDATE", [id])).rows.map(x => x.id);
    if (open.length) {
      await c.query("UPDATE requests SET status = 'new', driver_id = NULL, accepted_at = NULL, eta_min = NULL, updated_at = now() WHERE id = ANY($1)", [open]);
      for (const rid of open) await c.query("INSERT INTO request_history (request_id, status, at, by, note) VALUES ($1, 'new', now(), $2, 'intervenant deleted')", [rid, by]);
    }
    await c.query('UPDATE requests SET driver_id = NULL WHERE driver_id = $1', [id]);
    await c.query('DELETE FROM request_offers WHERE driver_id = $1', [id]);
    await c.query('DELETE FROM drivers WHERE id = $1', [id]);
    return { ok: true, reopened: open.length };
  });
}
async function deleteAdmin(id) {
  if (!UUID.test(id)) throw new HttpError(404, 'not_found');
  const r = await pool.query('DELETE FROM admins WHERE id = $1', [id]);
  if (!r.rowCount) throw new HttpError(404, 'not_found');
  return { ok: true };
}


async function stats(S) {
  const n = sql => pool.query(sql);
  const sr = sql => pool.query(sql, [S || null]);   // requests: one station (station account) or all
  const W = `($1::uuid IS NULL OR station_id = $1)`;
  const kv = rows => Object.fromEntries(rows.map(x => [x.k, x.n]));
  const [tot, byStatus, byFault, byType, subStatus, subPack, rev] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total, (count(*) FILTER (WHERE created_at >= ${TODAY_SQL(2)}))::int AS today FROM requests WHERE ${W}`, [S || null, APP_TZ]),
    sr(`SELECT status AS k, count(*)::int AS n FROM requests WHERE ${W} GROUP BY 1`),
    sr(`SELECT fault AS k, count(*)::int AS n FROM requests WHERE ${W} GROUP BY 1`),
    sr(`SELECT payer_type AS k, count(*)::int AS n FROM requests WHERE ${W} GROUP BY 1`),
    n(`SELECT CASE WHEN status = 'active' AND expires_at < now() THEN 'expired' ELSE status END AS k, count(*)::int AS n FROM subscribers GROUP BY 1`),
    n('SELECT pack AS k, count(*)::int AS n FROM subscribers GROUP BY 1'),
    n(`SELECT (SELECT coalesce(sum(amount), 0) FROM subscribers WHERE pay_status = 'paid') AS subs,
              (SELECT coalesce(sum(pay_amount), 0) FROM requests WHERE pay_status = 'paid') AS reqs`)
  ]);
  const ss = kv(subStatus.rows), subsPaid = S ? 0 : Number(rev.rows[0].subs);
  const reqsPaid = S ? Number((await sr(`SELECT coalesce(sum(pay_amount), 0) AS n FROM requests WHERE pay_status = 'paid' AND ${W}`)).rows[0].n) : Number(rev.rows[0].reqs);
  // last 14 days (in APP_TZ): requests created and money collected per day, plus rating, active intervenants, stations, proofs to check
  const [daily, extra] = await Promise.all([
    pool.query(`SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
        (SELECT count(*)::int FROM requests r WHERE ($1::uuid IS NULL OR r.station_id = $1) AND (r.created_at AT TIME ZONE $2)::date = d.day) AS n,
        (SELECT coalesce(sum(r.pay_amount), 0)::int FROM requests r WHERE r.pay_status = 'paid' AND ($1::uuid IS NULL OR r.station_id = $1) AND (r.created_at AT TIME ZONE $2)::date = d.day) AS money
      FROM generate_series(((now() AT TIME ZONE $2)::date - 13), (now() AT TIME ZONE $2)::date, interval '1 day') AS d(day) ORDER BY d.day`, [S || null, APP_TZ]),
    pool.query(`SELECT (SELECT round(avg(fb_rating)::numeric, 1)::float FROM requests WHERE fb_rating IS NOT NULL AND ${W}) AS rating,
        (SELECT count(*)::int FROM requests WHERE fb_rating IS NOT NULL AND ${W}) AS rated,
        (SELECT count(*)::int FROM drivers WHERE active AND ($1::uuid IS NULL OR station_id = $1)) AS drivers,
        (SELECT count(*)::int FROM stations WHERE available AND ($1::uuid IS NULL OR id = $1)) AS stations,
        (SELECT count(*)::int FROM payment_proofs pp WHERE pp.status = 'new') AS proofs`, [S || null])
  ]);
  const ex = extra.rows[0];
  let bc = null;
  if (!S) {
    const b = await pool.query(`SELECT
        (SELECT count(*)::int FROM drivers WHERE is_broadcast) AS members,
        (SELECT count(*)::int FROM drivers WHERE is_broadcast AND active AND (NOT team_sub_required OR team_sub_until > now())) AS ok,
        (SELECT count(*)::int FROM drivers WHERE is_broadcast AND team_sub_required AND team_sub_until IS NULL) AS awaiting,
        (SELECT count(*)::int FROM drivers WHERE is_broadcast AND team_sub_required AND team_sub_until <= now()) AS expired,
        (SELECT count(*)::int FROM drivers WHERE is_broadcast AND NOT active) AS disabled,
        (SELECT count(*)::int FROM broadcast_applications WHERE status = 'pending') AS apps,
        (SELECT count(*)::int FROM team_subscriptions WHERE status = 'pending') AS subs,
        (SELECT coalesce(sum(amount), 0)::int FROM team_subscriptions WHERE status = 'active') AS paid,
        (SELECT count(*)::int FROM requests WHERE broadcast_category_id IS NOT NULL AND broadcast_at >= ${TODAY_SQL(1)}) AS today,
        (SELECT count(*)::int FROM broadcast_replies WHERE updated_at >= ${TODAY_SQL(1)}) AS repliesToday,
        (SELECT count(*)::int FROM broadcast_replies WHERE updated_at >= ${TODAY_SQL(1)} AND available) AS yesToday`, [APP_TZ]);
    const cats = await pool.query(`SELECT bc.nm AS k, count(*)::int AS n FROM driver_categories dc JOIN drivers d ON d.id = dc.driver_id AND d.is_broadcast JOIN broadcast_categories bc ON bc.id = dc.category_id GROUP BY bc.nm ORDER BY 2 DESC LIMIT 8`);
    const top = await pool.query(`SELECT d.nm, count(*) FILTER (WHERE r.available)::int AS yes, count(*)::int AS replies FROM broadcast_replies r JOIN drivers d ON d.id = r.driver_id WHERE r.updated_at >= now() - interval '30 days' GROUP BY d.nm ORDER BY 2 DESC, 3 DESC LIMIT 5`);
    const x = b.rows[0];
    bc = { members: x.members, active: x.ok, awaitingPayment: x.awaiting, expired: x.expired, disabled: x.disabled, pendingApplications: x.apps, pendingSubscriptions: x.subs, subscriptionsPaid: x.paid,
      broadcastsToday: x.today, repliesToday: x.repliesToday, availableToday: x.yesToday, byCategory: cats.rows.map(r => ({ nm: r.k, n: r.n })), topResponders: top.rows.map(r => ({ nm: r.nm, yes: r.yes, replies: r.replies })) };
  }
  return {
    broadcast: bc,
    daily: daily.rows.map(x => ({ day: x.day, n: x.n, money: x.money })),
    extra: { rating: ex.rating, rated: ex.rated, drivers: ex.drivers, stations: ex.stations, proofs: S ? null : ex.proofs, fbMax: FB_MAX },
    requests: { total: tot.rows[0].total, today: tot.rows[0].today, byStatus: kv(byStatus.rows), byFault: kv(byFault.rows), bySubscriberType: kv(byType.rows) },
    subscribers: S ? null : { total: Object.values(ss).reduce((a, x) => a + x, 0), byStatus: ss, byPack: kv(subPack.rows) },
    revenue: { subscribersPaid: subsPaid, requestsPaid: reqsPaid, total: subsPaid + reqsPaid, currency: 'DZD' },
    generatedAt: new Date().toISOString()
  };
}

/* ---- Find a subscription again: name + phone + plate (customer who left before validation) ---- */
async function lookupSubscriber(b, ip) {
  const key = 'lookup:' + ip;
  if (blocked(key, 10)) throw new HttpError(429, 'too_many');   // only failed searches count
  const nm = str(b.nm, 2, 80, 'nm'), ph = phKey(phone(b.ph)), pl = plKey(str(b.pl, 3, 20, 'pl'));
  const { rows } = await pool.query('SELECT * FROM subscribers WHERE ph_key = $1 AND pl_key = $2 ORDER BY created_at DESC LIMIT 20', [ph, pl]);
  const match = rows.filter(s => nameKey(s.nm) === nameKey(nm));
  if (!match.length) { count(key, 600000); throw new HttpError(404, 'not_found'); }
  const rank = s => ({ active: 0, pending: 1, suspended: 2, expired: 3 }[subObj(s).effectiveStatus] ?? 4);
  match.sort((a, c) => rank(a) - rank(c) || c.created_at - a.created_at);
  const sp = subPublic(match[0]);
  return { status: sp.status, code: sp.status === 'active' ? sp.code : null, expiresAt: sp.expiresAt, pack: sp.pack, formula: sp.formula };
}

/* ---- Customer feedback (tracking screen, after the job) ---- */
async function giveFeedback(id, b) {
  const rating = int(b.rating, 1, FB_MAX, 'rating');
  const comment = b.comment == null || b.comment === '' ? '' : str(b.comment, 0, 500, 'comment');
  const { rows } = await pool.query(
    `UPDATE requests SET fb_rating = $2, fb_comment = $3, fb_at = now()
     WHERE id = $1 AND status IN ('done', 'cancelled') AND fb_at IS NULL RETURNING fb_rating, fb_at`, [id, rating, comment]);
  if (rows.length) return { rating: rows[0].fb_rating, at: rows[0].fb_at };
  const r = (await pool.query('SELECT status, fb_at FROM requests WHERE id = $1', [id])).rows[0];
  if (!r) throw new HttpError(404, 'not_found');
  throw new HttpError(409, r.fb_at ? 'already_rated' : 'not_finished');
}

/* ---- Online payments: request → provider page → return URL / webhook → verification ---- */
const PAY_ID = /^[A-Za-z0-9_-]{16,40}$/;
async function newOrderNumber(c) {
  // 10 digits: YYDDD + 5-digit counter (unique per day, never reused by a later DB)
  const n = Number((await c.query("SELECT nextval('payment_order_seq') AS n")).rows[0].n);
  const d = new Date(), start = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = Math.floor((d.getTime() - start) / DAY_MS) + 1;
  return String(d.getUTCFullYear() % 100).padStart(2, '0') + String(doy).padStart(3, '0') + String(n % 100000).padStart(5, '0');
}
async function startPayment(b) {
  if (!PAY.online) throw new HttpError(409, 'payments_off');
  let kind, amount, method, requestId = null, subscriberId = null, label;
  if (typeof b.requestId === 'string' && /^[A-Za-z0-9_-]{10,40}$/.test(b.requestId)) {
    const r = (await pool.query('SELECT * FROM requests WHERE id = $1', [b.requestId])).rows[0];
    if (!r) throw new HttpError(404, 'not_found');
    if (r.payer_type !== 'guest' || !isCard(r.pay_method)) throw new HttpError(409, 'not_card');
    if (r.pay_status === 'paid') throw new HttpError(409, 'already_paid');
    if (r.status === 'cancelled') throw new HttpError(409, 'closed');
    kind = 'request'; amount = r.pay_amount; method = r.pay_method; requestId = r.id; label = r.ref;
  } else if (b.subscriberTicket || b.subscriberCode) {
    const s = typeof b.subscriberTicket === 'string'
      ? (await pool.query('SELECT * FROM subscribers WHERE ticket = $1', [b.subscriberTicket.slice(0, 60)])).rows[0]
      : (await pool.query('SELECT * FROM subscribers WHERE code = $1', [normCode(b.subscriberCode)])).rows[0];
    if (!s) throw new HttpError(404, 'invalid_code');
    if (!isCard(s.pay_method)) throw new HttpError(409, 'not_card');
    if (s.pay_status === 'paid') throw new HttpError(409, 'already_paid');
    kind = 'subscription'; amount = s.amount; method = s.pay_method; subscriberId = s.id; label = s.code;
  } else bad('target');
  const lang = LANGS.includes(b.lang) ? b.lang : 'fr';
  const id = crypto.randomBytes(16).toString('base64url');
  const orderNumber = await tx(async c => {
    const on = await newOrderNumber(c);
    await c.query(`INSERT INTO payments (id, provider, kind, request_id, subscriber_id, amount, method, status, order_number)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 'created', $8)`, [id, PAY.name, kind, requestId, subscriberId, amount, method, on]);
    return on;
  });
  try {
    const out = await PAY.create({ id, amount, method, orderNumber, label, lang, publicUrl: PUBLIC_URL, returnUrl: `${PUBLIC_URL}/api/pay/return?pid=${id}` });
    await pool.query("UPDATE payments SET status = 'pending', provider_ref = $2, payment_url = $3, raw = $4, updated_at = now() WHERE id = $1", [id, out.providerRef, out.url, out.raw || null]);
    return { id, url: out.url };
  } catch (e) {
    console.error('[scrv] payment request failed:', e.message);
    await pool.query("UPDATE payments SET status = 'error', provider_message = $2, updated_at = now() WHERE id = $1", [id, String(e.message).slice(0, 300)]);
    throw new HttpError(502, 'gateway_error');
  }
}
// Apply a verified result once (row lock: return URL and webhook can arrive at the same time)
async function applyPayment(id, v) {
  return tx(async c => {
    const p = (await c.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p) throw new HttpError(404, 'not_found');
    if (p.status !== 'pending') return p;
    let status = v.status, msg = v.message || null;
    if (status === 'paid' && Number(v.amount) !== p.amount) { status = 'error'; msg = `amount mismatch: paid ${v.amount}, expected ${p.amount}`; }
    const now = new Date();
    const { rows } = await c.query(
      `UPDATE payments SET status = $2, approval_code = coalesce($3, approval_code), provider_message = coalesce($4, provider_message),
         raw = coalesce(raw, '{}'::jsonb) || coalesce($5::jsonb, '{}'::jsonb), checked_at = $6, updated_at = $6,
         paid_at = CASE WHEN $2 = 'paid' THEN $6 ELSE paid_at END
       WHERE id = $1 RETURNING *`, [id, status, v.approvalCode || null, msg, v.raw ? JSON.stringify(v.raw) : null, now]);
    if (status === 'paid') {
      if (p.kind === 'request') await c.query("UPDATE requests SET pay_status = 'paid', updated_at = $2 WHERE id = $1", [p.request_id, now]);
      else {
        const s = (await c.query('SELECT * FROM subscribers WHERE id = $1 FOR UPDATE', [p.subscriber_id])).rows[0];
        let { status: st, activated_at: act, expires_at: exp } = s;
        if (st === 'pending' && AUTO_ACTIVATE) { st = 'active'; act = now; exp = new Date(now.getTime() + s.days * DAY_MS); } // AUTO_ACTIVATE=false: admin still activates
        await c.query("UPDATE subscribers SET pay_status = 'paid', status = $2, activated_at = $3, expires_at = $4, updated_at = $5 WHERE id = $1", [s.id, st, act, exp, now]);
      }
    }
    return rows[0];
  });
}
// Ask the provider for the real result (Payment Verification). Never trusts URL parameters.
async function checkPayment(id, minAgeMs = 0) {
  const p = (await pool.query('SELECT * FROM payments WHERE id = $1', [id])).rows[0];
  if (!p) throw new HttpError(404, 'not_found');
  if (p.status !== 'pending' || !PAY.online || p.provider !== PAY.name) return p;
  if (minAgeMs && p.checked_at && Date.now() - p.checked_at.getTime() < minAgeMs) return p;
  try { return await applyPayment(id, await PAY.verify(p)); }
  catch (e) {
    console.error('[scrv] payment check failed:', e.message);
    await pool.query('UPDATE payments SET checked_at = now() WHERE id = $1', [id]);
    return p;
  }
}
async function publicPayment(p) {
  const o = { id: p.id, kind: p.kind, status: p.status, provider: p.provider, amount: p.amount, method: p.method,
    orderNumber: p.order_number, transactionId: p.provider_ref, approvalCode: p.approval_code, message: p.provider_message,
    createdAt: p.created_at, paidAt: p.paid_at };
  if (p.kind === 'request') {
    const r = (await pool.query('SELECT id, ref FROM requests WHERE id = $1', [p.request_id])).rows[0];
    if (r) Object.assign(o, { requestId: r.id, ref: r.ref });
  } else {
    const s = (await pool.query('SELECT * FROM subscribers WHERE id = $1', [p.subscriber_id])).rows[0];
    if (s) { const sp = subPublic(s); Object.assign(o, { code: sp.code, ref: sp.code, ticket: s.ticket || null, sub: sp }); }
  }
  return o;
}
function testPayPage(p, lang) {
  const e = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Paiement de TEST</title>
<style>body{font:15px/1.5 system-ui,sans-serif;background:#f4f3f8;margin:0;display:flex;justify-content:center;padding:24px}main{background:#fff;border-radius:14px;padding:22px;max-width:380px;width:100%;box-shadow:0 2px 12px rgba(0,0,0,.08)}
.w{background:#fdf0d5;color:#9a6200;border-radius:10px;padding:10px;font-weight:700;text-align:center;margin-bottom:14px}.a{font-size:28px;font-weight:800;margin:6px 0 14px}.k{color:#6b6678;font-size:13px}
button{width:100%;border:0;border-radius:12px;padding:14px;font-size:16px;font-weight:700;cursor:pointer;margin-top:10px}.ok{background:#1f8a5b;color:#fff}.no{background:#fbe6e1;color:#b3321d}</style></head>
<body><main><div class="w">PAGE DE PAIEMENT DE TEST<br>Aucun argent réel n’est débité</div>
<div class="k">Montant</div><div class="a">${e(p.amount.toLocaleString('fr-DZ'))} DA</div>
<div class="k">Carte : ${e(p.method === 'cib' ? 'CIB' : 'Edahabia')} · Commande n° ${e(p.order_number)}</div>
<form method="post"><input type="hidden" name="result" value="paid"><button class="ok">Simuler un paiement accepté</button></form>
<form method="post"><input type="hidden" name="result" value="failed"><button class="no">Simuler un paiement refusé</button></form>
</main></body></html>`;
}

/* Time of each step of a job, for the Avis tab.
   - "new" = creation, or the last time the job was put back to "new" (reopened / unassigned).
   - Steps are measured on the LAST forward run of statuses: if a status went backwards
     (e.g. "Terminée" then "Sur place" again, or reassigned after "En route"), only what follows counts.
   - A step reached = the first moment of that run where the job was at that step OR A LATER ONE, so a
     skipped step (e.g. "Nouvelle" straight to "Sur place") gets the time of the next recorded step: its
     duration is 0 and it is listed in "skipped" so the admin panel can mark it. "done" = last "Terminée". */
const STEPS = ['assigned', 'enroute', 'arrived', 'done'];
const RANK = { new: 0, assigned: 1, enroute: 2, arrived: 3, done: 4 };
function stepTimes(history, createdAt) {
  const h = (history || []).filter(x => !String(x.note || '').startsWith('📣')).map(x => ({ status: x.status, at: new Date(x.at) })).filter(x => x.status in RANK);
  let s0 = 0;
  h.forEach((x, i) => { if (x.status === 'new') s0 = i; });
  const cyc = h.slice(s0);
  let run = 1;                                   // start of the last forward run (after the "new" event)
  for (let i = 2; i < cyc.length; i++) if (RANK[cyc[i].status] < RANK[cyc[i - 1].status]) run = i;
  const fwd = cyc.slice(Math.min(run, cyc.length));
  const out = { new: cyc.length && cyc[0].status === 'new' ? cyc[0].at : new Date(createdAt), skipped: [] };
  STEPS.forEach((st, i) => {
    const later = STEPS.slice(i);
    const hit = st === 'done' ? [...fwd].reverse().find(x => x.status === 'done') : fwd.find(x => later.includes(x.status));
    out[st] = hit ? hit.at : null;
    if (hit && !fwd.some(x => x.status === st)) out.skipped.push(st);
  });
  return out;
}

/* ---- Nearest station for the customer (public): road distance and travel time ---- */
// Road distance and time come from an OSRM routing server (OSRM_URL: the public demo server by default, or your own).
// If it cannot be reached the answer is an estimate (straight line x 1.35 at 45 km/h) and is flagged "estimated".
// Only rounded coordinates (about 11 m) leave this server. ROUTING=off skips OSRM and always estimates.
const OSRM_URL = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
const ROUTING = process.env.ROUTING !== 'off';
const TILE_DEFAULT = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILES = {
  url: /^https?:\/\/[^\s"'<>]*\{z\}[^\s"'<>]*\{x\}[^\s"'<>]*\{y\}[^\s"'<>]*$|^https?:\/\/[^\s"'<>]*\{z\}[^\s"'<>]*\{y\}[^\s"'<>]*\{x\}[^\s"'<>]*$/.test(process.env.TILE_URL || '') ? process.env.TILE_URL : TILE_DEFAULT,
  attr: (process.env.TILE_ATTR || '© OpenStreetMap').slice(0, 80)
};
const nearCache = new Map();   // rounded position -> { exp, data }
setInterval(() => { const n = Date.now(); for (const [k, v] of nearCache) if (v.exp < n) nearCache.delete(k); }, 60000).unref();
const round1 = x => Math.round(x * 10) / 10;
function straightKm(a, b) {
  const r = x => x * Math.PI / 180, dl = r(b.lat - a.lat), dn = r(b.lng - a.lng);
  const h = Math.sin(dl / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dn / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}
async function osrmGet(path) {
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 3500);
  try {
    const r = await fetch(OSRM_URL + path, { signal: ac.signal, headers: { 'User-Agent': 'scrv-backend/' + APP_VERSION } });
    if (!r.ok) throw new Error('osrm ' + r.status);
    return await r.json();
  } finally { clearTimeout(to); }
}
async function nearbyStations(lat, lng) {
  const key = lat.toFixed(3) + ',' + lng.toFixed(3), hit = nearCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.data;
  const me = { lat: +lat.toFixed(4), lng: +lng.toFixed(4) };
  const rows = (await pool.query('SELECT id, nm, place, ph, lat, lng FROM stations WHERE available = true')).rows;
  if (!rows.length) return { stations: [], route: null, routing: 'none' };
  const cand = rows.map(r => ({ id: r.id, nm: r.nm, place: r.place, ph: r.ph, lat: r.lat, lng: r.lng, sk: straightKm(me, r) }))
    .sort((a, b) => a.sk - b.sk).slice(0, 3);
  let routing = 'estimate';
  if (ROUTING) {
    try {   // one request gives the road distance and time to the 3 nearest stations
      const coords = [me, ...cand].map(c => c.lng + ',' + c.lat).join(';');
      const t = await osrmGet(`/table/v1/driving/${coords}?sources=0&annotations=duration,distance`);
      if (t.code === 'Ok' && t.durations && t.distances) {
        cand.forEach((c, i) => {
          const d = t.durations[0][i + 1], k = t.distances[0][i + 1];
          if (typeof d === 'number' && typeof k === 'number') { c.min = Math.max(1, Math.round(d / 60)); c.km = round1(k / 1000); c.road = true; }
        });
        routing = 'osrm';
      }
    } catch (e) { /* routing server unreachable: estimate below */ }
  }
  for (const c of cand) if (!c.road) { c.km = round1(c.sk * 1.35); c.min = Math.max(1, Math.round(c.km / 45 * 60)); c.road = false; }
  cand.sort((a, b) => a.min - b.min || a.km - b.km);
  let route = null;
  if (cand[0].road) {   // the line drawn on the map for the nearest station
    try {
      const r = await osrmGet(`/route/v1/driving/${me.lng},${me.lat};${cand[0].lng},${cand[0].lat}?overview=simplified&geometries=geojson`);
      const rt = r.code === 'Ok' && r.routes && r.routes[0];
      if (rt && rt.geometry && Array.isArray(rt.geometry.coordinates)) {
        const pts = rt.geometry.coordinates, step = Math.max(1, Math.ceil(pts.length / 150));
        route = pts.filter((_, i) => i % step === 0 || i === pts.length - 1).map(c => [+c[1].toFixed(5), +c[0].toFixed(5)]);   // [lat, lng]
        if (typeof rt.distance === 'number' && typeof rt.duration === 'number') { cand[0].km = round1(rt.distance / 1000); cand[0].min = Math.max(1, Math.round(rt.duration / 60)); }
      }
    } catch (e) { /* no line, the app draws a dashed straight one */ }
  }
  const data = { routing, route, stations: cand.map(c => ({ id: c.id, nm: c.nm, place: c.place, ph: c.ph, lat: c.lat, lng: c.lng, km: c.km, min: c.min, estimated: !c.road })) };
  nearCache.set(key, { exp: Date.now() + 60000, data });
  return data;
}

/* ---- Router ---- */
async function api(req, res, url) {
  const m = req.method, p = url.pathname, ip = clientIp(req);
  if (m === 'POST' && count('post:' + ip, 60000) > 30) throw new HttpError(429, 'too_many');
  let g;
  if (m === 'GET' && p === '/api/health') {
    try { await pool.query('SELECT 1'); return send(res, 200, { ok: true, version: APP_VERSION }); } catch (e) { return send(res, 503, { ok: false, error: 'db_unavailable' }); }
  }
  if (m === 'POST' && p === '/api/subscribers') return send(res, 201, await createSubscriber(await readBody(req)));
  if (m === 'GET' && p === '/api/subscribers/status') {               // the app waits here for the admin's validation
    const t = url.searchParams.get('ticket') || '';
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(t)) throw new HttpError(404, 'not_found');
    const s = (await pool.query(`SELECT s.*, ${LAST_PROOF('subscriber_id', 's.id')} AS proof FROM subscribers s WHERE s.ticket = $1`, [t])).rows[0];
    if (!s) throw new HttpError(404, 'not_found');
    return send(res, 200, subPublic(s));
  }
  if (m === 'GET' && p === '/api/applications/options') {            // categories the applicant can ask to join
    return send(res, 200, (await pool.query('SELECT id, nm, kind FROM broadcast_categories ORDER BY ord, nm')).rows);
  }
  if (m === 'GET' && p === '/api/join/config') return send(res, 200, await getJoinPage());   // the two activity cards of the Join page
  if (m === 'POST' && p === '/api/applications') return send(res, 201, await createApplication(await readBody(req), ip));
  if (m === 'POST' && p === '/api/applications/track') return send(res, 200, await trackApplication(await readBody(req), ip));
  if (m === 'GET' && p === '/api/applications/status') return send(res, 200, await applicationStatus(url.searchParams.get('ticket') || ''));
  if (m === 'POST' && (g = p.match(/^\/api\/applications\/([A-Za-z0-9_-]{20,40})\/documents$/))) return send(res, 201, await addApplicationDoc(g[1], req, url, ip));
  if (m === 'POST' && p === '/api/subscribers/lookup') return send(res, 200, await lookupSubscriber(await readBody(req), ip));
  if (m === 'POST' && p === '/api/requests') return send(res, 201, await createRequest(await readBody(req), ip));
  const image = m === 'GET' && p.match(/^\/api\/company\/image\/(banner|customer)$/);
  if (image) {
    const data = (await getCompany())[CUSTOMER_IMAGES[image[1]]];
    if (!data) throw new HttpError(404, 'not_found');
    const [head, b64] = data.split(','), bytes = Buffer.from(b64, 'base64');
    res.writeHead(200, { 'Content-Type': head.slice(5, head.indexOf(';')), 'Content-Length': bytes.length, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    return res.end(bytes);
  }
  if (m === 'GET' && p === '/api/config') {
    const { rows: prRows } = await pool.query('SELECT vt, subscriber, days, amount FROM pricing ORDER BY vt, subscriber DESC, days');
    const { rows: faultPriceRows } = await pool.query('SELECT vt, fault, amount, updated_at FROM non_subscriber_fault_pricing ORDER BY vt, fault');
    const { rows: packRows } = await pool.query('SELECT formula, vt, days, amount FROM subscription_pack_pricing ORDER BY formula, vt, days');
    const { rows: formulaRows } = await pool.query('SELECT id, name FROM subscription_formulas WHERE active=true ORDER BY id');
    return send(res, 200, { formulas: formulaRows, pay: { online: !!PAY.online, provider: PAY.name }, fbMax: FB_MAX, proofPm: PROOF_PM, bank: BANK, tiles: TILES, pricing: prRows, faultPricing: faultPriceRows, packs: packRows, company: await publicCompany() });
  }
  if (m === 'GET' && p === '/api/stations/nearby') {   // the customer's map: nearest available stations with distance and time
    if (count('near:' + ip, 60000) > 20) throw new HttpError(429, 'too_many');
    return send(res, 200, await nearbyStations(num(url.searchParams.get('lat'), -90, 90, 'lat'), num(url.searchParams.get('lng'), -180, 180, 'lng')));
  }
  if (m === 'POST' && (g = p.match(/^\/api\/requests\/([A-Za-z0-9_-]{10,40})\/proof$/))) return send(res, 201, await addProof('request', g[1], req, ip));
  if (m === 'POST' && p === '/api/subscribers/proof') {
    const tk = url.searchParams.get('ticket') || '';
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(tk)) throw new HttpError(404, 'not_found');
    return send(res, 201, await addProof('subscription', tk, req, ip));
  }
  if (m === 'GET' && (g = p.match(/^\/api\/requests\/([A-Za-z0-9_-]{10,40})$/))) {
    const r = (await pool.query(`SELECT ${REQ_COLS} ${REQ_FROM} WHERE r.id = $1`, [g[1]])).rows[0];
    if (!r) throw new HttpError(404, 'not_found');
    return send(res, 200, { id: r.id, ref: r.ref, status: r.status, etaMin: r.eta_min, updatedAt: r.updated_at,
      driver: r.driver_id ? { nm: r.driver_name, ph: r.driver_ph } : null,
      payment: r.pay_method ? { method: r.pay_method, amount: r.pay_amount, status: r.pay_status } : null,
      proof: r.proof ? { at: r.proof.at, status: r.proof.status, note: r.proof.note, n: r.proof.n } : null,
      feedback: r.fb_at ? { rating: r.fb_rating, at: r.fb_at } : null });
  }
  if (m === 'POST' && (g = p.match(/^\/api\/requests\/([A-Za-z0-9_-]{10,40})\/feedback$/))) return send(res, 200, await giveFeedback(g[1], await readBody(req)));
  // ---- online payment ----
  if (m === 'POST' && p === '/api/payments') return send(res, 201, await startPayment(await readBody(req)));
  if (m === 'GET' && (g = p.match(/^\/api\/payments\/([A-Za-z0-9_-]{16,40})$/))) return send(res, 200, await publicPayment(await checkPayment(g[1], 8000)));
  if (m === 'GET' && p === '/api/pay/return') {                       // Return URL
    const pid = url.searchParams.get('pid') || '';
    if (PAY_ID.test(pid)) { try { await checkPayment(pid); } catch (e) { if (!(e instanceof HttpError)) console.error('[scrv]', e.message); } }
    res.writeHead(302, { Location: '/?pay=' + encodeURIComponent(pid), 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (m === 'POST' && p === '/api/pay/webhook/chargily') {            // Callback / IPN
    if (PAY.name !== 'chargily') throw new HttpError(404, 'not_found');
    const raw = await readRaw(req, 262144);
    let ev; try { ev = PAY.parseWebhook(raw, req.headers); } catch (e) { throw new HttpError(401, 'bad_signature'); }
    const row = (await pool.query("SELECT id FROM payments WHERE provider = 'chargily' AND provider_ref = $1", [ev.providerRef])).rows[0];
    if (row) await applyPayment(row.id, ev);
    return send(res, 200, { ok: true });
  }
  if ((g = p.match(/^\/api\/pay\/test\/([A-Za-z0-9_-]{16,40})$/)) && PAY.name === 'test') {   // fake provider page
    const pay = (await pool.query("SELECT * FROM payments WHERE id = $1 AND provider = 'test'", [g[1]])).rows[0];
    if (!pay) throw new HttpError(404, 'not_found');
    if (m === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(testPayPage(pay)); }
    if (m === 'POST') {
      const result = new URLSearchParams((await readRaw(req)).toString('utf8')).get('result') === 'paid' ? 'paid' : 'failed';
      if (pay.status === 'pending') await pool.query("UPDATE payments SET raw = coalesce(raw, '{}'::jsonb) || $2::jsonb WHERE id = $1", [pay.id, JSON.stringify({ test_result: result })]);
      res.writeHead(303, { Location: `/api/pay/return?pid=${pay.id}` });
      return res.end();
    }
  }
  if (m === 'POST' && p === '/api/driver/login') return send(res, 200, await driverLogin(await readBody(req), ip));
  if (m === 'POST' && (p === '/api/entry' || p === '/api/driver/entry')) return send(res, 200, await entryLogin(await readBody(req), ip));      // one login for members and applicants
  if (p.startsWith('/api/driver/')) {
    const d = await authDriver(req);
    req._actor = { type: d.is_broadcast ? 'broadcast' : 'intervenant', id: d.id, name: d.nm };
    if (m === 'POST' && (g = p.match(/^\/api\/driver\/requests\/([A-Za-z0-9_-]{10,40})\/completion-proof$/))) return send(res, 201, await addCompletionProof(d, g[1], req, url));
    if (m === 'POST' && p === '/api/driver/subscription/proof') return send(res, 201, await addTeamSubProof(d, req, ip));
    if (p === '/api/driver/subscription') {
      if (m === 'GET') return send(res, 200, await driverSubscription(d));
      if (m === 'POST') return send(res, 201, await driverSubscribe(d, await readBody(req)));
      if (m === 'DELETE') return send(res, 200, await driverSubCancel(d));
      throw new HttpError(405, 'method');
    }
    if (m === 'GET' && p === '/api/driver/requests') {
      const { rows } = await pool.query(
        `SELECT ${REQ_COLS}, (SELECT o.status FROM request_offers o WHERE o.request_id = r.id AND o.driver_id = $1) AS my_offer ${REQ_FROM}
         WHERE (r.driver_id = $1 AND (r.status = ANY($2) OR r.updated_at >= ${TODAY_SQL(3)}))
            OR (NOT $5::boolean AND (r.broadcast_category_id IS NULL OR EXISTS (SELECT 1 FROM broadcast_categories bc WHERE bc.id = r.broadcast_category_id AND bc.kind = 'service')) AND r.driver_id IS NULL AND r.status = 'new' AND ($4::uuid IS NULL OR r.station_id = $4))
            OR ($5::boolean AND r.broadcast_category_id IS NOT NULL
                AND ((r.driver_id IS NULL AND r.status = 'new') OR (r.status = ANY($2) AND EXISTS (SELECT 1 FROM broadcast_categories bk WHERE bk.id = r.broadcast_category_id AND bk.kind = 'service')))
                AND EXISTS (SELECT 1 FROM driver_categories dc WHERE dc.driver_id = $1 AND dc.category_id = r.broadcast_category_id))
         ORDER BY r.seq DESC`, [d.id, OPEN, APP_TZ, d.station_id || null, !!d.is_broadcast]);
      const st = d.station_id ? (await pool.query('SELECT nm, place FROM stations WHERE id = $1', [d.station_id])).rows[0] : null;
      const sub = teamSubState(d);        // a member whose subscription ran out keeps his own missions but no longer sees the pool
      sub.pending = sub.required && !!(await pool.query("SELECT 1 FROM team_subscriptions WHERE driver_id = $1 AND status = 'pending'", [d.id])).rowCount;
      const categories = d.is_broadcast ? (await pool.query(`SELECT bc.nm, bc.kind FROM driver_categories dc JOIN broadcast_categories bc ON bc.id = dc.category_id WHERE dc.driver_id = $1 ORDER BY bc.ord, bc.nm`, [d.id])).rows : [];
      const mineReplies = new Map((await pool.query('SELECT request_id, available, note, photo IS NOT NULL AS has_photo, updated_at FROM broadcast_replies WHERE driver_id = $1', [d.id])).rows.map(x => [x.request_id, x]));
      // his record: every proposal is an initiative (refused ones too); only a withdrawn proposal does not count
      const rec = (await pool.query(`SELECT (count(*) FILTER (WHERE status <> 'withdrawn'))::int AS initiatives, (count(*) FILTER (WHERE status = 'accepted'))::int AS accepted,
          (count(*) FILTER (WHERE status = 'refused'))::int AS refused,
          (SELECT count(*)::int FROM requests q WHERE q.driver_id = $1 AND q.status = 'done') AS done
        FROM request_offers WHERE driver_id = $1`, [d.id])).rows[0];
      return send(res, 200, { driver: { ...pubDriver(d), isBroadcast: !!d.is_broadcast, sub, categories: categories.map(x => x.nm), serviceOnly: categories.length > 0 && categories.every(x => x.kind === 'service'), station: st || null }, stats: rec,
        requests: (sub.payOnly ? [] : sub.blocked ? rows.filter(x => x.driver_id === d.id) : rows).map(row => {
          const r = reqObj(row);
          if (!(d.is_broadcast && r.broadcastService && r.driverId !== d.id)) return { ...driverView(r, r.driverId === d.id), offer: row.my_offer || null };
          const x = mineReplies.get(r.id);   // a service only needs the vehicle and the question: no customer position
          return { ...driverView(r, false), location: null, replyOnly: true, askedAt: r.broadcastAt,
            reply: x ? { available: x.available, note: x.note, hasPhoto: x.has_photo, outdated: !!r.broadcastAt && x.updated_at < new Date(r.broadcastAt) } : null };
        }) });
    }
    if (m === 'POST' && (g = p.match(/^\/api\/driver\/requests\/([A-Za-z0-9_-]{10,40})\/reply$/))) return send(res, 201, await addBroadcastReply(d, g[1], req, url));
    if (m === 'PATCH' && (g = p.match(/^\/api\/driver\/requests\/([A-Za-z0-9_-]{10,40})$/))) return send(res, 200, await driverPatchRequest(d, g[1], await readBody(req)));
    throw new HttpError(404, 'not_found');
  }
  if (m === 'POST' && p === '/api/admin/login') return send(res, 200, await adminLogin(await readBody(req), ip));
  if (p.startsWith('/api/admin/')) {
    const who = await authAdmin(req);
    if (who) req._actor = { type: 'admin', id: who.id || 'root', name: who.nm || who.username };
    if (!who) { if (count('adminfail:' + ip, 600000) > 20) throw new HttpError(429, 'too_many'); throw new HttpError(401, 'unauthorized'); }
    if (m === 'GET' && p === '/api/admin/me') return send(res, 200, meOf(who));
    const S = who.stationId || null;
    enforceAdminPermission(who,m,p);
    if (/^\/api\/admin\/(subscribers|payments|export\/subscribers\.csv)(\/|$)/.test(p)) globalOnly(who);
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/completion-proofs\/([A-Za-z0-9-]{16,40})$/))) return send(res, 200, await reviewCompletionProof(g[1], await readBody(req), who));
    if (m === 'GET' && (g = p.match(/^\/api\/admin\/completion-proofs\/([A-Za-z0-9-]{16,40})$/))) {
      const q = await pool.query('SELECT jp.mime,jp.data,r.station_id FROM job_completion_proofs jp JOIN requests r ON r.id=jp.request_id WHERE jp.id=$1',[g[1]]);
      const f=q.rows[0]; if(!f || (S && f.station_id!==S)) throw new HttpError(404,'not_found');
      res.writeHead(200,{'Content-Type':f.mime,'Content-Length':f.data.length,'Cache-Control':'no-store','Content-Disposition':'inline'});res.end(f.data);return;
    }
    if (p === '/api/admin/admins' || p.startsWith('/api/admin/admins/')) {           // accounts: main account only
      if (!who.master) throw new HttpError(403, 'master_only');
      if (m === 'GET' && p === '/api/admin/admins') return send(res, 200, (await pool.query('SELECT * FROM admins ORDER BY created_at')).rows.map(pubAdmin));
      if (m === 'POST' && p === '/api/admin/admins') return send(res, 201, await createAdmin(await readBody(req)));
      if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/admins\/([A-Za-z0-9-]+)$/))) return send(res, 200, await patchAdmin(g[1], await readBody(req)));
      if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/admins\/([A-Za-z0-9-]+)$/))) return send(res, 200, await deleteAdmin(g[1]));
      throw new HttpError(404, 'not_found');
    }
    if (p === '/api/admin/stations' || p.startsWith('/api/admin/stations/')) {
      if (m === 'GET' && p === '/api/admin/stations') return send(res, 200, await listStations(S));
      if (m === 'POST' && p === '/api/admin/stations') { globalOnly(who); return send(res, 201, await createStation(await readBody(req))); }
      const sid = (p.match(/^\/api\/admin\/stations\/([0-9a-fA-F-]{36})$/) || [])[1];
      if (sid && S && sid.toLowerCase() !== S) throw new HttpError(403, 'global_only');      // a station account edits only its own station
      if (sid && UUID.test(sid) && m === 'PATCH') return send(res, 200, await patchStation(sid.toLowerCase(), await readBody(req)));
      if (sid && UUID.test(sid) && m === 'DELETE') { globalOnly(who); return send(res, 200, await deleteStation(sid.toLowerCase(), url.searchParams.get('force') === '1')); }
      throw new HttpError(404, 'not_found');
    }
    if (m === 'GET' && p === '/api/admin/proofs') return send(res, 200, await listProofs(url.searchParams, who));
    if ((g = p.match(/^\/api\/admin\/proofs\/([A-Za-z0-9_-]{16,40})$/))) {
      if (m === 'PATCH') return send(res, 200, await reviewProof(g[1], await readBody(req), who));
      if (m === 'GET') {
        const f = await proofFile(g[1], who);
        res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': f.size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `inline; filename="preuve-${f.id}.${{ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[f.mime]}"` });
        return res.end(f.data);
      }
    }
    if (m === 'GET' && p === '/api/admin/requests') {
      const st = url.searchParams.get('status') || null, q = (url.searchParams.get('q') || '').toLowerCase();
      const lim = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 200, 1), 1000);
      const { rows } = await pool.query(
        `SELECT ${REQ_COLS}, ${REQ_HISTORY}, ${REQ_OFFERS},
           (SELECT count(*)::int FROM requests x WHERE x.ph_key = r.ph_key AND ${SEES('x', 4)}) AS ph_count,
           (SELECT count(*)::int FROM requests x WHERE x.pl_key = r.pl_key AND ${SEES('x', 4)}) AS pl_count
         ${REQ_FROM}
         WHERE ($1::text IS NULL OR r.status = $1) AND ${SEES('r', 4)}
           AND ($2 = '' OR strpos(lower(r.ref), $2) > 0 OR strpos(lower(r.payer_nm), $2) > 0 OR strpos(lower(r.payer_ph), $2) > 0
                OR strpos(lower(r.payer_pl), $2) > 0 OR strpos(lower(coalesce(r.payer_code, '')), $2) > 0)
         ORDER BY r.seq DESC LIMIT $3`, [st, q, lim, S]);
      return send(res, 200, rows.map(reqObj));
    }
    if (m === 'GET' && (g = p.match(/^\/api\/admin\/broadcast-replies\/([0-9a-fA-F-]{36})\/photo$/))) {
      const f = (await pool.query(`SELECT br.mime, br.photo FROM broadcast_replies br JOIN requests r ON r.id = br.request_id WHERE br.id = $1 AND ${SEES('r', 2)}`, [g[1].toLowerCase(), S])).rows[0];
      if (!f || !f.photo) throw new HttpError(404, 'not_found');
      res.writeHead(200, { 'Content-Type': f.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(f.photo);
    }
    if (m === 'GET' && p === '/api/admin/history') {                 // all requests of one person (phone) or one car (plate)
      const by = url.searchParams.get('by'), key = String(url.searchParams.get('key') || '').slice(0, 40);
      if (!['ph', 'pl'].includes(by) || !key) bad('by');
      const { rows } = await pool.query(
        `SELECT ${REQ_COLS}, ${REQ_HISTORY} ${REQ_FROM} WHERE r.${by === 'ph' ? 'ph_key' : 'pl_key'} = $1 AND ${SEES('r', 2)} ORDER BY r.seq DESC LIMIT 500`, [key, S]);
      return send(res, 200, rows.map(reqObj));
    }
    if (m === 'GET' && p === '/api/admin/feedback') {                // feedback + time of every step
      const { rows } = await pool.query(
        `SELECT r.id, r.ref, r.status, r.fault, r.payer_type, r.payer_nm, r.payer_ph, r.payer_pl, r.payer_vt, r.created_at,
                r.fb_rating, r.fb_comment, r.fb_at, r.broadcast_category_id, bc.nm AS broadcast_type, d.nm AS driver_name, ${REQ_HISTORY}
         FROM requests r LEFT JOIN drivers d ON d.id = r.driver_id LEFT JOIN broadcast_categories bc ON bc.id = r.broadcast_category_id
         WHERE (r.fb_at IS NOT NULL OR r.status = 'done') AND ($1::uuid IS NULL OR r.station_id = $1)
         ORDER BY coalesce(r.fb_at, r.updated_at) DESC LIMIT 1000`, [S]);
      return send(res, 200, { fbMax: FB_MAX, rows: rows.map(r => {
        const t = stepTimes(r.history, r.created_at);
        return {
          id: r.id, ref: r.ref, status: r.status, fault: r.fault, payerType: r.payer_type, nm: r.payer_nm, ph: r.payer_ph, pl: r.payer_pl, vt: r.payer_vt, isBroadcast: !!r.broadcast_category_id, broadcastType: r.broadcast_type || null,
          driverName: r.driver_name, createdAt: r.created_at, rating: r.fb_rating, comment: r.fb_comment, feedbackAt: r.fb_at,
          newAt: t.new, assignedAt: t.assigned, enrouteAt: t.enroute, arrivedAt: t.arrived, doneAt: t.done, skipped: t.skipped };
      }) });
    }
    if (m === 'GET' && p === '/api/admin/payments') {
      const { rows } = await pool.query(
        `SELECT p.*, r.ref AS request_ref, s.code AS sub_code, coalesce(r.payer_nm, s.nm) AS payer_nm
         FROM payments p LEFT JOIN requests r ON r.id = p.request_id LEFT JOIN subscribers s ON s.id = p.subscriber_id
         ORDER BY p.created_at DESC LIMIT 1000`);
      return send(res, 200, { provider: PAY.name, rows: rows.map(x => ({
        id: x.id, kind: x.kind, ref: x.request_ref || x.sub_code, nm: x.payer_nm, provider: x.provider, amount: x.amount, method: x.method,
        status: x.status, orderNumber: x.order_number, transactionId: x.provider_ref, approvalCode: x.approval_code, message: x.provider_message,
        createdAt: x.created_at, paidAt: x.paid_at, checkedAt: x.checked_at })) });
    }
    if (m === 'POST' && (g = p.match(/^\/api\/admin\/payments\/([A-Za-z0-9_-]{16,40})\/verify$/))) {
      const x = await checkPayment(g[1]);
      return send(res, 200, { id: x.id, status: x.status, message: x.provider_message });
    }
    if (m === 'GET' && p === '/api/admin/subscribers') {
      const q = (url.searchParams.get('q') || '').toLowerCase(), st = url.searchParams.get('status');
      const { rows } = await pool.query(
        `SELECT s.*, ${LAST_PROOF('subscriber_id', 's.id')} AS proof FROM subscribers s
         WHERE $1 = '' OR strpos(lower(code), $1) > 0 OR strpos(lower(nm), $1) > 0 OR strpos(lower(ph), $1) > 0 OR strpos(lower(pl), $1) > 0
         ORDER BY created_at DESC, code`, [q]);
      return send(res, 200, rows.map(subObj).filter(s => !st || s.effectiveStatus === st));
    }
    if (m === 'GET' && (g = p.match(/^\/api\/admin\/subscribers\/([A-Za-z0-9-]+)$/))) {
      const s = (await pool.query('SELECT * FROM subscribers WHERE code = $1', [g[1].toUpperCase()])).rows[0];
      if (!s) throw new HttpError(404, 'not_found');
      const { rows } = await pool.query(`SELECT ${REQ_COLS}, ${REQ_HISTORY} ${REQ_FROM} WHERE r.subscriber_id = $1 ORDER BY r.seq DESC`, [s.id]);
      return send(res, 200, { ...subObj(s), requests: rows.map(reqObj) });
    }
    if (p === '/api/admin/broadcast-applications' || p.startsWith('/api/admin/broadcast-applications/')) {   // join requests: general administrators only
      globalOnly(who);
      if (m === 'GET' && p === '/api/admin/broadcast-applications') return send(res, 200, await listApplications(url.searchParams));
      if (m === 'GET' && (g = p.match(/^\/api\/admin\/broadcast-applications\/([0-9a-fA-F-]{36})\/sms-text$/))) return send(res, 200, await applicationSmsText(g[1]));
      if (m === 'GET' && (g = p.match(/^\/api\/admin\/broadcast-applications\/([0-9a-fA-F-]{36})\/documents\/([A-Za-z0-9_-]{10,40})$/))) {
        const f = (await pool.query('SELECT mime, data FROM broadcast_application_docs WHERE id = $2 AND application_id = $1', [g[1].toLowerCase(), g[2]])).rows[0];
        if (!f) throw new HttpError(404, 'not_found');
        res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': f.data.length, 'Cache-Control': 'no-store', 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" });
        res.end(f.data); return;
      }
      if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/broadcast-applications\/([0-9a-fA-F-]{36})\/approve$/))) return send(res, 200, await approveApplication(g[1], await readBody(req), who));
      if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/broadcast-applications\/([0-9a-fA-F-]{36})\/reject$/))) return send(res, 200, await rejectApplication(g[1], await readBody(req), who));
      if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/broadcast-applications\/([0-9a-fA-F-]{36})$/))) {
        const { rowCount } = await pool.query("DELETE FROM broadcast_applications WHERE id = $1 AND status <> 'pending'", [g[1].toLowerCase()]);
        if (!rowCount) throw new HttpError(409, 'still_pending');
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'not_found');
    }
    if (m === 'GET' && p === '/api/admin/broadcast-drivers') {
      const { rows } = await pool.query(
        `SELECT d.*, st.nm AS station_nm,
                (SELECT count(*)::int FROM requests r WHERE r.driver_id = d.id AND r.status = ANY($1)) AS open_jobs,
                (SELECT count(*)::int FROM requests r WHERE r.driver_id = d.id AND r.status = 'done') AS done_jobs,
                (SELECT count(*)::int FROM request_offers o WHERE o.driver_id = d.id AND o.status <> 'withdrawn') AS initiatives,
                (SELECT count(*)::int FROM request_offers o WHERE o.driver_id = d.id AND o.status = 'accepted') AS offers_accepted,
                (SELECT count(*)::int FROM request_offers o WHERE o.driver_id = d.id AND o.status = 'refused') AS offers_refused,
                (SELECT json_build_object('id', s.id, 'planNm', s.plan_nm, 'days', s.days, 'amount', s.amount, 'method', s.method, 'createdAt', s.created_at,
                     'proofs', (SELECT COALESCE(json_agg(json_build_object('id', p.id, 'mime', p.mime, 'at', p.created_at) ORDER BY p.created_at), '[]'::json) FROM team_sub_proofs p WHERE p.sub_id = s.id))
                   FROM team_subscriptions s WHERE s.driver_id = d.id AND s.status = 'pending') AS sub_pending
         FROM drivers d LEFT JOIN stations st ON st.id=d.station_id
         WHERE d.is_broadcast = true AND ($2::uuid IS NULL OR d.station_id = $2)
         ORDER BY d.created_at DESC`, [OPEN, S]);
      const { rows: dcRows } = await pool.query('SELECT dc.driver_id, dc.category_id FROM driver_categories dc');
      const catMap = {}; for (const dc of dcRows) (catMap[dc.driver_id] = catMap[dc.driver_id] || []).push(dc.category_id);
      return send(res, 200, rows.map(d => ({ ...pubDriver(d), stationNm: d.station_nm || null, openJobs: d.open_jobs, doneJobs: d.done_jobs, initiatives: d.initiatives, offersAccepted: d.offers_accepted, offersRefused: d.offers_refused, categories: catMap[d.id] || [], sub: { ...teamSubState(d), pending: d.sub_pending || null } })));
    }
    if (m === 'POST' && p === '/api/admin/broadcast-drivers') return send(res, 201, await createBroadcastDriver(await readBody(req), who));
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/broadcast-drivers\/([0-9a-fA-F-]{36})$/))) {
      const id = g[1].toLowerCase();
      const existing = (await pool.query('SELECT station_id FROM drivers WHERE id=$1 AND is_broadcast=true', [id])).rows[0];
      if (!existing || (S && existing.station_id !== S)) throw new HttpError(404, 'not_found');
      const body = await readBody(req);
      if (S && 'stationId' in body && body.stationId && body.stationId !== S) throw new HttpError(403, 'other_station');
      if (S) delete body.stationId;
      if ('categories' in body && (!Array.isArray(body.categories) || !body.categories.length)) bad('categories');
      const result = await patchDriver(id, body, who);
      await pool.query('UPDATE drivers SET is_broadcast = true WHERE id = $1', [id]);
      const st = (await pool.query('SELECT nm FROM stations WHERE id=(SELECT station_id FROM drivers WHERE id=$1)', [id])).rows[0];
      return send(res, 200, { ...result, stationNm: st ? st.nm : null });
    }
    if (m === 'POST' && (g = p.match(/^\/api\/admin\/broadcast-drivers\/([0-9a-fA-F-]{36})\/subscription$/))) return send(res, 200, await setDriverSubscription(g[1].toLowerCase(), await readBody(req), who, S));
    if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/broadcast-drivers\/([0-9a-fA-F-]{36})$/))) {
      const id = g[1].toLowerCase();
      const existing = (await pool.query('SELECT station_id FROM drivers WHERE id=$1 AND is_broadcast=true', [id])).rows[0];
      if (!existing || (S && existing.station_id !== S)) throw new HttpError(404, 'not_found');
      return send(res, 200, await deleteDriver(id, who));
    }
    if (m === 'GET' && p === '/api/admin/drivers') {
      const { rows } = await pool.query(
        `SELECT d.*, (SELECT count(*)::int FROM requests r WHERE r.driver_id = d.id AND r.status = ANY($1)) AS open_jobs,
                     (SELECT count(*)::int FROM requests r WHERE r.driver_id = d.id AND r.status = 'done') AS done_jobs,
                     (SELECT count(*)::int FROM request_offers o WHERE o.driver_id = d.id AND o.status <> 'withdrawn') AS initiatives,
                     (SELECT count(*)::int FROM request_offers o WHERE o.driver_id = d.id AND o.status = 'accepted') AS offers_accepted,
                     (SELECT count(*)::int FROM request_offers o WHERE o.driver_id = d.id AND o.status = 'refused') AS offers_refused
         FROM drivers d WHERE d.is_broadcast = false AND ($2::uuid IS NULL OR d.station_id = $2) ORDER BY d.created_at DESC`, [OPEN, S]);
      // attach broadcast categories per driver
      const { rows: dcRows } = await pool.query('SELECT dc.driver_id, dc.category_id FROM driver_categories dc');
      const catMap = {};
      for (const dc of dcRows) { (catMap[dc.driver_id] = catMap[dc.driver_id] || []).push(dc.category_id); }
      return send(res, 200, rows.map(d => ({ ...pubDriver(d), openJobs: d.open_jobs, doneJobs: d.done_jobs, initiatives: d.initiatives, offersAccepted: d.offers_accepted, offersRefused: d.offers_refused, categories: catMap[d.id] || [] })));
    }
    if (m === 'POST' && p === '/api/admin/drivers') return send(res, 201, await createDriver(await readBody(req), who));
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/drivers\/([A-Za-z0-9-]+)$/))) return send(res, 200, await patchDriver(g[1], await readBody(req), who));
    if (m === 'GET' && p === '/api/admin/non-subscriber-fault-pricing') {
      const { rows } = await pool.query('SELECT vt, fault, amount, updated_at FROM non_subscriber_fault_pricing ORDER BY vt, fault');
      return send(res, 200, rows);
    }
    if (m === 'PUT' && p === '/api/admin/non-subscriber-fault-pricing') {
      globalOnly(who);
      let items; try { items = JSON.parse((await readRaw(req)).toString('utf8')); } catch (_) { throw new HttpError(400, 'bad_json'); }
      if (!Array.isArray(items) || !items.length) bad('body');
      const vts = new Set(['car','suv','van','truck','bus']), faults = new Set(FAULTS), seen = new Set();
      const clean = items.map(it => {
        const amount = Number(it && it.amount), vt = String(it && it.vt || ''), fault = String(it && it.fault || '');
        if (!vts.has(vt) || !faults.has(fault) || !Number.isSafeInteger(amount) || amount < 0 || amount > 100000000) bad('item');
        const key = vt+'|'+fault; if (seen.has(key)) bad('duplicate_item'); seen.add(key); return [vt,fault,amount];
      });
      if (clean.length !== vts.size * faults.size) bad('incomplete_pricing');
      await tx(async c => { for (const [vt,fault,amount] of clean) await c.query(
        'INSERT INTO non_subscriber_fault_pricing(vt,fault,amount,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(vt,fault) DO UPDATE SET amount=EXCLUDED.amount,updated_at=now()', [vt,fault,amount]); });
      const { rows } = await pool.query('SELECT vt, fault, amount, updated_at FROM non_subscriber_fault_pricing ORDER BY vt, fault');
      return send(res, 200, rows);
    }
    if (m === 'POST' && p === '/api/admin/company/branding') {
      globalOnly(who);
      let body; try { body = JSON.parse((await readRaw(req, 4300000)).toString('utf8')); } catch (_) { throw new HttpError(400, 'bad_json'); }
      return send(res, 200, await saveCompanyLogo(body.kind, body.data));
    }
    if (m === 'PUT' && p === '/api/admin/company') {
      globalOnly(who);
      return send(res, 200, await saveCompany(await readBody(req)));
    }
    if (p === '/api/admin/join-page') {      // Join page cards: general administrators only
      globalOnly(who);
      if (m === 'GET') return send(res, 200, await getJoinPage());
      if (m === 'PUT') {
        let body; try { body = JSON.parse((await readRaw(req, 600000)).toString('utf8')); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, 'bad_json'); }
        return send(res, 200, await saveJoinPage(body));
      }
      throw new HttpError(405, 'method');
    }
    if (p === '/api/admin/app-config') {      // payment account, online card payment, intervenant application on/off
      globalOnly(who);
      if (m === 'GET') return send(res, 200, await getAppCfg());
      if (m === 'PUT') return send(res, 200, await saveAppCfg(await readBody(req)));
      throw new HttpError(405, 'method');
    }
    if (p === '/api/admin/sms') {
      if (m === 'GET') return send(res, 200, await getSmsAdmin());
      if (m === 'PUT') { globalOnly(who); return send(res, 200, await saveSmsAdmin(await readBody(req))); }
      throw new HttpError(405, 'method');
    }
    if (p === '/api/admin/sms/gateway') {
      if (m === 'PUT') { globalOnly(who); return send(res, 200, await saveSmsGateway(await readBody(req))); }
      throw new HttpError(405, 'method');
    }
    if (m === 'POST' && p === '/api/admin/sms/test') { globalOnly(who); return send(res, 200, await smsTest(await readBody(req), ip)); }
    if (p === '/api/admin/service-area') {
      if (m === 'GET') return send(res, 200, await getServiceArea());
      if (m === 'PUT') { globalOnly(who); return send(res, 200, await saveServiceArea(await readBody(req))); }
      throw new HttpError(405, 'method');
    }
    if (p === '/api/admin/team-plans') {
      if (m === 'GET') return send(res, 200, await getTeamPlans());
      if (m === 'PUT') { globalOnly(who); return send(res, 200, await saveTeamPlans(await readBody(req))); }
      throw new HttpError(405, 'method');
    }
    if (m === 'GET' && (g = p.match(/^\/api\/admin\/team-sub-proofs\/([A-Za-z0-9_-]{16,40})$/))) {
      const f = await teamSubProofFile(g[1], S);
      res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': f.size, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `inline; filename="preuve-abonnement-${f.id}.${{ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[f.mime]}"` });
      return res.end(f.data);
    }
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/team-subscriptions\/([0-9a-fA-F-]{36})$/))) return send(res, 200, await decideTeamSub(g[1], await readBody(req), who, S));
    if (m === 'GET' && p === '/api/admin/pricing') {
      const { rows } = await pool.query('SELECT id, vt, subscriber, days, amount FROM pricing ORDER BY vt, subscriber DESC, days');
      return send(res, 200, rows);
    }
    if (m === 'PUT' && p === '/api/admin/pricing') {
      globalOnly(who);
      // Pricing is intentionally sent as a JSON array; readBody() is for object payloads.
      let items;
      try { items = JSON.parse((await readRaw(req)).toString('utf8')); }
      catch (e) { throw new HttpError(400, 'bad_json'); }
      if (!Array.isArray(items) || !items.length) bad('body');
      const allowedVts = new Set(['camion', 'truck', 'bus', 'car', 'suv', 'van']);
      const seen = new Set();
      const clean = items.map(it => {
        const days = Number(it && it.days), amount = Number(it && it.amount);
        if (!it || !allowedVts.has(it.vt) || typeof it.subscriber !== 'boolean' || !Number.isSafeInteger(days) || days < 1 || days > 3650 || !Number.isSafeInteger(amount) || amount < 0 || amount > 100000000) bad('item');
        const key = `${it.vt}|${it.subscriber}|${days}`;
        if (seen.has(key)) bad('duplicate_item');
        seen.add(key);
        return [it.vt, it.subscriber, days, amount];
      });
      // One transaction: a failed row cannot leave a partially updated price list.
      await tx(async c => {
        for (const [vt, subscriber, days, amount] of clean) {
          await c.query('INSERT INTO pricing (vt, subscriber, days, amount) VALUES ($1,$2,$3,$4) ON CONFLICT (vt, subscriber, days) DO UPDATE SET amount = EXCLUDED.amount',
            [vt, subscriber, days, amount]);
        }
      });
      const { rows } = await pool.query('SELECT id, vt, subscriber, days, amount FROM pricing ORDER BY vt, subscriber DESC, days');
      return send(res, 200, rows);
    }
    if (m === 'GET' && p === '/api/admin/subscription-packs') {
      const { rows } = await pool.query('SELECT formula, vt, days, amount FROM subscription_pack_pricing ORDER BY formula, vt, days');
      return send(res, 200, rows);
    }
    if (m === 'PUT' && p === '/api/admin/subscription-packs') {
      globalOnly(who);
      let items; try { items = JSON.parse((await readRaw(req)).toString('utf8')); } catch (_) { throw new HttpError(400, 'bad_json'); }
      if (!Array.isArray(items) || !items.length) bad('body');
      const seen = new Set();
      const clean = items.map(it => {
        const formula=Number(it&&it.formula), days=Number(it&&it.days), amount=Number(it&&it.amount), vt=String(it&&it.vt||'');
        if (!Number.isSafeInteger(formula)||formula<1||!['car','suv','van','truck','bus'].includes(vt)||![1,7,30].includes(days)||!Number.isSafeInteger(amount)||amount<0||amount>100000000) bad('item');
        const key=[formula,vt,days].join('|'); if(seen.has(key)) bad('duplicate_item'); seen.add(key); return [formula,vt,days,amount];
      });
      await tx(async c=>{ for(const [formula,vt,days,amount] of clean) await c.query('INSERT INTO subscription_pack_pricing (formula,vt,days,amount) VALUES ($1,$2,$3,$4) ON CONFLICT (formula,vt,days) DO UPDATE SET amount=EXCLUDED.amount',[formula,vt,days,amount]); });
      const { rows }=await pool.query('SELECT formula,vt,days,amount FROM subscription_pack_pricing ORDER BY formula,vt,days'); return send(res,200,rows);
    }
    if (m === 'GET' && p === '/api/admin/subscription-formulas') {
      const {rows}=await pool.query('SELECT id,name FROM subscription_formulas WHERE active=true ORDER BY id'); return send(res,200,rows);
    }
    if (m === 'POST' && p === '/api/admin/subscription-formulas') {
      globalOnly(who); const b2=await readBody(req); const name=str(b2.name,3,120,'name');
      const {rows}=await pool.query('INSERT INTO subscription_formulas(name) VALUES($1) RETURNING id,name',[name]);
      const id=rows[0].id; await tx(async c=>{for(const vt of ['car','suv','van','truck','bus'])for(const days of [1,7,30])await c.query('INSERT INTO subscription_pack_pricing(formula,vt,days,amount) VALUES($1,$2,$3,0) ON CONFLICT DO NOTHING',[id,vt,days]);});
      return send(res,201,rows[0]);
    }
    if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/subscription-formulas\/(\d+)$/))) {
      globalOnly(who); const id=Number(g[1]);
      // Soft-delete: keep historical prices and existing subscriber records intact.
      const {rowCount}=await pool.query('UPDATE subscription_formulas SET active=false WHERE id=$1 AND active=true',[id]);
      if(!rowCount) throw new HttpError(404,'not_found');
      return send(res,200,{ok:true,id});
    }
    // ---- Broadcast categories CRUD ----
    if (m === 'GET' && p === '/api/admin/broadcast-categories') {
      const { rows } = await pool.query('SELECT id, nm, ord, kind FROM broadcast_categories ORDER BY ord, nm');
      return send(res, 200, rows);
    }
    if (m === 'POST' && p === '/api/admin/broadcast-categories') {
      globalOnly(who);
      const b2 = await readBody(req); const nm = str(b2.nm, 1, 100, 'nm');
      const ord = typeof b2.ord === 'number' ? b2.ord : 0;
      const kind = oneOf(b2.kind || 'intervention', ['intervention', 'service'], 'kind');
      const { rows } = await pool.query('INSERT INTO broadcast_categories (id, nm, ord, kind) VALUES ($1,$2,$3,$4) RETURNING *', [crypto.randomUUID(), nm, ord, kind]);
      return send(res, 201, rows[0]);
    }
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/broadcast-categories\/([0-9a-fA-F-]{36})$/))) {
      globalOnly(who);
      const b2 = await readBody(req); const sets = [], vals = [g[1].toLowerCase()]; let n = 2;
      if ('nm' in b2) { sets.push(`nm = $${n++}`); vals.push(str(b2.nm, 1, 100, 'nm')); }
      if ('ord' in b2) { sets.push(`ord = $${n++}`); vals.push(Number(b2.ord) || 0); }
      if ('kind' in b2) { sets.push(`kind = $${n++}`); vals.push(oneOf(b2.kind, ['intervention', 'service'], 'kind')); }
      if (!sets.length) bad('body');
      const { rows } = await pool.query(`UPDATE broadcast_categories SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, vals);
      if (!rows.length) throw new HttpError(404, 'not_found');
      return send(res, 200, rows[0]);
    }
    if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/broadcast-categories\/([0-9a-fA-F-]{36})$/))) {
      globalOnly(who);
      const { rowCount } = await pool.query('DELETE FROM broadcast_categories WHERE id = $1', [g[1].toLowerCase()]);
      if (!rowCount) throw new HttpError(404, 'not_found');
      return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/admin/journal') return send(res, 200, await journalList(Object.fromEntries(url.searchParams), false));
    if (m === 'GET' && p === '/api/admin/journal/export/csv') {
      const { rows } = await journalList(Object.fromEntries(url.searchParams), true);
      const esc = x => { x = x == null ? '' : String(x); return /[",;\n\r]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; };
      const csv = '\ufeffDate;Acteur;Type;Action;Cible;Résultat;IP;Détail\r\n' + rows.map(r => [new Date(r.at).toLocaleString('fr-FR', { timeZone: APP_TZ }), r.actor_name, r.actor_type, r.action, r.target, r.status, r.ip, r.detail ? JSON.stringify(r.detail) : ''].map(esc).join(';')).join('\r\n');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="journal.csv"', 'Cache-Control': 'no-store' }); return res.end(csv);
    }
    if (m === 'GET' && p === '/api/admin/stats') return send(res, 200, await stats(S));
    if (m === 'GET' && p === '/api/admin/export/requests.csv') {
      const { rows } = await pool.query(`SELECT ${REQ_COLS} ${REQ_FROM} WHERE ($1::uuid IS NULL OR r.station_id = $1) ORDER BY r.seq`, [S]);
      return sendCsv(res, 'requests.csv', toCsv(['ref', 'created', 'status', 'fault', 'payer_type', 'code', 'name', 'phone', 'plate', 'vehicle', 'pay_method', 'pay_amount', 'pay_status', 'eta_min', 'intervenant', 'station', 'lat', 'lng', 'note', 'cancel_reason', 'rating', 'rating_max', 'feedback', 'feedback_at'],
        rows.map(r => [r.ref, r.created_at, r.status, r.fault, r.payer_type, r.payer_code, r.payer_nm, r.payer_ph, r.payer_pl, r.payer_vt, r.pay_method, r.pay_amount, r.pay_status, r.eta_min, r.driver_name, r.st_nm, r.lat, r.lng, r.note, r.cancel_reason, r.fb_rating, r.fb_rating ? FB_MAX : '', r.fb_comment, r.fb_at])));
    }
    if (m === 'GET' && p === '/api/admin/export/subscribers.csv') {
      const { rows } = await pool.query('SELECT * FROM subscribers ORDER BY created_at, code');
      return sendCsv(res, 'subscribers.csv', toCsv(['code', 'created', 'status', 'name', 'phone', 'plate', 'vehicle', 'pack', 'formula', 'amount', 'pay_method', 'pay_status', 'activated', 'expires'],
        rows.map(subObj).map(s => [s.code, s.createdAt, s.effectiveStatus, s.nm, s.ph, s.pl, s.vt, s.pack, s.formula, s.amount, s.payment.method, s.payment.status, s.activatedAt, s.expiresAt])));
    }
    if (m === 'DELETE' && p === '/api/admin/requests') return send(res, 200, await deleteRequests(await readBody(req), S));
    if (m === 'DELETE' && p === '/api/admin/subscribers') return send(res, 200, await deleteSubscribers(await readBody(req)));
    if (m === 'DELETE' && (g = p.match(/^\/api\/admin\/drivers\/([A-Za-z0-9-]+)$/))) return send(res, 200, await deleteDriver(g[1], who));
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/offers\/([0-9]{1,15})$/))) return send(res, 200, await decideOffer(g[1], await readBody(req), who));
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/requests\/([A-Za-z0-9_-]+)$/))) return send(res, 200, await patchRequest(g[1], await readBody(req), who));
    if (m === 'PATCH' && (g = p.match(/^\/api\/admin\/subscribers\/([A-Za-z0-9-]+)$/))) return send(res, 200, await patchSubscriber(g[1], await readBody(req), who));
  }
  throw new HttpError(404, 'not_found');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let rel; try { rel = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': ext === '.html' || ext === '.js' || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=3600' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

const DB_DOWN = /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|57P0[1-3]|08...)$/;
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') res.on('finish', () => { auditWrite(req, res, url).catch(e => console.error('[scrv] journal:', e.message)); });
    if (url.pathname.startsWith('/api/')) await api(req, res, url); else serveStatic(req, res, url);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, field: e.field });
    if (DB_DOWN.test(e.code || '')) { console.error('[scrv] database unavailable:', e.message); return send(res, 503, { error: 'db_unavailable' }); }
    console.error('[scrv]', e); send(res, 500, { error: 'server_error' });
  }
});

async function main() {
  await migrate();
  await reloadSms().catch(e => console.error('[scrv] sms gateway settings:', e.message));
  await reloadAppCfg().catch(e => console.error('[scrv] company settings:', e.message));
  try { await pool.query('SELECT now() AT TIME ZONE $1', [APP_TZ]); }
  catch (e) { throw new Error('APP_TZ is not a valid time zone: ' + APP_TZ); }
  if (!SESSION_SECRET) {
    await pool.query("INSERT INTO settings (key, value) VALUES ('session_secret', $1) ON CONFLICT (key) DO NOTHING", [crypto.randomBytes(32).toString('hex')]);
    SESSION_SECRET = (await pool.query("SELECT value FROM settings WHERE key = 'session_secret'")).rows[0].value;
  }
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') {
      console.error(`[scrv] port ${PORT} is already used — another server (probably the old version) is still running.`);
      console.error('[scrv] stop it first (Ctrl + C in its window, or close it), then start this one again.');
    } else console.error('[scrv] cannot listen:', e.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`[scrv] listening on http://${HOST}:${PORT}  (PostgreSQL, tz ${APP_TZ}, proxy hops ${PROXY_HOPS})`);
    console.log(`[scrv] version ${APP_VERSION}`);
    console.log(`[scrv] online payment: ${PAY.name}${PAY.name === 'test' ? '  — TEST MODE, no real money' : ''}  (return URL base ${PUBLIC_URL})`);
  });
}
main().catch(e => { console.error('[scrv] startup failed:', e.message); process.exit(1); });

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  setTimeout(() => process.exit(1), 10000).unref(); // hard stop if something hangs
  server.close(() => pool.end().finally(() => process.exit(0)));
  if (server.closeIdleConnections) server.closeIdleConnections();
});
