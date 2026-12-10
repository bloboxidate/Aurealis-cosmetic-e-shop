// Fawaterak (API v3) client: hosted-checkout card payments.
//
// Auth is OAuth client credentials (Bearer on /api/v3/*). The webhook signature is signed with the separate *vendor API key*.
// Env: FAWATERAK_ENV (live by default; set to staging to use staging.fawaterk.com), FAWATERAK_CLIENT_ID, FAWATERAK_CLIENT_SECRET, FAWATERAK_API_KEY
// (provider key), optional FAWATERAK_HASH_KEY (hash API key; either may sign webhooks).
// Every call is bounded by a timeout; errors carry only short, safe text (never the secrets).
const crypto = require('crypto');

const BASES = { staging: 'https://staging.fawaterk.com', live: 'https://app.fawaterk.com' };
const TIMEOUT_MS = 10000;

function base() {
  // FAWATERAK_BASE_URL is only for pointing tests at a local stand-in; leave it unset in staging and production.
  if (process.env.FAWATERAK_BASE_URL) return process.env.FAWATERAK_BASE_URL.replace(/\/+$/, '');
  // Live unless FAWATERAK_ENV is explicitly 'staging'.
  return process.env.FAWATERAK_ENV === 'staging' ? BASES.staging : BASES.live;
}

function isLive() { return base() === BASES.live; }

// The origin the customer is sent to (the hosted page): needed for the CSP form-action list in server.js.
function origin() { return base(); }

// The secrets a webhook may be signed with: the vendor/provider API key, and optionally the hash API key (Fawaterak's dashboard
// shows both and it is not obvious which one signs webhooks, so either is accepted; both are secrets only the merchant holds).
function webhookKeys() {
  return [process.env.FAWATERAK_API_KEY, process.env.FAWATERAK_HASH_KEY].map((k) => String(k || '').trim()).filter(Boolean);
}

// True when the OAuth client and at least one webhook key are present. The admin toggle only matters once this is true.
function configured() {
  return !!(process.env.FAWATERAK_CLIENT_ID && process.env.FAWATERAK_CLIENT_SECRET && webhookKeys().length);
}

// Skip placing the Sariee order after a verified payment (staging tests): a Sariee order is real and cannot be cancelled.
// Never on the live environment: there a dry run would take real money and place no order.
function dryRun() { return process.env.FAWATERAK_DRY_RUN === '1' && !isLive(); }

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
  // Trimmed: a value pasted into Vercel with a trailing space or line break looks right in the dashboard but is rejected as a bad client.
  const clientId = String(process.env.FAWATERAK_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.FAWATERAK_CLIENT_SECRET || '').trim();
  let d;
  try {
    d = await request('POST', '/oauth/token', { form: { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret } });
  } catch (err) {
    // Say which server was called and what shape the credentials had (never the values), so a rejected login can be traced
    // to the wrong environment or a mangled env var from Admin -> Problems alone.
    if (err.status) {
      const raw = (n) => String(process.env[n] == null ? '' : process.env[n]);
      err.message += ` [host=${new URL(base()).host} env=${process.env.FAWATERAK_ENV || '(unset)'} idLen=${clientId.length}(raw ${raw('FAWATERAK_CLIENT_ID').length}) secretLen=${clientSecret.length}(raw ${raw('FAWATERAK_CLIENT_SECRET').length}) baseUrlOverride=${!!process.env.FAWATERAK_BASE_URL}]`;
    }
    throw err;
  }
  if (!d || !d.access_token) throw new Error('Fawaterak did not return an access token');
  cached = { token: d.access_token, exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
  return cached.token;
}

// Authenticated call; one retry with a fresh token if the cached one was rejected.
async function api(method, path, body) {
  // One retry for a dropped connection (no HTTP status: a reused idle socket the server just closed, a brief network blip).
  // Safe for every call here: reading a status is idempotent, and a repeated createTransaction only leaves an unused payment link.
  const once = async (force) => {
    try {
      return await request(method, path, { body, token: await accessToken(force) });
    } catch (err) {
      if (err.status || (err.name !== 'TypeError' && err.name !== 'AbortError' && err.name !== 'TimeoutError')) throw err;
      return request(method, path, { body, token: await accessToken(force) });
    }
  };
  try {
    return await once(false);
  } catch (err) {
    if (err.status !== 401) throw err;
    return once(true);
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

// Webhook signature: HMAC-SHA256 over "TransactionId=..&TransactionKey=..&PaymentMethod=.." with the vendor API key (or the hash key).
// Compared in constant time. The caller still confirms with transactionData().
function webhookValid(b) {
  const keys = webhookKeys();
  const given = String((b && (b.transactionHashKey || b.hashKey)) || '');
  if (!keys.length || !given) return false;
  const text = `TransactionId=${b.transaction_id}&TransactionKey=${b.transaction_key}&PaymentMethod=${b.payment_method}`;
  const c = Buffer.from(given.toLowerCase());
  let ok = false;
  for (const key of keys) { // no early exit: every key is always checked
    const a = Buffer.from(crypto.createHmac('sha256', key).update(text).digest('hex'));
    if (a.length === c.length && crypto.timingSafeEqual(a, c)) ok = true;
  }
  return ok;
}

module.exports = { configured, dryRun, isLive, origin, createTransaction, transactionData, webhookValid };
