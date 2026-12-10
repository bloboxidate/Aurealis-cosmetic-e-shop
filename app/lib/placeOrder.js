// Places the order on Sariee and does everything that follows (record, emails). Shared by the checkout route (cash on delivery,
// InstaPay) and by lib/payments.js (card, run after Fawaterak confirms payment, possibly from a webhook with no session).
// Nothing here touches req/session: the caller clears the bag and stores the confirmation snapshot.
const sariee = require('./sariee');
const orders = require('./orders');
const mailer = require('./mailer');
const emails = require('./emails');
const issues = require('./issues');

// After a failed checkout-action: { id } of the website order Sariee saved for this customer since `since` (epoch ms), or
// { id: null, error } when there is none or the lookup itself failed. Matches on customer name and creation time (the
// company sales list carries no email); never throws.
async function findPlacedOrder(f, since) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  try {
    const r = await Promise.race([
      sariee.call('get-api-company-sales', { query: { per_page: 10 } }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), 5000)),
    ]);
    const list = (r.data && r.data.data) || [];
    const want = norm(`${f.first_name} ${f.last_name}`);
    // 60 s of slack for the difference between Sariee's clock and ours.
    const hits = (Array.isArray(list) ? list : []).filter((o) =>
      o.type === 'order' && norm(o.customer_name) === want && Date.parse(o.created_at) >= since - 60000);
    hits.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return { id: hits[0] ? hits[0].id : null, error: hits[0] ? '' : 'no matching order in Sariee' };
  } catch (err) {
    console.error('[checkout] could not look for a saved order: %s', err.message);
    return { id: null, error: 'lookup failed: ' + err.message };
  }
}

