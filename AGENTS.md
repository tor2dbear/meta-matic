# AGENTS.md — Méta-Matic ∞

> **Shared rules:** this repo follows the tor2dbear shared rules, vendored in
> [`.shared/`](.shared/AGENTS.md). Read `.shared/AGENTS.md` first; this file adds what is
> particular to Méta-Matic, and `## Local deviations` at the end says where it differs.

A generative art piece on one static page (`index.html`), with a small API Worker (`api/`) for
certificates and an order-a-print shop. Read [`README.md`](README.md) (Swedish) for what it is,
[`NOTES.md`](NOTES.md) for the thesis and decisions already taken — including directions tried
and rejected, so they are not tried again — and [`DEPLOY.md`](DEPLOY.md) for what deploys what.
The plan lives as pucks in [`roadmap/`](roadmap/).

## Two Workers

- **The site** — the repo root, served as static assets by the root `wrangler.jsonc`, deployed by
  Cloudflare Workers Builds: `main` → production, other branches → preview URL.
- **The API** — `api/` (`api/wrangler.toml`, with D1 and R2), deployed **by hand** from `main`
  after a merge that changed it: `cd api && npx wrangler deploy --config wrangler.toml`. It is
  never deployed per branch: it runs with live Stripe and Prodigi keys.

**Every wrangler command in `api/` needs `--config wrangler.toml`** — `deploy`, `secret put`,
`d1 execute`, all of them. Without it wrangler finds the root `wrangler.jsonc` and acts on the
public *site* Worker: a `secret put` would put a Stripe key on `meta-matic`. The commands in
`api/README.md` carry it.

Order and secrets for the API:
- **Schema first.** A change to `api/schema.sql` is applied to the remote database
  (`npx wrangler d1 execute meta-matic-certs --remote --file=schema.sql --config wrangler.toml`)
  *before* the code that needs it is deployed — otherwise the Stripe webhook's insert fails,
  paid orders go unfulfilled and Stripe keeps retrying.
- **Secrets never go in `wrangler.toml`**: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and
  `PRODIGI_API_KEY` are Worker secrets. The "Order print" button stays hidden until all three
  exist (`/print/config`).

## Security boundaries

- **The API handles real money, and there is no sandbox.** `api/src/printshop.js` creates
  Stripe checkouts, receives the Stripe webhook and places Prodigi orders; prices are computed so
  a print is never sold at a loss (`PRICE_*` in `api/wrangler.toml`). There is one API Worker and
  it is live (`PRODIGI_BASE` is the live Prodigi API, the Stripe keys are live); `api/README.md`'s
  "One-time setup" is how it was first taken live on test keys, and a staging setup is a puck
  (`roadmap/sandbox-staging.md`). Until it exists: a change to `printshop.js` or to the
  `PRICE_*`/`PRODIGI_*` vars gets a security review and is deployed only with Torbjörn's
  go-ahead, and nobody changes `PRODIGI_BASE` or the secrets on `meta-matic-api` to "test" — live
  Stripe with sandbox Prodigi charges real customers for prints that never ship.
- **Open CORS by design** (a public art piece): every API route answers any origin — claims and
  certificates (`api/src/index.js`, `api/schema.sql`) as well as the print shop, including
  `/print-checkout` and the `/print-image` upload to R2. So what a request may write, and how
  much, is the boundary.
- **What the site serves** is the repo root minus `.assetsignore`. A new top-level file or
  folder is either added there or meant to be public.

## The gate

`.github/workflows/check.yml` runs on every pull request: the shared fleet checks, the tests, and
a dry-run deploy of both Workers, which catches a broken config or a script that doesn't bundle.

**Tests:** `node --test "api/test/*.test.mjs"` (Node's own runner, no install). They cover the print shop's
money path through `handlePrintShop`, with Stripe, Prodigi and D1 faked and the prices taken from
the live `[vars]` in `api/wrangler.toml`: a print is never sold below cost + margin, checkout
charges what was quoted, and the webhook orders exactly once, only when signed and paid, and
answers 500 (so Stripe retries) whenever an order could otherwise be dropped. A change to
`printshop.js` comes with a test that fails without it. The page itself has no tests; check a
visual change in the branch's preview URL and show it in the PR.

## Local deviations

- **Tests only for the API's money path** (`.shared/rules/review.md`): the page (`index.html`)
  and the certificate routes have no tests, so a finding there is fixed and shown in the branch's
  preview URL instead of with a failing test. Anything touching the money path still waits for
  Torbjörn as above.
- **The custom domain is set in the dashboard** (`.shared/rules/cloudflare.md`), not by
  `routes` in `wrangler.jsonc`. Leave it until the deploy is touched for another reason.
- **No changelog or version yet** (`.shared/rules/versioning.md`): Méta-Matic has had no
  releases; the fleet check runs without its changelog part. Start `CHANGELOG.md` and a
  `package.json` version at the first release.
- **wrangler is not pinned in `package.json`** (`.shared/rules/cloudflare.md`) — there is no
  `package.json`. The gate pins the major (`npx --yes wrangler@4`).
- **The API is deployed by hand** (see above), not by CI or Workers Builds.
- **Puck frontmatter** (`.shared/rules/roadmap.md`): not validated in the gate yet.
