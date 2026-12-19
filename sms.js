'use strict';
/* SMS notifications for S.C.R.V.
   The gateway account stays in the environment (.env): the secrets never go in the database or in the admin screens.

     SMS_PROVIDER      none (default) | twilio | http
     SMS_COUNTRY_CODE  country code used to complete local numbers (0661…  ->  +213661…). Default 213 (Algeria)
     SMS_TIMEOUT_MS    wait for the gateway, default 8000

   twilio:  TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and either TWILIO_FROM (number or sender name)
            or TWILIO_MESSAGING_SERVICE_SID

   http:    any gateway that accepts a web request (most local bulk-SMS providers do)
            SMS_HTTP_URL           e.g. https://gateway.example/send?key=KEY&to={to}&text={text}
            SMS_HTTP_METHOD        GET (default) or POST
            SMS_HTTP_BODY          POST only, e.g. {"to":"{to}","message":"{text}"}
            SMS_HTTP_CONTENT_TYPE  default application/json (application/x-www-form-urlencoded also works)
            SMS_HTTP_HEADERS       JSON object, e.g. {"Authorization":"Bearer KEY"}
            SMS_HTTP_OK_REGEX      optional: the answer must match it (for gateways that reply 200 even on errors)
            SMS_SENDER             value of {from}
            placeholders:  {to} +213661234567   {digits} 213661234567   {local} 0661234567   {text}   {from}      */

const CC = String(process.env.SMS_COUNTRY_CODE || '213').replace(/\D/g, '') || '213';

/* any way of writing a phone number -> +CCXXXXXXXXX, or null when it cannot be a phone number */
function toE164(raw, cc = CC) {
  let s = String(raw == null ? '' : raw).replace(/[\s().-]/g, '');
  if (!s) return null;
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('+')) return /^\+[1-9][0-9]{7,14}$/.test(s) ? s : null;
  if (!/^[0-9]+$/.test(s)) return null;
  if (s.startsWith('0')) s = cc + s.slice(1);
  else if (!s.startsWith(cc)) s = cc + s;                 // 661234567
  const e = '+' + s;
  return /^\+[1-9][0-9]{7,14}$/.test(e) ? e : null;
}

/* the writings of one number that may be stored in the database (0661…, +213661…, 213661…, 00213661…) */
function phoneVariants(raw, cc = CC) {
  const plain = String(raw == null ? '' : raw).replace(/[\s().-]/g, '');
  const out = new Set([plain]);
  const e = toE164(plain, cc);
  if (e && e.startsWith('+' + cc)) {
    const nat = e.slice(1 + cc.length);
    out.add('+' + cc + nat); out.add('0' + nat); out.add(cc + nat); out.add('00' + cc + nat);
  }
  return [...out].filter(Boolean);
}

const EVENTS = ['app_approved', 'app_rejected', 'sub_validated', 'sub_refused'];
const DEFAULT_ON = { app_approved: true, app_rejected: true, sub_validated: true, sub_refused: false };
const LANGS = ['fr', 'en', 'ar'];
const PLACEHOLDERS = ['nm', 'url', 'plan', 'until', 'reason'];
const MAX_TEMPLATE = 320;
const DEFAULTS = {
  fr: {
    app_approved: 'S.C.R.V : {nm}, votre demande est acceptée. Pour activer votre compte, connectez-vous sur {url}/driver.html avec votre téléphone et votre PIN, puis envoyez votre paiement.',
    app_rejected: 'S.C.R.V : {nm}, votre demande d’adhésion n’a pas été retenue. Détails sur {url}/join.html',
    sub_validated: 'S.C.R.V : abonnement {plan} validé, actif jusqu’au {until}.',
    sub_refused: 'S.C.R.V : votre paiement d’abonnement n’a pas été validé. Contactez l’administration.',
  },
  en: {
    app_approved: 'S.C.R.V: {nm}, your request is accepted. To activate your account, sign in at {url}/driver.html with your phone number and PIN, then send your payment.',
    app_rejected: 'S.C.R.V: {nm}, your membership request was not accepted. Details at {url}/join.html',
    sub_validated: 'S.C.R.V: {plan} subscription validated, active until {until}.',
    sub_refused: 'S.C.R.V: your subscription payment was not validated. Please contact the administration.',
  },
  ar: {
    app_approved: 'S.C.R.V: {nm}، تم قبول طلبك. لتفعيل حسابك سجّل الدخول عبر {url}/driver.html برقم هاتفك والرمز السري ثم أرسل الدفع.',
    app_rejected: 'S.C.R.V: {nm}، لم يتم قبول طلب انضمامك. التفاصيل على {url}/join.html',
    sub_validated: 'S.C.R.V: تم تأكيد اشتراك {plan}، ساري حتى {until}.',
    sub_refused: 'S.C.R.V: لم يتم تأكيد دفع اشتراكك. تواصل مع الإدارة.',
  },
};