// f: the checkout form fields. city: { name } display name. t: { items, subtotal_cents, discount_cents, promo }. price: { shipping_cents,
// total_cents }. method: 'cod' | 'instapay' | 'card'. cod: { id } the Sariee cash-on-delivery method every order is placed under.
// extra: { paymentRef } shown in the store email for card orders.
// Returns { ok: true, orderId, order } or { ok: false, status } (nothing was saved on Sariee).
async function placeOrder({ f, city, country, t, price, method, cod, cartToken, userId, baseUrl, payment, extra = {} }) {
  const startedAt = Date.now();
  let result;
  try {
    result = await sariee.checkout.action(cartToken, {
      paymentId: cod.id,
      customer: { first_name: f.first_name, last_name: f.last_name, mobile: f.mobile, email: f.email },
      address: { street: f.street, building: f.building, city_id: f.city_id },
    });
  } catch (err) {
    // Sariee's raw text (PHP errors) is for the log only, never for the customer.
    console.error('[checkout] Sariee checkout-action failed: status %s, %s, body %s',
      err.status, err.message, JSON.stringify(err.body || '').slice(0, 500));
    // A 5xx can come after the order was saved (Sariee's "OrderPlacedNotification not found" crash runs after the insert),
    // so look for it before telling the customer anything: an error here would invite a second, duplicate order.
    const found = err.status >= 500 ? await findPlacedOrder(f, startedAt) : { id: null, error: 'not looked up (not a 5xx)' };
    const placedId = found.id;
    await issues.log('checkout', placedId ? 'Sariee errored but the order was saved (recovered)' : 'Checkout failed, no order was created', {
      'Sariee status': err.status || 'no response',
      'Sariee said': (err.body && (err.body.message || JSON.stringify(err.body.data))) || err.message,
      'Order lookup': placedId ? 'found ' + placedId : found.error,
      Customer: `${f.first_name} ${f.last_name}`.trim(),
      Email: f.email, Mobile: f.mobile, City: city.name,
      Items: t.items.map((it) => `${it.name} x${it.qty}`).join(', '),
      Payment: method,
      ...(extra.paymentRef ? { 'Card payment': `${extra.paymentRef} (already paid: ${price.total_cents / 100} EGP)` } : {}),
    });
    if (!placedId) return { ok: false, status: 502 };
    console.warn('[checkout] order %s was saved by Sariee despite the error; continuing as success', placedId);
    result = { data: { data: { order_id: placedId } } };
  }

  const data = (result.data && result.data.data) || {};
  const orderId = data.order_id || data.id || result.data.order_id;

  // The order is already placed in Sariee and the session is only saved when this response ends, and the function has a
  // 30 s budget: keep everything after the order short, or a timeout here would leave a full bag and invite a second order.
  // Read the order back for a short readable number (an InstaPay customer writes it in the transfer, a bare uuid will not do)
  // and to compare Sariee's own amount with ours.
  let orderNumber = data.order_number;
  let sarieeFinalCents = null;
  if (orderId) {
    try {
      const d = await Promise.race([
        sariee.store.singleOrder({ order_id: orderId }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), 3000)),
      ]);
      const so = d && d.data && d.data.data;
      if (so && so.invoice_number && !orderNumber) orderNumber = `#${so.invoice_number}`;
      if (so && Number(so.final_amount) > 0) sarieeFinalCents = Math.round(Number(so.final_amount) * 100);
    } catch (_) { /* nothing to compare; the short id below still identifies the order */ }
  }
  if (!orderNumber) orderNumber = String(orderId || '').slice(0, 8).toUpperCase();

  // The customer was charged our figures (shipping from the rate card). Sariee's order only carries its
  // own shipping setting, so flag any difference: the courier collects what Sariee holds, and the store has to reconcile.
  const sarieeShipFee = sarieeFinalCents != null ? sarieeFinalCents - Math.max(0, t.subtotal_cents - t.discount_cents) : null;
  if (sarieeFinalCents != null && sarieeFinalCents !== price.total_cents) {
    console.warn('[checkout] order %s: Sariee final %d vs ours %d (shipping %d, Sariee shipping %s) cents',
      orderId, sarieeFinalCents, price.total_cents, price.shipping_cents, sarieeShipFee);
  }

  // Snapshot the order for the confirmation page (Sariee is the source of truth;
  // this just renders the immediate thank-you without an extra round-trip).
  const order = {
    order_number: orderNumber,
    payment_method: method,
    email: f.email,
    ship_first: f.first_name,
    ship_last: f.last_name,
    address: `${f.street}, Bldg ${f.building}`,
    city: city.name,
    postal: '',
    country: country || '',
    ship_method: 'Standard',
    promo_code: t.promo,
    subtotal_cents: t.subtotal_cents,
    discount_cents: t.discount_cents,
    shipping_cents: price.shipping_cents,
    total_cents: price.total_cents,
    sariee_total_cents: sarieeFinalCents, // for the store email only
    gift_note: String(f.gift_note || '').slice(0, 200), // store email only
    items: t.items.map((it) => ({ name: it.name, size: it.size, unit_price_cents: it.price_cents, qty: it.qty })),
  };

  // Record the Sariee order so it shows in the customer's account history.
  try {
    await orders.record({ sarieeOrderId: orderId, userId: userId || null, email: f.email, paymentMethod: method, firstName: f.first_name });
  } catch (err) {
    // Non-fatal, but the order will be missing from Admin → Orders and the customer's account history.
    await issues.log('checkout', 'Order placed but not saved in our database', { Order: orderNumber, 'Sariee id': orderId, Email: f.email, Error: err.message });
  }

  // Confirmation to the customer and a copy to the store. They are awaited (each bounded by mailer's timeout) because
  // Vercel freezes the function as soon as the response is sent, which would cut a fire-and-forget send short. A mail
  // failure never fails the order, which already succeeded on Sariee. Logs instead of sending if SMTP isn't configured.
  const ops = (process.env.STORE_OPS_EMAIL || '').trim();
  const [custMail, storeMail] = await Promise.all([
    mailer.send({ to: f.email, timeoutMs: 6000, ...emails.orderConfirmation({ order, payment, baseUrl }) }),
    ops ? mailer.send({ to: ops, timeoutMs: 6000, replyTo: f.email, ...emails.newOrderForStore({ order, phone: f.mobile, baseUrl }) }) : null,
  ]);
  order.emailed = !!(custMail && custMail.sent);
  // 'not-configured' is a known state (Admin → Site settings → Email), not a failure of this order.
  const failedMail = [['customer', f.email, custMail], ['store', ops, storeMail]].filter(([, , r]) => r && !r.sent && r.reason !== 'not-configured');
  for (const [who, to, r] of failedMail) {
    await issues.log('email', `Order ${orderNumber}: the ${who} email did not go out`, { To: to, 'Mail server said': r.reason, Order: orderNumber });
  }

  return { ok: true, orderId, order };
}

module.exports = { placeOrder, findPlacedOrder };
