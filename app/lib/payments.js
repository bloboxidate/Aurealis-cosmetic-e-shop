// Online card payments through Fawaterak: pay first, then place the Sariee order.
//
// Sariee orders cannot be cancelled, so an order is only created after Fawaterak confirms the money. The customer is sent to
// Fawaterak's hosted page; we come back to them by two routes at once (the customer's browser returning, and Fawaterak's paid
// webhook), and both end in fulfil(), which places the order exactly once:
//   awaiting -> placing (claimed by one UPDATE whose row count only one caller can win) -> placed | unplaced
// Everything needed to place the order is stored in pending_payments, because the webhook has no session.
// The customer's Sariee cart is moved into that row when payment starts (the session gets a fresh bag), so the paid cart cannot
// change while they are away. It is handed back if they return without paying (restore()).
const crypto = require('crypto');
const db = require('../db/database');
const fawaterak = require('./fawaterak');
const cart = require('./scart');
const content = require('./content');
const issues = require('./issues');
const { placeOrder } = require('./placeOrder');

const json = (v, fallback) => { try { return JSON.parse(v); } catch (_) { return fallback; } };

// Card is offered when the admin turned it on AND the credentials are in the environment.
function available(payment) {
  return !!(payment && payment.card_enabled && fawaterak.configured());
}

// Send a customer to pay. `ctx` = { f, city, country, t, price, cod }. Returns { url } or { error } (a message safe to show).
async function start(req, ctx, baseUrl) {
  const { f, city, country, t, price, cod } = ctx;
  const ref = crypto.randomBytes(16).toString('hex');
  const slim = {
    f: { email: f.email, mobile: f.mobile, first_name: f.first_name, last_name: f.last_name, street: f.street, building: f.building, city_id: f.city_id },
    city, country, price, cod,
    t: {
      subtotal_cents: t.subtotal_cents, discount_cents: t.discount_cents, promo: t.promo || '',
      items: t.items.map((it) => ({ name: it.name, size: it.size, price_cents: it.price_cents, qty: it.qty })),
    },
  };
  try {
    await db.run(
    'INSERT INTO pending_payments (ref, total_cents, user_id, cart_token, cart_snapshot, form, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [ref, price.total_cents, req.session.userId || null, cart.token(req), JSON.stringify(req.session.sarieeCart || null),
      JSON.stringify({ promo: req.session.promo || '' }), JSON.stringify(slim)]
  );
  } catch (err) {
    // Most likely the pending_payments table does not exist yet (re-run `npm run seed` against the database, DEPLOY.md section 6).
    await issues.log('checkout', 'Could not start a card payment: the payment record could not be saved', { Error: err.message });
    return { error: 'We couldn’t start the card payment right now. Please choose another payment option.' };
  }
  let link;
  try {
    link = await fawaterak.createTransaction({
      ref,
      totalCents: price.total_cents,
      label: 'Auréalis order',
      customer: { first_name: f.first_name, last_name: f.last_name, email: f.email, phone: f.mobile, address: `${f.street}, Bldg ${f.building}, ${city.name}` },
      urls: {
        success: `${baseUrl}/checkout/card/${ref}/success`,
        pending: `${baseUrl}/checkout/card/${ref}/pending`,
        fail: `${baseUrl}/checkout/card/${ref}/fail`,
        back: `${baseUrl}/checkout/card/${ref}/back`,
        webhook: `${baseUrl}/webhooks/fawaterak/paid`,
      },
    });
  } catch (err) {
    await db.run("UPDATE pending_payments SET state = 'failed', updated_at = CURRENT_TIMESTAMP WHERE ref = ?", [ref]);
    await issues.log('checkout', 'Could not start a card payment', { Error: err.message, Customer: `${f.first_name} ${f.last_name}`.trim(), Email: f.email });
    return { error: 'We couldn’t start the card payment right now. Please try again, or choose another payment option.' };
  }
  await db.run('UPDATE pending_payments SET intent_key = ? WHERE ref = ?', [link.intentKey, ref]);
  // Freeze the paid cart: the row now owns it, the session starts a fresh bag.
  await cart.clear(req);
  req.session.pendingPay = ref;
  return { url: link.url };
}

// The customer came back without paying (or opened the bag/checkout while a payment was still open): give the bag back.
async function restore(req) {
  const ref = req.session.pendingPay;
  if (!ref) return false;
  delete req.session.pendingPay;
  const row = await db.get('SELECT state, cart_token, cart_snapshot, form FROM pending_payments WHERE ref = ?', [ref]);
  if (!row || row.state !== 'awaiting') return false;
  // The conditional update decides it: if a payment lands at this very moment, the claim in fulfil() wins and nothing is restored.
  const won = await db.run("UPDATE pending_payments SET state = 'abandoned', updated_at = CURRENT_TIMESTAMP WHERE ref = ? AND state = 'awaiting'", [ref]);
  if (!won.changes) return false;
  req.session.sarieeCartToken = row.cart_token;
  req.session.sarieeCart = json(row.cart_snapshot, null);
  const c = req.session.sarieeCart;
  req.session.cartCount = c && c.calculations ? Number(c.calculations.count_items) || 0 : 0;
  req.session.promo = (json(row.form, {}).promo) || '';
  return true;
}