function render(tpl, vars) {            // {nm} {url} {plan} {until} {reason}; an unknown word between braces is left as typed
  return String(tpl).replace(/\{(\w+)\}/g, (m, k) => (PLACEHOLDERS.includes(k) ? (vars[k] == null ? '' : String(vars[k])) : m)).replace(/[ \t]+/g, ' ').trim();
}

function safeError(e) {                 // short, never contains the gateway URL (it may carry the key)
  if (!e) return 'error';
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'timeout';
  if (e.sms) return String(e.message).slice(0, 200);
  return 'network';
}
const fail = msg => { const e = new Error(msg); e.sms = true; return e; };

function load(env = process.env) {
  const name = String(env.SMS_PROVIDER || 'none').trim().toLowerCase();
  const timeout = Math.max(1000, Math.min(30000, parseInt(env.SMS_TIMEOUT_MS, 10) || 8000));

  if (name === 'twilio') {
    const sid = env.TWILIO_ACCOUNT_SID, token = env.TWILIO_AUTH_TOKEN, from = env.TWILIO_FROM, svc = env.TWILIO_MESSAGING_SERVICE_SID;
    const base = String(env.TWILIO_API_BASE || 'https://api.twilio.com').replace(/\/+$/, '');
    const missing = [!sid && 'TWILIO_ACCOUNT_SID', !token && 'TWILIO_AUTH_TOKEN', !(from || svc) && 'TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID'].filter(Boolean);
    return {
      name, configured: !missing.length, missing,
      async send(to, text) {
        const form = new URLSearchParams({ To: to, Body: text });
        if (svc) form.set('MessagingServiceSid', svc); else form.set('From', from);
        let r;
        try {
          r = await fetch(`${base}/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
            method: 'POST', signal: AbortSignal.timeout(timeout),
            headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
        } catch (e) { throw fail(safeError(e)); }
        let j = {}; try { j = await r.json(); } catch (e) { /* not json */ }
        if (!r.ok) throw fail(`twilio_${j.code || r.status}${j.message ? ': ' + String(j.message).slice(0, 120) : ''}`);
        return { id: j.sid || null };
      },
    };
  }

  if (name === 'http') {
    const url = env.SMS_HTTP_URL, method = String(env.SMS_HTTP_METHOD || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const bodyTpl = env.SMS_HTTP_BODY || '', ctype = env.SMS_HTTP_CONTENT_TYPE || 'application/json';
    let headers = {}; let badHeaders = false;
    if (env.SMS_HTTP_HEADERS) { try { headers = JSON.parse(env.SMS_HTTP_HEADERS); if (!headers || typeof headers !== 'object' || Array.isArray(headers)) throw 0; } catch (e) { badHeaders = true; headers = {}; } }
    let okRe = null; if (env.SMS_HTTP_OK_REGEX) { try { okRe = new RegExp(env.SMS_HTTP_OK_REGEX); } catch (e) { okRe = null; } }
    const missing = [!url && 'SMS_HTTP_URL', method === 'POST' && !bodyTpl && 'SMS_HTTP_BODY', badHeaders && 'SMS_HTTP_HEADERS (invalid JSON)'].filter(Boolean);
    const fill = (tpl, vars, enc) => String(tpl).replace(/\{(to|digits|local|text|from)\}/g, (m, k) => enc(vars[k]));
    return {
      name, configured: !missing.length, missing,
      async send(to, text) {
        const digits = to.slice(1), local = digits.startsWith(CC) ? '0' + digits.slice(CC.length) : digits;
        const vars = { to, digits, local, text, from: env.SMS_SENDER || '' };
        const opt = { method, signal: AbortSignal.timeout(timeout), headers: { ...headers } };
        const target = fill(url, vars, encodeURIComponent);
        if (method === 'POST') {
          const json = /json/i.test(ctype);
          opt.body = fill(bodyTpl, vars, json ? v => JSON.stringify(String(v)).slice(1, -1) : encodeURIComponent);
          if (!Object.keys(opt.headers).some(h => h.toLowerCase() === 'content-type')) opt.headers['Content-Type'] = ctype;
        }
        let r, txt = '';
        try { r = await fetch(target, opt); txt = (await r.text()).slice(0, 400); } catch (e) { throw fail(safeError(e)); }
        if (!r.ok) throw fail(`http_${r.status}${txt ? ': ' + txt.replace(/\s+/g, ' ').slice(0, 100) : ''}`);
        if (okRe && !okRe.test(txt)) throw fail('gateway_refused: ' + txt.replace(/\s+/g, ' ').slice(0, 100));
        return { id: null };
      },
    };
  }

  return { name: 'none', configured: false, missing: [], async send() { throw fail('no_provider'); } };
}

module.exports = { load, toE164, phoneVariants, render, EVENTS, DEFAULT_ON, DEFAULTS, LANGS, PLACEHOLDERS, MAX_TEMPLATE };
