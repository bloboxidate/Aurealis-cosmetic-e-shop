const express = require('express');
const router = express.Router();
const cart = require('../lib/scart');   // Sariee-backed cart
const geo = require('../lib/geo');
const sariee = require('../lib/sariee');
const orders = require('../lib/orders');
const ah = require('../lib/ah');
const { flash, flashNow } = require('../middleware/auth');
const { verifyCsrf } = require('../middleware/csrf');
const { checkoutLimiter } = require('../middleware/rate-limit');
// Applied directly on the POST /checkout route below, not router.use() —
// see the comment in routes/auth.js for why a router-wide use() is unsafe
// when multiple routers share the '/' mount path (it silently 403'd every
// request to wishlist.js, which is registered after this router).
const { emailRe, mobileRe } = require('../lib/validators');
const content = require('../lib/content');
const shipping = require('../lib/shipping');
const payments = require('../lib/payments');
const issues = require('../lib/issues');
const { placeOrder } = require('../lib/placeOrder');

// Resolve the store's Cash-On-Delivery method (offline, paymentId 0), with a
// safe fallback so checkout still renders if the lookup hiccups.
async function codMethod(req) {
  try {
    const r = await sariee.checkout.availMethods(cart.token(req));
    const offline = r.data && r.data.data && r.data.data.methods && r.data.data.methods.offline;
    if (offline && offline[0]) {
      return { id: offline[0].paymentId, name: offline[0].name_en || 'Cash On Delivery' };
    }
  } catch (_) { /* fall through */ }
  return { id: 0, name: 'Cash On Delivery' };
}

// Look up a city's display name (and validate it belongs to the known set)
// against an already-fetched cityGroups() result — avoids re-awaiting the
// cached geo lookup multiple times per request.
function findCity(g, cityId) {
  for (const st of g.states) {
    const c = st.cities.find((x) => String(x.id) === String(cityId));
    if (c) return { name: `${c.name}, ${st.name}`, state: st };
  }
  return null;
}

// What the customer owes: the order net of discount plus our own shipping fee (Sariee's rate card by governorate and cart
// weight, lib/shipping.js). The courier's cash-on-delivery percentage is paid by the store, never added here. `state` is the
// chosen city's governorate, or null before a city is picked.
function pricing(t, state) {
  const net = Math.max(0, t.subtotal_cents - t.discount_cents);
  const weightKg = shipping.cartWeightKg(t.items);
  const ship = state ? shipping.quote(state.name, weightKg).cents : 0;
  return { shipping_cents: ship, total_cents: net + ship };
}

// For the checkout page's live summary: shipping fee per city id, so picking a city updates the total without a request.
function quotesByCity(t, groups) {
  const weightKg = shipping.cartWeightKg(t.items);
  const out = {};
  for (const st of groups) {
    const cents = shipping.quote(st.name, weightKg).cents;
    for (const c of st.cities) out[c.id] = cents;
  }
  return out;
}

// Everything the checkout template needs on top of the cart totals; `values` is what the form currently holds.
function checkoutView(t, g, values) {
  const city = values.city_id ? findCity(g, values.city_id) : null;
  return { ...t, ...pricing(t, city && city.state), shipQuotes: quotesByCity(t, g.states) };
}

router.get('/checkout', ah(async (req, res) => {
  await payments.restore(req); // came back from the payment page without paying: give the bag back
  const t = await cart.totals(req, { promoCode: req.session.promo || '' });
  if (t.items.length === 0) {
    flash(req, 'error', 'Your bag is empty.');
    return res.redirect('/cart');
  }
  const [g, cod, payment] = await Promise.all([geo.cityGroups(), codMethod(req), content.get('payment')]);
  const values = res.locals.user
    ? { email: res.locals.user.email, first_name: res.locals.user.first_name, last_name: res.locals.user.last_name }
    : {};
  res.render('checkout', {
    title: 'Checkout — Auréalis',
    ...checkoutView(t, g, values),
    cityGroups: g.states,
    codPaymentId: cod.id,
    cardOn: payments.available(payment),
    codName: cod.name,
    payment,
    values,
  });
}));

