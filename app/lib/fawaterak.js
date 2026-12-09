// Fawaterak (API v3) client: hosted-checkout card payments.
//
// Auth is OAuth client credentials (Bearer on /api/v3/*). The webhook signature is signed with the separate *vendor API key*.
// Env: FAWATERAK_ENV (staging | live, default staging), FAWATERAK_CLIENT_ID, FAWATERAK_CLIENT_SECRET, FAWATERAK_API_KEY.
// Every call is bounded by a timeout; errors carry only short, safe text (never the secrets).
const crypto = require('crypto');

const BASES = { staging: 'https://staging.fawaterk.com', live: 'https://app.fawaterk.com' };
const TIMEOUT_MS = 10000;

function base() {
  // FAWATERAK_BASE_URL is only for pointing tests at a local stand-in; leave it unset in staging and production.
  if (process.env.FAWATERAK_BASE_URL) return process.env.FAWATERAK_BASE_URL.replace(/\/+$/, '');
  return process.env.FAWATERAK_ENV === 'live' ? BASES.live : BASES.staging;
}

// The origin the customer is sent to (the hosted page): needed for the CSP form-action list in server.js.
function origin() { return base(); }

// True when all three credentials are present. The admin toggle only matters once this is true.
function configured() {
  return !!(process.env.FAWATERAK_CLIENT_ID && process.env.FAWATERAK_CLIENT_SECRET && process.env.FAWATERAK_API_KEY);
}

// Skip placing the Sariee order after a verified payment (staging tests): a Sariee order is real and cannot be cancelled.
// Never on the live environment: there a dry run would take real money and place no order.
function dryRun() { return process.env.FAWATERAK_DRY_RUN === '1' && process.env.FAWATERAK_ENV !== 'live'; }

async function request(method, path, { body, token, form } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  else if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base() + path, { method, headers, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let data = null;
  try { data = await res.json(); } catch (_) { /* not JSON */ }
  if (!res.ok) {
    const err = new Error(`Fawaterak ${path} answered ${res.status}${data && data.message ? ': ' + String(data.message).slice(0, 200) : ''}`);
    err.status = res.status; err.body = data;
    throw err;
  }
  return data;
}

// Access token, cached per serverless instance until shortly before it expires.
let cached = null;
async function accessToken(force) {
  if (!force && cached && cached.exp > Date.now() + 30000) return cached.token;
  const d = await request('POST', '/oauth/token', {
    form: { grant_type: 'client_credentials', client_id: process.env.FAWATERAK_CLIENT_ID, client_secret: process.env.FAWATERAK_CLIENT_SECRET },
  });
  if (!d || !d.access_token) throw new Error('Fawaterak did not return an access token');
  cached = { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  return cached.token;
}

// Authenticated call; one retry with a fresh token if the cached one was rejected.
async function api(method, path, body) {
  try {
    return await request(method, path, { body, token: await accessToken() });
  } catch (err) {
    if (err.status !== 401) throw err;
    return request(method, path, { body, token: await accessToken(true) });
  }
}

const egp = (cents) => Math.round(cents) / 100;

// Hosted checkout for one order. `total_cents` is the final amount (items + shipping - discount): it is sent as a single line so
// Fawaterak's total equals ours exactly. Returns { intentKey, url }.
async function createTransaction({ ref, totalCents, customer, urls, label }) {
  const d = await api('POST', '/api/v3/createTransaction', {
    currency: 'EGP',
    cartTotal: egp(totalCents),
    customer: {
      first_name: customer.first_name, last_name: customer.last_name || '-',
      email: customer.email, phone: customer.phone, address: customer.address,
    },
    cartItems: [{ name: label, price: egp(totalCents), quantity: 1 }],
    pay_load: { ref },
    tr_number: ref.slice(0, 12),
    redirectionUrls: { successUrl: urls.success, failUrl: urls.fail, pendingUrl: urls.pending, backUrl: urls.back, webhookUrl: urls.webhook },
    lang: 'en',
  });
  const x = d && d.data;
  if (!x || !x.url || !x.intent_key) throw new Error('Fawaterak did not return a payment link');
  return { intentKey: x.intent_key, url: x.url };
}

// Current state of a payment: { paid: bool, totalCents, status }. This (not the redirect or the webhook body) is what decides
// whether an order is placed.
async function transactionData(intentKey) {
  const d = await api('POST', '/api/v3/getTransactionData', { intent_key: intentKey });
  const x = d && d.data;
  if (!x) throw new Error('Fawaterak returned no transaction data');
  return { paid: Number(x.paid) === 1, totalCents: Math.round(Number(x.total) * 100), currency: x.currency || '', status: x.status_text || '' };
}

// Webhook signature: HMAC-SHA256 over "TransactionId=..&TransactionKey=..&PaymentMethod=.." with the vendor API key.
// Compared in constant time. The caller still confirms with transactionData().
function webhookValid(b) {
  const key = process.env.FAWATERAK_API_KEY;
  const given = String((b && (b.transactionHashKey || b.hashKey)) || '');
  if (!key || !given) return false;
  const text = `TransactionId=${b.transaction_id}&TransactionKey=${b.transaction_key}&PaymentMethod=${b.payment_method}`;
  const want = crypto.createHmac('sha256', key).update(text).digest('hex');
  const a = Buffer.from(want); const c = Buffer.from(given.toLowerCase());
  return a.length === c.length && crypto.timingSafeEqual(a, c);
}

module.exports = { configured, dryRun, origin, createTransaction, transactionData, webhookValid };
