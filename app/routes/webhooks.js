// Server-to-server callbacks. Mounted in server.js BEFORE the session middleware: Fawaterak has no cookie, and a session row per
// webhook would be wasted. No CSRF and no same-origin check (it is a cross-site POST by design); the HMAC signature is the
// credential, and the payment is re-checked with Fawaterak before anything is placed.
const express = require('express');
const rateLimit = require('express-rate-limit');
const ah = require('../lib/ah');
const fawaterak = require('../lib/fawaterak');
const payments = require('../lib/payments');
const issues = require('../lib/issues');

const router = express.Router();

// Generous: all of Fawaterak's calls come from a few addresses, and a dropped webhook is only retried, not lost
// (the customer's return page confirms the payment too).
const limiter = rateLimit({ windowMs: 5 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false });

router.post('/webhooks/fawaterak/paid', limiter, ah(async (req, res) => {
  const b = req.body || {};
  if (!fawaterak.webhookValid(b)) {
    console.warn('[payments] webhook with a bad signature ignored');
    return res.status(401).json({ ok: false });
  }
  const row = await payments.byIntentKey(b.transaction_key);
  if (!row) {
    // Signed but not ours (another site on the same Fawaterak account, or a row that was never saved): nothing to do, no retry wanted.
    console.warn('[payments] signed webhook for an unknown transaction %s', b.transaction_key);
    return res.json({ ok: true, ignored: true });
  }
  // Awaited: Vercel freezes the function once the response is sent. fulfil() never lets a failure escape as "not placed".
  let r;
  try {
    r = await payments.fulfil(row.ref, `${req.protocol}://${req.get('host')}`);
  } catch (err) {
    await issues.log('checkout', 'A card payment webhook could not be processed', { Payment: row.ref, Error: err.message });
    return res.status(500).json({ ok: false }); // 5xx makes Fawaterak retry
  }
  // 'error' means Fawaterak could not be asked right now: ask again later.
  if (r.state === 'error') return res.status(503).json({ ok: false });
  res.json({ ok: true, state: r.state });
}));

module.exports = router;