// Confirm payment with Fawaterak and place the Sariee order, once. Safe to call from any number of racing callers.
// Returns { state, orderId?, order? } where state is: placed | placing | unpaid | unplaced | mismatch | error | unknown.
async function fulfil(ref, baseUrl) {
  const row = await db.get('SELECT * FROM pending_payments WHERE ref = ?', [ref]);
  if (!row) return { state: 'unknown' };
  if (row.state === 'placed') return placedResult(row);
  if (row.state === 'placing') return { state: 'placing' };
  if (row.state === 'unplaced') return { state: 'unplaced' };
  if (row.state === 'failed') return { state: 'unknown' };

  let paid;
  try {
    paid = await fawaterak.transactionData(row.intent_key);
  } catch (err) {
    console.error('[payments] could not check payment %s: %s', ref, err.message);
    return { state: 'error' };
  }
  if (!paid.paid) return { state: 'unpaid' };
  if (paid.totalCents < row.total_cents) {
    await issues.log('checkout', 'Card payment is less than the order total — nothing was placed', {
      Payment: ref, 'Intent key': row.intent_key, 'Paid (cents)': paid.totalCents, 'Expected (cents)': row.total_cents, Currency: paid.currency,
    });
    return { state: 'mismatch' };
  }

  // More than the order total (e.g. Fawaterak fees passed on to the customer) is accepted; say so, the store should know.
  if (paid.totalCents > row.total_cents) console.warn('[payments] %s was paid %d cents for an order of %d', ref, paid.totalCents, row.total_cents);

  // Only one caller can move awaiting/abandoned to placing; everyone else sees changes === 0.
  const claim = await db.run("UPDATE pending_payments SET state = 'placing', updated_at = CURRENT_TIMESTAMP WHERE ref = ? AND state IN ('awaiting', 'abandoned')", [ref]);
  if (!claim.changes) {
    const now = await db.get('SELECT * FROM pending_payments WHERE ref = ?', [ref]);
    return now && now.state === 'placed' ? placedResult(now) : { state: now ? now.state : 'unknown' };
  }

  const snap = json(row.snapshot, {});
  if (fawaterak.dryRun()) {
    // Staging test: the payment is real (test money), the Sariee order is not created.
    console.warn('[payments] FAWATERAK_DRY_RUN: payment %s verified, Sariee order NOT placed', ref);
    await db.run("UPDATE pending_payments SET state = 'placed', sariee_order_id = 'dry-run', updated_at = CURRENT_TIMESTAMP WHERE ref = ?", [ref]);
    return { state: 'placed', orderId: 'dry-run', order: dryOrder(snap) };
  }

  const payment = await content.get('payment');
  let r;
  try {
    r = await placeOrder({
      f: snap.f, city: snap.city, country: snap.country, t: snap.t, price: snap.price, method: 'card', cod: snap.cod,
      cartToken: row.cart_token, userId: row.user_id, baseUrl, payment, extra: { paymentRef: ref },
    });
  } catch (err) {
    r = { ok: false, error: err.message };
  }
  if (!r.ok) {
    await db.run("UPDATE pending_payments SET state = 'unplaced', updated_at = CURRENT_TIMESTAMP WHERE ref = ?", [ref]);
    await issues.log('checkout', 'CARD PAID BUT NO ORDER WAS PLACED — place it by hand or refund', {
      Payment: ref, 'Intent key': row.intent_key, 'Paid (EGP)': row.total_cents / 100,
      Customer: `${snap.f.first_name} ${snap.f.last_name}`.trim(), Email: snap.f.email, Mobile: snap.f.mobile, City: snap.city && snap.city.name,
      Address: `${snap.f.street}, Bldg ${snap.f.building}`,
      Items: (snap.t.items || []).map((it) => `${it.name} x${it.qty}`).join(', '), Error: r.error,
    });
    return { state: 'unplaced' };
  }
  // Keep the confirmation snapshot so a later visit to the return page (or the other caller) can show it.
  await db.run("UPDATE pending_payments SET state = 'placed', sariee_order_id = ?, snapshot = ?, updated_at = CURRENT_TIMESTAMP WHERE ref = ?",
    [String(r.orderId), JSON.stringify({ ...snap, order: r.order }), ref]);
  return { state: 'placed', orderId: r.orderId, order: r.order };
}

function placedResult(row) {
  const snap = json(row.snapshot, {});
  return { state: 'placed', orderId: row.sariee_order_id, order: snap.order || null };
}

function dryOrder(snap) {
  return {
    order_number: 'DRY-RUN', payment_method: 'card', email: snap.f.email, ship_first: snap.f.first_name, ship_last: snap.f.last_name,
    address: `${snap.f.street}, Bldg ${snap.f.building}`, city: snap.city.name, postal: '', country: snap.country || '', ship_method: 'Standard',
    promo_code: snap.t.promo, subtotal_cents: snap.t.subtotal_cents, discount_cents: snap.t.discount_cents,
    shipping_cents: snap.price.shipping_cents, total_cents: snap.price.total_cents,
    items: snap.t.items.map((it) => ({ name: it.name, size: it.size, unit_price_cents: it.price_cents, qty: it.qty })),
  };
}

// The pending row behind a webhook, found by the signed intent key.
function byIntentKey(key) {
  return db.get('SELECT ref FROM pending_payments WHERE intent_key = ?', [String(key || '')]);
}

module.exports = { available, start, restore, fulfil, byIntentKey };
