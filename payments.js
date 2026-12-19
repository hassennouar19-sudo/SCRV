'use strict';
/* Online card payment (Edahabia / CIB) — one interface, three providers.

   PAY_PROVIDER=satim     SATIM e-paiement through your bank (CIB + Edahabia)
   PAY_PROVIDER=chargily  Chargily Pay V2 (Edahabia + CIB)
   PAY_PROVIDER=test      built-in fake payment page, NO real money (for trying the flow)
   PAY_PROVIDER=none      (default) no online payment: Dahabia/CIB are hidden in the app

   The 8 elements of the integration:
   1. Merchant ID ........... SATIM_TERMINAL_ID  (Chargily: your account, identified by its key)
   2. API Credentials ....... SATIM_USERNAME + SATIM_PASSWORD  /  CHARGILY_SECRET_KEY
   3. Payment Request ....... create()  → SATIM register.do  /  Chargily POST /checkouts
   4. Payment URL ........... returned by create(); the customer is sent there to pay
   5. Return URL ............ PUBLIC_URL/api/pay/return?pid=…  (customer comes back here)
   6. Callback / IPN ........ PUBLIC_URL/api/pay/webhook/chargily (Chargily, signed).
                              SATIM has no IPN: the server checks the order on return
                              and again whenever the app or the admin asks.
   7. Transaction ID ........ SATIM orderId / Chargily checkout id (+ SATIM approval code)
   8. Payment Verification .. verify() → SATIM confirmOrder.do / Chargily GET /checkouts/{id};
                              the amount is always checked, URL parameters are never trusted. */
const crypto = require('crypto');

let E = process.env;     // settings: process.env, or process.env overlaid with what the administrator saved in the panel
const TIMEOUT = 20000;

class PayError extends Error {}

async function getJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT) });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch (e) { throw new PayError(`provider answered ${r.status} with non-JSON`); }
  if (!r.ok) throw new PayError(`provider answered ${r.status}: ${(j && (j.message || j.errorMessage)) || text.slice(0, 200)}`);
  return j;
}
const provLang = l => (['fr', 'en', 'ar'].includes(l) ? l : 'fr');

/* ---------- built-in test provider ---------- */
const testProvider = {
  name: 'test', online: true, webhook: false,
  async create(p) { return { providerRef: 'TEST-' + crypto.randomBytes(6).toString('hex').toUpperCase(), url: `${p.publicUrl}/api/pay/test/${p.id}`, raw: { test: true } }; },
  async verify(p) {
    const r = p.raw && p.raw.test_result;
    if (r === 'paid') return { status: 'paid', amount: p.amount, approvalCode: 'T' + String(parseInt(p.provider_ref.slice(-5), 16) % 1e6).padStart(6, '0'), message: 'Paiement de test accepté', raw: p.raw };
    if (r === 'failed') return { status: 'failed', message: 'Paiement de test refusé', raw: p.raw };
    return { status: 'pending', raw: p.raw };
  }
};

/* ---------- SATIM (BPC gateway used by CIB / Edahabia) ---------- */
function satimProvider() {
  const base = (E.SATIM_API_URL || 'https://test2.satim.dz/payment/rest').replace(/\/+$/, '');
  const user = E.SATIM_USERNAME, pass = E.SATIM_PASSWORD, terminal = E.SATIM_TERMINAL_ID;
  if (!user || !pass || !terminal) throw new Error('PAY_PROVIDER=satim needs SATIM_USERNAME, SATIM_PASSWORD and SATIM_TERMINAL_ID');
  const call = (op, params) => getJson(`${base}/${op}?${new URLSearchParams({ userName: user, password: pass, ...params })}`);
  return {
    name: 'satim', online: true, webhook: false,
    async create(p) {
      const j = await call('register.do', {
        orderNumber: p.orderNumber,
        amount: String(p.amount * 100),           // centimes
        currency: '012',                          // DZD
        returnUrl: p.returnUrl, failUrl: p.returnUrl,
        language: provLang(p.lang).toUpperCase(),
        description: p.label,
        jsonParams: JSON.stringify({ force_terminal_id: terminal, udf1: p.label })
      });
      const ec = String(j.errorCode ?? j.ErrorCode ?? '0');
      if (ec !== '0' || !j.orderId || !j.formUrl) throw new PayError(`SATIM register refused (code ${ec}): ${j.errorMessage || j.ErrorMessage || 'no orderId'}`);
      return { providerRef: j.orderId, url: j.formUrl, raw: { register: j } };
    },
    async verify(p) {
      const j = await call('confirmOrder.do', { orderId: p.provider_ref, language: 'FR' });
      const os = Number(j.OrderStatus ?? j.orderStatus);
      const prm = j.params || {};
      const resp = prm.respCode ?? prm.respcode;
      const message = prm.respCode_desc || j.actionCodeDescription || j.ErrorMessage || j.errorMessage || '';
      const amount = Number(j.Amount ?? j.amount) / 100;
      const approvalCode = j.approvalCode || j.ApprovalCode || null;
      if (os === 2 && (resp == null || String(resp) === '00')) return { status: 'paid', amount, approvalCode, message, raw: { confirm: j } };
      if (os === 3 || os === 6 || (resp != null && String(resp) !== '00' && os !== 0)) return { status: 'failed', message, raw: { confirm: j } };
      return { status: 'pending', message, raw: { confirm: j } };   // 0 = registered, not paid (yet)
    }
  };
}

