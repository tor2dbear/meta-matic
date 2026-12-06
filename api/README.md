# meta-matic-api

Tiny Cloudflare Worker that keeps the **certificate ledger** for
[Méta-Matic ∞](https://github.com/tor2dbear/meta-matic).

A work can be *certified* exactly once — first signer wins, everyone after is told
it's taken. That single-owner rule is enforced by the database: `serial` is the
`PRIMARY KEY`, so a second concurrent `/claim` on the same work fails the `INSERT`
instead of racing to a double-owner. Two ways to certify:

- **browser** — an instant, browser-id-backed certificate
- **wallet** — the same, plus a `personal_sign` signature (verifiable provenance)

Storage is **Cloudflare D1** (binding `DB`). Coordinates are derived from the serial
server-side and never trusted from the request.

## API

| Method | Path | Body | Returns |
|--------|------|------|---------|
| `GET`  | `/stats` | — | `{ total }` (certified count) |
| `GET`  | `/work?serial=<n>` | — | `{ serial, claimed, cert? }` |
| `GET`  | `/claimed` | — | `{ certs: [{serial,u,v,method}] }` (recent 2000, for the map) |
| `POST` | `/claim` | `{ serial, method, id, address?, sig?, gen? }` | won: `{ ok:true, cert, total }` · taken: `{ ok:false, taken:true, cert }` |

CORS is open (`*`) so the static page can call it from any origin.

## Deploy

Requires a (free) Cloudflare account and Node.

```bash
cd api
npx wrangler login

# 1) create the D1 database
npx wrangler d1 create meta-matic-certs --config wrangler.toml
#    -> copy the printed database_id into wrangler.toml

# 2) apply the schema (remote)
npx wrangler d1 execute meta-matic-certs --remote --file=schema.sql --config wrangler.toml

# 3) deploy
npx wrangler deploy --config wrangler.toml
```

`wrangler deploy` should print the bound resource as `env.DB (meta-matic-certs)
D1 Database` — if you still see a `TALLY` KV namespace you're deploying stale code.

Smoke-test:

```bash
curl https://api.tor2dbear.com/meta-matic/stats                 # {"total":0}
curl "https://api.tor2dbear.com/meta-matic/work?serial=4778528" # {"serial":...,"claimed":false}
curl https://api.tor2dbear.com/meta-matic/claimed               # {"certs":[]}
```

## Wire it to the page

Open `index.html` and set the single flag near the top of the script:

```js
const API = "https://api.tor2dbear.com/meta-matic";
```

The Worker is mounted under a path on the shared `api.tor2dbear.com` gateway
(route `api.tor2dbear.com/meta-matic/*` in `wrangler.toml`), so the host root stays
free for other projects. Leave `API` as `""` to run the page fully offline
(`localStorage` only): it degrades gracefully — the global total shows `—`, claim
status falls back to local, and everything else keeps working.

### One-time DNS for the gateway host

A path route does **not** create DNS (only a `custom_domain` does). Give
`api.tor2dbear.com` a proxied placeholder once, in the tor2dbear.com zone:

- Type **AAAA**, name **api**, IPv6 **100::**, Proxy status **Proxied** (orange).

`100::` is a discard address; all real traffic is served by the Worker route. Every
project under `api.tor2dbear.com/*` shares this one record.

## Trade-offs

- **Exclusivity is atomic:** `serial` `PRIMARY KEY` means a duplicate `/claim` fails
  the insert (caught → returned as `taken`) rather than double-owning. No app locks.
- **Abuse:** `/claim` is open and browser-id is cheap, so a script could land-grab
  serials. A per-IP rate limit is the mitigation — parked on the roadmap
  (`roadmap/claim-rate-limit.md`) to keep the deploy simple.
- **Provenance:** wallet claims store the address + signature as-is; the client
  verifies. Server-side signature recovery + persisting the signed message are a
  roadmap item (`roadmap/wallet-sig-verification.md`).

---

# Print shop (v2.1b) — order a physical print

Worldwide, priced **live per destination** so the customer always covers 100% of
cost (print + shipping + Stripe fee + a buffer) — you're never out of pocket, and
idle cost is **$0** (no subscription anywhere). Code: `src/printshop.js`.

Flow: client renders a 300 dpi PNG → `POST /print-image` (stored in R2) → `POST
/print-checkout {serial,imageKey,country}` (live Prodigi quote → Stripe Checkout) →
customer pays → `POST /stripe-webhook` (signature-verified) → Prodigi order created.

## One-time setup

1. **Prodigi** — create an account, grab your **API key**. In the catalogue pick a
   square fine-art print product and put its SKU in `wrangler.toml` → `PRODIGI_SKU`.
   Set `PRINT_CURRENCY` to your Prodigi account currency (avoids FX).
2. **Stripe** — create an account; copy the **test** secret key (`sk_test_…`).
3. **R2 bucket** — `npx wrangler r2 bucket create meta-matic-prints --config wrangler.toml`.
4. **Secrets** (sandbox/test first):
   ```bash
   npx wrangler secret put PRODIGI_API_KEY --config wrangler.toml        # your Prodigi (sandbox) key
   npx wrangler secret put STRIPE_SECRET_KEY --config wrangler.toml      # sk_test_…
   npx wrangler deploy --config wrangler.toml
   ```
5. **Stripe webhook** — Stripe Dashboard → Developers → Webhooks → add endpoint
   `https://api.tor2dbear.com/meta-matic/stripe-webhook`, subscribed to **both**
   `checkout.session.completed` **and** `checkout.session.async_payment_succeeded`
   (the second is what fulfils delayed methods like Klarna/SEPA once they clear).
   Copy its signing secret and:
   ```bash
   npx wrangler secret put STRIPE_WEBHOOK_SECRET --config wrangler.toml  # whsec_…
   npx wrangler deploy --config wrangler.toml
   ```

Once **all three** secrets are set (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`PRODIGI_API_KEY`), `GET /print/config` returns `{enabled:true}` and the site reveals
the **"🖼 Order print"** button. It stays hidden until the webhook secret is in place —
deliberately, so payments are never taken before fulfilment can happen. (This means
the button only appears after step 5 below, not step 4 — that's expected.)

## Testing

`node --test "api/test/*.test.mjs"` from the repo root — no keys, no network. It runs the print
shop against faked Stripe, Prodigi and D1, priced with the live `[vars]` in
`wrangler.toml`: never below cost + margin, checkout charges the quote, and the webhook
orders exactly once, only when signed and paid. CI runs it on every pull request.

**The deployed API is live** (`PRODIGI_BASE = "https://api.prodigi.com"`, live Stripe
and Prodigi keys), and there is no sandbox Worker beside it yet
(`roadmap/sandbox-staging.md`). Do not switch `PRODIGI_BASE` or the secrets on the live
Worker to test: live Stripe with sandbox Prodigi charges customers for prints that
never ship. The setup steps above are how it was taken live the first time, on test
keys; going back to that means a separate Worker.

## Pricing (never out of pocket)

Modelled for a **VAT-registered seller selling B2C**:

`charge = (base + PRICE_MARGIN + PRICE_FIXED_FEE) / (1/(1 + vat) − PRICE_PCT_FEE) + PRICE_BUFFER`,
rounded up, where:

- **base** = the Prodigi quote (items + shipping), **ex-VAT**. Any VAT Prodigi charges is
  *input VAT* the seller reclaims (or is reverse-charged B2B), so it is not a real cost and
  is excluded — `base` is the seller's true cost.
- **PRICE_MARGIN** = your profit per print (ex-VAT).
- **vat** = *output VAT* you must charge the customer and remit. Under the EU distance-selling
  (OSS) threshold this is your home rate (`PRICE_VAT_RATE`, Swedish 25%) on **EU** B2C sales;
  **non-EU** sales are zero-rated exports (0% — the buyer pays any import VAT/duty). The EU
  member set is built into `printshop.js`; override any country via `PRICE_VAT_RATES`
  (JSON, e.g. `{"SE":0.12}` for a reduced art rate, or `{"GB":0.20}`).
- the divisor `1/(1 + vat) − pct` grosses the charge up for **both** the output VAT (due on the
  whole VAT-inclusive price) and Stripe's cut, so neither eats into the margin; **PRICE_BUFFER**
  absorbs FX/rounding.

Net effect: after remitting the output VAT and paying Stripe, you net exactly `base + margin`;
your real cost is `base`, so the margin is clean profit and you're never out of pocket. Tune
every `PRICE_*` var in `wrangler.toml`. **Confirm the VAT rate (art can be reduced-rated), the
OSS threshold, and export handling with your accountant** — the defaults are sensible, not advice.

## Notes / trade-offs

- **`/print-image` is open** (anyone can upload a ≤25 MB PNG to R2). Low-risk
  storage; add a per-IP limit with the `/claim` rate-limit work if needed.
- **Import duties/VAT** on international orders are the recipient's (note shown at
  checkout). At volume, add Stripe Tax (pay-per-use) or restrict `allowed_countries`.
- **Idempotency:** exactly-once fulfilment is enforced by D1 with a resume-safe state
  machine. The webhook records the Stripe **session id** in `print_orders` (PRIMARY KEY)
  as `pending` **before** ordering, then flips it to `done` only once Prodigi confirms.
  A Stripe retry of the same payment hits the primary key: if the row is `done` it's
  ack'd with no second order; if it's still `pending` (a prior attempt died mid-flight)
  the order is retried — safely, because the Prodigi POST carries an **`Idempotency-Key`**
  (the session id), so Prodigi creates at most one order per session. A DB error that is
  *not* a key collision (e.g. the migration hasn't run) returns `500` so Stripe keeps
  retrying rather than dropping a paid order. Buying the same work twice is two sessions
  → two orders (intended). The `print_orders` table ships in `schema.sql` — run it once
  before deploy (`npx wrangler d1 execute meta-matic-certs --remote --file=schema.sql --config wrangler.toml`).
  On a database that only has `certificates`, this creates `print_orders` correctly. If
  you ever created `print_orders` from an *earlier* build that lacked the `status` column,
  `CREATE TABLE IF NOT EXISTS` won't add it — run the one-line `ALTER TABLE … ADD COLUMN
  status …` migration noted in `schema.sql` instead (otherwise every webhook `INSERT`
  fails with "no column named status").
