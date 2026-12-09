# CLAUDE.md

Guidance for working in this repo. Architecture and setup live in
[`README.md`](README.md), [`app/README.md`](app/README.md) and
[`app/DEPLOY.md`](app/DEPLOY.md); Sariee API specifics in
[`sariee/sariee-integration-guide.md`](sariee/sariee-integration-guide.md). This file
is only the traps.

## Where things are
- The store is in `app/` (run commands from there). Root `*.dc.html` files are design
  mockups — reference only, don't "fix" them. `support.js` is generated; never edit it.
- Sariee owns products, carts, promo codes and orders. The local DB holds accounts,
  the category/overlay presentation layer, page content, wishlist, reviews.

## Do not do without the user's explicit go-ahead
- **Submit checkout** (`POST /checkout`, or Sariee `checkout-action`) — it creates a
  real order with fulfilment consequences, even from localhost. Sariee has no cancel/delete.
- Commit, push, or deploy.
- Read, print or commit `app/.env`.

## Traps (each one has bitten this project)
- **Anonymous POST routes (`/cart/*`, `/wishlist/toggle`, review posts) use `middleware/same-origin.js`, not tokens.** Anonymous visitors have no
  session/token on public pages by design, so a token would break add-to-bag for first-time visitors. The middleware checks `Sec-Fetch-Site` /
  `Origin` / `Referer` and refuses cross-site posts. New anonymous-facing POST routes should use `sameOrigin` plus a limiter from `middleware/rate-limit.js`.
  Limiters keep their counters in each serverless instance's memory (not shared); a Vercel Firewall rate-limit rule is the strict backstop.