router.post('/checkout', verifyCsrf, checkoutLimiter, ah(async (req, res) => {
  const t = await cart.totals(req, { promoCode: req.session.promo || '' });
  if (t.items.length === 0) {
    flash(req, 'error', 'Your bag is empty.');
    return res.redirect('/cart');
  }

  const f = req.body;
  const required = ['email', 'mobile', 'first_name', 'last_name', 'street', 'building', 'city_id'];
  const missing = required.filter((k) => !(f[k] || '').trim());

  const rerender = async (msg, status = 400) => {
    flashNow(res, 'error', msg); // shown by this render (flash() would only appear on the next page)
    const [g, cod, payment] = await Promise.all([geo.cityGroups(), codMethod(req), content.get('payment')]);
    return res.status(status).render('checkout', {
      title: 'Checkout — Auréalis', ...checkoutView(t, g, f),
      cityGroups: g.states, codPaymentId: cod.id, cardOn: payments.available(payment), codName: cod.name, payment, values: f,
    });
  };

  if (missing.length) return rerender('Please complete all fields to place your order.');
  if (!emailRe.test((f.email || '').trim())) return rerender('Please enter a valid email address.');
  if (!mobileRe.test((f.mobile || '').trim())) return rerender('Please enter a valid mobile number.');

  const g = await geo.cityGroups();
  const city = findCity(g, f.city_id);
  if (!city) return rerender('Please select a valid city.');
  // Optional gift note: plain text, one paragraph, capped. It reaches the store email only (Sariee's order has no field for it).
  f.gift_note = String(f.gift_note || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);

  // What the customer chose is checked here, never trusted from the form: Sariee only has cash on delivery, so an
  // InstaPay order is placed there as cash on delivery and marked on our side (database, emails, confirmation page).
  // A card order is only placed after Fawaterak confirms the payment (lib/payments.js).
  const payment = await content.get('payment');
  const method = f.payment_method === 'instapay' ? 'instapay' : f.payment_method === 'card' ? 'card' : 'cod';
  if (method === 'instapay' && !payment.instapay_enabled) return rerender('That payment option is not available right now. Please choose another.');
  if (method === 'card' && !payments.available(payment)) return rerender('That payment option is not available right now. Please choose another.');
  const cod = await codMethod(req);
  const price = pricing(t, city.state);
  const baseUrl = `${req.protocol}://${req.get('host')}`;

  if (method === 'card') {
    const go = await payments.start(req, { f, city, country: g.country ? g.country.name : '', t, price, cod }, baseUrl);
    if (go.error) return rerender(go.error, 502);
    return res.redirect(303, go.url);
  }

  // Place the order on Sariee (Cash On Delivery — no card is taken).
  const placed = await placeOrder({
    f, city, country: g.country ? g.country.name : '', t, price, method, cod,
    cartToken: cart.token(req), userId: req.session.userId, baseUrl, payment,
  });
  if (!placed.ok) {
    return rerender('We couldn’t place your order right now. Please check your details and try again; if it keeps failing, contact us before retrying.', 502);
  }

  await cart.clear(req);
  req.session.promo = '';
  req.session.lastOrder = { id: String(placed.orderId), order: placed.order };
  res.redirect('/order/' + encodeURIComponent(placed.orderId));
}));

// Where Fawaterak sends the customer back to. The URL carries only our own random reference; whether the payment really happened
// is asked of Fawaterak, never read from the redirect.
router.get('/checkout/card/:ref/:outcome', ah(async (req, res) => {
  const { ref, outcome } = req.params;
  if (!/^[0-9a-f]{32}$/.test(ref)) return res.redirect('/cart');

  if (outcome === 'fail' || outcome === 'back') {
    await payments.restore(req);
    flash(req, 'error', outcome === 'fail' ? 'Your card payment did not go through. You can try again or choose another payment option.' : 'Payment was cancelled. Your bag is unchanged.');
    return res.redirect('/checkout');
  }

  const r = await payments.fulfil(ref, `${req.protocol}://${req.get('host')}`);
  if (r.state === 'unknown') return res.redirect('/cart');
  if (r.state === 'placed') {
    if (r.order) req.session.lastOrder = { id: String(r.orderId), order: r.order };
    if (req.session.pendingPay === ref) delete req.session.pendingPay;
    return res.redirect('/order/' + encodeURIComponent(r.orderId));
  }
  // Not placed yet: still confirming (pending method, webhook not in), or something needs a person. The page refreshes itself
  // for about two minutes (n counts the refreshes); after that it says we will email, so it never polls Fawaterak for days.
  const n = Math.max(0, parseInt(req.query.n, 10) || 0);
  const waiting = ['unpaid', 'placing', 'error'].includes(r.state) && n < 20;
  if (r.state === 'placing' && n === 20) {
    await issues.log('checkout', 'A card order is still being placed after two minutes — check it', { Payment: ref });
  }
  return res.status(waiting ? 200 : 202).render('payment-status', {
    title: 'Confirming your payment — Auréalis', waiting, state: r.state, ref, next: n + 1,
  });
}));

router.get('/order/:id', ah(async (req, res, next) => {
  const last = req.session.lastOrder;
  if (last && String(last.id) === String(req.params.id)) {
    return res.render('order-confirmation', { title: 'Order confirmed — Auréalis', order: last.order, payment: await content.get('payment') });
  }

  // Session snapshot is gone (cleared cookies, different device, session
  // eviction) — for signed-in customers, check they actually own this order
  // (via the local sariee_orders mapping) and send them to /account, which
  // already renders live Sariee order details correctly instead of
  // re-guessing the shipping-detail fields here.
  if (req.session.userId) {
    try {
      const owns = await orders.belongsToUser(req.params.id, req.session.userId);
      if (owns) {
        flash(req, 'success', 'Your order is confirmed — here are the details.');
        return res.redirect('/account');
      }
    } catch (_) { /* fall through to not-found */ }
  }

  return res.status(404).render('error', {
    title: 'Order not found', heading: 'Order not found',
    message: 'We couldn’t find that order.',
  });
}));

module.exports = router;