/* ---------- Chargily Pay V2 ---------- */
function chargilyProvider() {
  const key = E.CHARGILY_SECRET_KEY;
  if (!key) throw new Error('PAY_PROVIDER=chargily needs CHARGILY_SECRET_KEY');
  const live = (E.CHARGILY_MODE || (key.startsWith('live_') ? 'live' : 'test')) === 'live';
  const base = (E.CHARGILY_API_URL || (live ? 'https://pay.chargily.net/api/v2' : 'https://pay.chargily.net/test/api/v2')).replace(/\/+$/, '');
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' };
  const map = s => (s === 'paid' ? 'paid' : s === 'failed' ? 'failed' : s === 'canceled' ? 'canceled' : 'pending');
  return {
    name: 'chargily', online: true, webhook: true,
    async create(p) {
      const body = {
        amount: p.amount, currency: 'dzd',
        payment_method: p.method === 'cib' ? 'cib' : 'edahabia',
        success_url: p.returnUrl, failure_url: p.returnUrl,
        locale: provLang(p.lang), description: 'S.C.R.V ' + p.label,
        metadata: { payment_id: p.id, ref: p.label }
      };
      if (p.publicUrl.startsWith('https://')) body.webhook_endpoint = p.publicUrl + '/api/pay/webhook/chargily';
      const j = await getJson(base + '/checkouts', { method: 'POST', headers, body: JSON.stringify(body) });
      if (!j.id || !j.checkout_url) throw new PayError('Chargily did not return a checkout');
      return { providerRef: j.id, url: j.checkout_url, raw: { checkout: { id: j.id, status: j.status, livemode: j.livemode } } };
    },
    async verify(p) {
      const j = await getJson(base + '/checkouts/' + encodeURIComponent(p.provider_ref), { headers });
      return { status: map(j.status), amount: Number(j.amount), message: j.status, raw: { checkout: { id: j.id, status: j.status, amount: j.amount, livemode: j.livemode } } };
    },
    // Webhook: header "signature" = hex HMAC-SHA256 of the RAW body with the secret key
    parseWebhook(raw, hdrs) {
      const got = String(hdrs.signature || '');
      const want = crypto.createHmac('sha256', key).update(raw).digest('hex');
      if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw new PayError('bad signature');
      const ev = JSON.parse(raw.toString('utf8'));
      const d = ev && ev.data;
      if (!d || !d.id) throw new PayError('no checkout in event');
      return { providerRef: d.id, status: map(d.status), amount: Number(d.amount), message: ev.type, raw: { webhook: { type: ev.type, id: ev.id, status: d.status } } };
    }
  };
}

function load(env) {
  E = env || process.env;
  const NAME = (E.PAY_PROVIDER || 'none').trim().toLowerCase();
  if (NAME === 'none' || NAME === '') return { name: 'none', online: false };
  if (NAME === 'test') return testProvider;
  if (NAME === 'satim') return satimProvider();
  if (NAME === 'chargily') return chargilyProvider();
  throw new Error('PAY_PROVIDER must be satim, chargily, test or none (got "' + NAME + '")');
}

module.exports = { load, PayError };