- **`sameOrigin` trusts `Sec-Fetch-Site` first and treats `Origin: null` as unusable.** `server.js` sends `Referrer-Policy: same-origin`
  (not helmet's `no-referrer`): with `no-referrer` a browser sends `Origin: null` on every plain same-origin form POST, which made Remove / +/- /
  promo in the bag 403 while the fetch()-based add-to-bag kept working. Don't set `no-referrer` again; test cart forms with a real browser click.
- **CSRF is applied per route** (`verifyCsrf` on the route), never `router.use(verifyCsrf)`
  in a router mounted at `/`: all routers share that mount, so it 403s every router
  registered after it (this broke the wishlist). `admin.js` is safe — it's mounted at `/admin`.
- **Supabase exposure:** the `-- BEGIN security` block at the end of `db/schema.postgres.sql` keeps row-level security ON for every `public` table and
  strips the `anon`/`authenticated` roles' rights (Supabase grants them everything by default and publishes tables through its web API). It runs on
  every start, only touches what still needs it, and covers tables added later. The app connects as `postgres` (owner, bypasses RLS), so it is unaffected.
  Don't add policies or grants for `anon` unless you start using the Supabase client API. Applied to production on 2026-10-02.
- **Route order in `routes/admin.js`:** `POST /products/order` must stay *before*
  `POST /products/:id`, or "order" is captured as an id and drag-reorder silently breaks.
- **Load `lib/sariee/endpoints.json` with `require()`**, not `fs.readFileSync` — Vercel's
  bundler doesn't trace dynamic reads and the function crashes on load.
- **Keep `"includeFiles": "views/**"` in `app/vercel.json`** — EJS views aren't traced
  and will 404/500 in production only.
- **`/api/company/*` calls must omit the `x-domain` header** (403 otherwise). `client.js`
  handles it; don't add `x-domain` globally.
- **Sariee `cart/add-update` sets quantity, it doesn't add.** Use `scart.addItem`.
  Don't re-read a non-empty cart with `cart/init` (it has failed server-side); trust the
  session snapshot (`lib/scart.js`).
- **Schema changes go in both** `db/schema.sql` (SQLite) **and** `db/schema.postgres.sql`.
  Production won't pick up new tables on cold start if the schema file isn't bundled —
  re-run `npm run seed` against prod (see `DEPLOY.md` §6).
- **`DATABASE_URL` on Vercel must be the pooled string (port 6543)**; the pg pool is
  `max: 1` on purpose.
- Categories/products are keyed by **slug** and Sariee **product id**; renaming or
  deleting a category must go through the `overlay.*` helpers to keep `product_categories`
  consistent (the admin routes already do).
- Never show Sariee's raw error text to customers (PHP-style messages); log it, show a
  generic message.
- Admin image uploads need Supabase Storage (`lib/storage.js`); the Vercel filesystem is
  not persistent — don't write uploads to disk.

## Payments, email, music (added 2026-10-09)
- **InstaPay.** Sariee only has cash on delivery, so an InstaPay order is placed there as `paymentId` (COD) and marked on our side:
  `sariee_orders.payment_method`/`first_name` (both schema files + `ensureColumn`; `lib/orders.js` falls back if the columns are missing),
  the store email subject (`[INSTAPAY ...]`) and the confirmation page. The method is validated server-side in `routes/checkout.js`, never taken from the form.
  Admin text lives in content key `payment` (Site settings → Payments).
- **Email must be awaited** (`await mailer.send`): Vercel freezes the function after the response, so fire-and-forget sends can be lost. `mailer.send` never
  throws and caps itself at 12 s. Templates are in `lib/emails.js`. Sariee has no status-change webhook, so order *updates* are sent by hand from Admin → Orders
  (recipient = the email saved with the order, never a form field).
- **Ambient music.** `site.music_url`/`music_name` are set only by `POST /admin/site/music` (not in `SCHEMA`, so a form post can't set an arbitrary URL), uploaded to
  Supabase Storage. Vercel bodies are capped near 4.5 MB, hence the 4 MB limit in `middleware/upload.js`. CSP `media-src` allows the `SUPABASE_URL` origin;
  `sound.js` reads `<meta name="au-music">` and falls back to the synthesised pad if the file fails.

## Removed
`/api/sariee/*` (a public JSON proxy nobody used) was deleted because it exposed catalog, cart, login and checkout with no CSRF,
rate limit or auth. The storefront talks to Sariee only server-side through `lib/sariee`. Don't re-add a public proxy.

## Added in the redesign-v2 pass (each of these will bite if forgotten)
- **Bump `ASSET_V` when you deploy** (Vercel env var; default `1`). CSS/JS are cached for a day and requested as `?v=ASSET_V`,
  so without a bump returning visitors keep the old files. Fonts are hashed filenames and need no bump.
- **Read cache (`lib/ttl.js`).** Reads in `content`, `categories`, `overlay` and `reviews` are cached (fresh 15 s, then served
  stale while one background query refreshes). Writes through the same module bust it. A new write function in those
  modules must be added to that module's `ttl.wrap(...)` list or admin edits won't show. Other serverless instances can
  lag by about 15 s. `catalog.js` has the same stale-while-revalidate for the Sariee list (60 s fresh, 5 min stale).
- **No session for anonymous browsing.** `middleware/csrf.js` skips creating a CSRF token (so no session row, no cookie) on the
  public pages in `PUBLIC_PAGES`. If one of those pages ever gets a form that needs `csrfToken`, remove it from the list.
- **JS is split.** `motion.js` is the core; `motion-home/about/product/banner.js`, `aurora.js`, `ritual.js`, `search.js`, `sound.js`
  load only where used and register with `AuCore.queue(priority, fn)`. Keep that order (hero 10, scenes 20, footer 30, product
  40, index 45, pointer 50+, reveals 90): ScrollTriggers must be created in DOM order.
- **Hero loop video** (`public/media/hero-loop.json`) is used only while its `source` equals the admin's current hero image.
  Regenerate with `tools/hero-loop/` after changing the hero (see its README). The page falls back to the still by itself.
- **Wishlist toggle and add-to-bag answer JSON** when called with `Accept: application/json` (storefront hearts / product page
  / ritual builder). The plain form posts still redirect, so the site works without JS.
- Self-hosted fonts live in `public/fonts` (variable files, hashed names); there is no Google Fonts request any more.

## Admin rebuild (each of these will bite if forgotten)
- **Never save in the admin on the local `:3000` server: it writes to the LIVE production DB (and uploads to the live Supabase bucket).**
  Test admin work in a sandbox: `DATABASE_URL= ADMIN_EMAIL=sandbox@aurealis.test ADMIN_PASSWORD=<throwaway> node db/seed.js`
  once (must print `(sqlite)`), then `DATABASE_URL= SUPABASE_URL= SUPABASE_SERVICE_ROLE_KEY= PORT=3100 node server.js`
  (blank env vars stop dotenv from filling them in). Catalog reads still go to live Sariee; never add to bag or check out there.
- **Starting any server against Postgres runs `db/schema.postgres.sql`** (`init()`), so a new table is created in production the moment a
  local server starts. Prefer storing new settings in the `site_content` JSON store (keys `site`, `announcement`, `product_extras`,
  `activity`) over new tables.
- **Every content write goes through `lib/contentSchema.js`.** A field not listed in `SCHEMA` is dropped on save. A new editable field needs:
  a default in `lib/content.js`, a `SCHEMA` entry, and a form field. `req: true` fields fall back to their default when left blank;
  `bool` fields need `F.toggle()` (hidden `0` + checkbox `1`) or "off" never arrives; `url` fields only allow `http(s)`, `/path`, `mailto:`, `tel:`, `#`.
  "Restore original wording" (`resetPatch`) never touches image fields (`hero_image`, about `image`).
- **Route order in `routes/admin.js`:** literal `POST /products/order` and `/products/bulk` stay above `POST /products/:id`.
- Admin writes answer JSON when called with `Accept: application/json` (`done()`), and redirect with a flash otherwise.
  Plain-form AJAX must send urlencoded bodies (`URLSearchParams`), never `FormData` (multipart is parsed only on the upload routes).
- A new write function in `reviews`/`overlay`/`content` must be added to that module's `ttl.wrap(...)` write list.
- Hidden homepage sections are not rendered at all (the motion code looks elements up); the hero is never hideable.
- Admin form classes are `.fld`/`.input`/etc. under `.adm` (`admin.css`). Do not name anything `.field`: the storefront's `head.ejs` already defines it.
- Product text from Sariee is plain text with blank-line (CRLF) paragraph breaks: render it with `paragraphs()` (res.locals), never a bare `<%= %>`.
- The first-visit entrance waits up to 1.3 s for the aurora shader's first frame, else uses the CSS orb; sound defaults come from `data-au-sound` on `<html>` (set in `head.ejs` from the `site` settings).

## Shipping fee (added 2026-10-11)
- **The fee is ours, not Sariee's.** `app/lib/shipping.js` holds Sariee's 2026 rate card (`sariee/shipping prices.pdf`): zone by governorate (Sariee state
  name), first 2 kg + per started extra kg. The rate card's 1% COD fee is paid by the store (removed from the customer's total on 2026-10-24); never add it back to `pricing()`. Weight is `weight_kg` on the catalog product
  (Sariee barcode `weight`, assumed kg; empty weight counts as 0). `routes/checkout.js` `pricing()` recomputes everything on submit; the form's numbers are never trusted.
- **Sariee's order does not contain our fee** unless its own shipping setting matches. After placing an order the route compares Sariee's `final_amount` with ours,
  logs a warning and adds an "Amounts differ" banner to the store email. The courier collects what Sariee holds.
- Changing rates or zones: edit `RATES` / `ZONE_STATES` in `lib/shipping.js` (Qalyubia is assumed Delta; Faiyum/Beni Suef Upper Egypt). A governorate missing from the map is charged zone 6 and logged.
- The account page's order history still shows Sariee's own shipping figure.

## Sariee checkout crash after the order is saved (2026-10-24)
- Sariee's `checkout-action` can answer 500 `Class "Modules\Frontend\Traits\Checkout\OrderPlacedNotification" not found` **after** it saved the order.
  `lib/placeOrder.js` `findPlacedOrder()` (moved out of `routes/checkout.js`) looks the order up in the company sales list (`get-api-company-sales`, by customer name + time) on any 5xx
  and continues as a success; otherwise the customer sees a generic message. Never show Sariee's raw error text, and don't tell customers to just retry.

## Admin → Problems (added 2026-10-24)
- `lib/issues.js` keeps the newest 100 failures (failed/recovered checkouts with Sariee's raw answer and the customer's contact details, emails that did not go out,
  unexpected 500s from `server.js`) in content key `issues`, shown at `/admin/problems` (sidebar badge = count; "Clear all" empties it). No table, same pattern as `lib/activity.js`.
  `issues.log()` never throws and must be **awaited** on Vercel. Put new failure points through it; keep details to short flat facts. Entries hold customer PII: admin-only, never render them publicly.

## Card payments / Fawaterak (added 2026-12-09)
- **Pay first, then order.** Sariee orders cannot be cancelled, so a card order is placed only after Fawaterak confirms payment. `lib/payments.js`
  `fulfil(ref)` is the single place that does it, called from both the customer's return (`GET /checkout/card/:ref/:outcome`) and the paid webhook
  (`routes/webhooks.js`); the claim is one conditional `UPDATE pending_payments ... WHERE state IN ('awaiting','abandoned')`, so it works across serverless
  instances. Never place a card order from a redirect or webhook body alone: payment status and amount are re-read with `getTransactionData`.
- **State lives in `pending_payments`** (both schema files), because the webhook has no session. The customer's Sariee cart token + snapshot move into the row when
  payment starts and the session gets a fresh bag; `payments.restore()` hands them back (on `/cart`, `/checkout`, fail/back returns) if payment was not completed.
- **Paid but not placed** (`unplaced`) is logged loudly in Admin → Problems and is never retried automatically (a retry could duplicate an order Sariee already saved).
- **CSP `form-action` must list Fawaterak's origin** (`server.js`): Chrome checks it on the redirect after the checkout form POST. Test with a real browser click.
- **The webhook is mounted before the session** and has no CSRF/sameOrigin (cross-site by design); its HMAC (vendor API key) is the credential.
- Sariee shows card orders as cash on delivery, like InstaPay: the store email says "PAID ONLINE, do not collect cash". `FAWATERAK_DRY_RUN=1` stops before `checkout-action` for staging tests.
- Shared order placement (Sariee call, post-save crash recovery, record, emails) is `lib/placeOrder.js`; COD/InstaPay and card both use it.
