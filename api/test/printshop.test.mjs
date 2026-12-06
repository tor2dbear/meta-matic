// The print shop's money path, tested through its one export with Stripe, Prodigi and D1
// replaced by fakes — no network, no keys, no dependencies (`node --test "api/test/*.test.mjs"`).
//
// What must never break: a print is never sold at a loss, a payment is never fulfilled
// twice or silently dropped, and nothing is ordered for an unsigned or unpaid webhook.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { handlePrintShop } from "../src/printshop.js";

// The live [vars] from api/wrangler.toml, so the tests price with what production prices with.
function liveVars() {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const section = toml.split(/^\[vars\]\s*$/m)[1].split(/^\[/m)[0];
  const vars = {};
  for (const line of section.split("\n")) {
    const m = line.match(/^([A-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (m) vars[m[1]] = m[2] ?? m[3];
  }
  return vars;
}
const VARS = liveVars();
const EU_VAT = Number(VARS.PRICE_VAT_RATE);
if (!(EU_VAT > 0)) throw new Error("PRICE_VAT_RATE not read from api/wrangler.toml");
const SECRETS = { STRIPE_SECRET_KEY: "sk_fake", STRIPE_WEBHOOK_SECRET: "whsec_fake", PRODIGI_API_KEY: "pk_fake" };

// ---- fakes ----
let calls, quoteBase, prodigiFails, dbFails;
function fakeDB() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      return {
        bind(...a) {
          return {
            async run() {
              if (dbFails) throw new Error(dbFails);
              if (/^INSERT/.test(sql)) {
                if (rows.has(a[0])) throw new Error("UNIQUE constraint failed: print_orders.session");
                rows.set(a[0], { serial: a[1], status: "pending" });
              } else if (/^UPDATE/.test(sql)) rows.get(a[1]).status = "done";
            },
            async first() { return rows.get(a[0]) || null; },
          };
        },
      };
    },
  };
}
let env;
beforeEach(() => {
  calls = []; quoteBase = 20; prodigiFails = false; dbFails = null;
  env = { ...VARS, ...SECRETS, DB: fakeDB() };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body });
    if (String(url).includes("prodigi")) {
      if (prodigiFails) return new Response(JSON.stringify({ message: "down" }), { status: 503 });
      if (String(url).endsWith("/quotes"))
        return Response.json({ quotes: [{ costSummary: { items: { amount: quoteBase * 0.7 }, shipping: { amount: quoteBase * 0.3 } } }] });
      return Response.json({ order: { id: "ord_1" } });
    }
    if (String(url).includes("stripe")) return Response.json({ id: "cs_1", url: "https://checkout.stripe.test/cs_1" });
    throw new Error("unexpected fetch " + url);
  };
});
const post = (path, body, headers = {}) =>
  handlePrintShop(path, new Request("https://api.test" + path, {
    method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body),
  }), env);

// What the seller keeps of a VAT-inclusive charge C (in euros), after remitting VAT and paying Stripe.
function sellerNets(cents, vat) {
  const C = cents / 100, pct = Number(VARS.PRICE_PCT_FEE), fixed = Number(VARS.PRICE_FIXED_FEE);
  return C / (1 + vat) - (pct * C + fixed);
}

// ---- pricing ----
test("a print is never sold at a loss: the seller nets at least cost + margin, everywhere", async () => {
  const margin = Number(VARS.PRICE_MARGIN);
  for (const base of [4.99, 12.5, 20, 37.8, 99.99, 250])
    for (const [country, vat] of [["SE", EU_VAT], ["DE", EU_VAT], ["US", 0], ["GB", 0], ["JP", 0]]) {
      quoteBase = base;
      const r = await post("/print-quote", { country, size: "20x20" });
      const { amount } = await r.json();
      assert.ok(Number.isInteger(amount), "an amount in whole cents");
      const nets = sellerNets(amount, vat);
      assert.ok(nets >= base + margin - 1e-9, `${country} at cost ${base}: nets ${nets.toFixed(4)} < ${base + margin}`);
      // …and the buffer is not lost to rounding: the cushion is at least most of PRICE_BUFFER.
      assert.ok(nets - (base + margin) >= Number(VARS.PRICE_BUFFER) * 0.5, `${country} at ${base}: buffer eaten`);
    }
});

test("a per-country VAT override is charged, and a malformed one falls back instead of under-charging", async () => {
  quoteBase = 20;
  env.PRICE_VAT_RATES = '{"SE":0.12}';
  const reduced = (await (await post("/print-quote", { country: "SE" })).json()).amount;
  assert.ok(sellerNets(reduced, 0.12) >= 20 + Number(VARS.PRICE_MARGIN));
  env.PRICE_VAT_RATES = "{not json";
  const fallback = (await (await post("/print-quote", { country: "SE" })).json()).amount;
  assert.ok(sellerNets(fallback, EU_VAT) >= 20 + Number(VARS.PRICE_MARGIN), "falls back to the full EU rate");
  assert.ok(fallback > reduced);
});

test("a Prodigi quote of zero, or no quote, is refused rather than priced", async () => {
  quoteBase = 0;
  assert.equal((await post("/print-quote", { country: "SE" })).status, 502);
  quoteBase = 20;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).endsWith("/quotes") ? Response.json({ quotes: [] }) : real(url, init);
  const r = await post("/print-quote", { country: "SE" });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /no quote/);
});

// ---- checkout ----
test("checkout charges exactly the quoted amount, locked to the quoted country and size", async () => {
  quoteBase = 31.4;
  const quoted = (await (await post("/print-quote", { country: "DE", size: "12x12" })).json()).amount;
  calls = [];
  const r = await post("/print-checkout", { serial: "42", imageKey: "42-abc.png", country: "de", size: "12x12" });
  assert.equal(r.status, 200);
  const quote = calls.find((c) => c.url.endsWith("/quotes"));
  assert.match(quote.body, /GLOBAL-CONS-FAP-12X12/, "quoted on the chosen size's SKU");
  const form = new URLSearchParams(calls.find((c) => c.url.includes("stripe")).body);
  assert.equal(form.get("line_items[0][price_data][unit_amount]"), String(quoted));
  assert.equal(form.get("shipping_address_collection[allowed_countries][0]"), "DE");
  assert.equal(form.get("metadata[size]"), "12x12");
  assert.equal(form.get("metadata[imageKey]"), "42-abc.png");
  // The cost is quoted in the currency it is charged in.
  assert.equal(JSON.parse(quote.body).currencyCode, VARS.PRINT_CURRENCY);
  assert.equal(form.get("line_items[0][price_data][currency]"), VARS.PRINT_CURRENCY.toLowerCase());
});

test("checkout without serial, image or a two-letter country opens no Stripe session", async () => {
  for (const body of [{ imageKey: "k", country: "SE" }, { serial: "1", country: "SE" }, { serial: "1", imageKey: "k", country: "S" }]) {
    const r = await post("/print-checkout", body);
    assert.equal(r.status, 400);
  }
  assert.equal(calls.filter((c) => c.url.includes("stripe")).length, 0);
});

test("the shop reports enabled only when every fulfilment secret is set, and never shows SKUs", async () => {
  const cfg = async () => (await handlePrintShop("/print/config", new Request("https://api.test/print/config"), env)).json();
  assert.equal((await cfg()).enabled, true);
  for (const k of Object.keys(SECRETS)) {
    const saved = env[k]; delete env[k];
    assert.equal((await cfg()).enabled, false, `enabled without ${k}`);
    env[k] = saved;
  }
  assert.doesNotMatch(JSON.stringify(await cfg()), /sku|GLOBAL-/i);
});

// ---- webhook ----
const session = (over = {}) => ({
  id: "cs_live_1", payment_status: "paid",
  metadata: { serial: "42", imageKey: "42-abc.png", country: "SE", size: "20x20" },
  customer_details: { name: "Ada", email: "ada@example.test" },
  shipping_details: { name: "Ada", address: { line1: "Gatan 1", city: "Göteborg", postal_code: "41101", country: "SE" } },
  ...over,
});
function signed(event, { secret = SECRETS.STRIPE_WEBHOOK_SECRET, t = Math.floor(Date.now() / 1000), extraV1 = [], validFirst = false } = {}) {
  const raw = JSON.stringify(event);
  const v1 = createHmac("sha256", secret).update(t + "." + raw).digest("hex");
  const decoys = extraV1.map((v) => `v1=${v}`);
  const sigs = validFirst ? [`v1=${v1}`, ...decoys] : [...decoys, `v1=${v1}`];
  return { raw, header: [`t=${t}`, ...sigs].join(",") };
}
const webhook = (event, opts) => {
  const { raw, header } = signed(event, opts);
  return post("/stripe-webhook", raw, { "stripe-signature": header });
};
const orders = () => calls.filter((c) => c.url.endsWith("/Orders"));
const completed = (s) => ({ type: "checkout.session.completed", data: { object: s } });

test("a paid checkout is ordered once, with the session id as Prodigi's idempotency key", async () => {
  const r = await webhook(completed(session()));
  assert.equal(r.status, 200);
  assert.equal(orders().length, 1);
  assert.equal(orders()[0].init.headers["Idempotency-Key"], "cs_live_1");
  assert.equal(env.DB.rows.get("cs_live_1").status, "done");
  const body = JSON.parse(orders()[0].body);
  assert.equal(body.recipient.address.countryCode, "SE");
  assert.match(body.items[0].assets[0].url, /\/print-image\/42-abc\.png$/);
});

test("the order is for the size that was paid for, shipped the way it was quoted", async () => {
  await post("/print-checkout", { serial: "42", imageKey: "42-abc.png", country: "SE", size: "12x12" });
  const quoted = JSON.parse(calls.find((c) => c.url.endsWith("/quotes")).body);
  await webhook(completed(session({ metadata: { serial: "42", imageKey: "42-abc.png", country: "SE", size: "12x12" } })));
  const order = JSON.parse(orders()[0].body);
  assert.equal(order.items[0].sku, quoted.items[0].sku);
  assert.equal(order.items[0].sku, "GLOBAL-CONS-FAP-12X12");
  assert.equal(order.shippingMethod, quoted.shippingMethod);
  assert.equal(order.shippingMethod, VARS.PRODIGI_SHIPPING);
});

test("a Stripe retry of a fulfilled session orders nothing more", async () => {
  await webhook(completed(session()));
  const r = await webhook(completed(session()));
  assert.equal(r.status, 200);
  assert.equal(orders().length, 1);
});

test("an unsigned, wrongly signed or stale webhook orders nothing", async () => {
  const ev = completed(session());
  assert.equal((await post("/stripe-webhook", JSON.stringify(ev), {})).status, 400);
  assert.equal((await webhook(ev, { secret: "whsec_wrong" })).status, 400);
  assert.equal((await webhook(ev, { t: Math.floor(Date.now() / 1000) - 3600 })).status, 400);
  assert.equal(orders().length, 0);
});

test("during a secret rotation, a webhook signed with either secret is accepted", async () => {
  assert.equal((await webhook(completed(session()), { extraV1: ["0".repeat(64)] })).status, 200);
  assert.equal((await webhook(completed(session({ id: "cs_live_2" })), { extraV1: ["0".repeat(64)], validFirst: true })).status, 200);
  assert.equal(orders().length, 2);
});

test("a completed but unpaid checkout (SEPA, Klarna) is not fulfilled until payment succeeds", async () => {
  await webhook(completed(session({ payment_status: "unpaid" })));
  assert.equal(orders().length, 0);
  await webhook({ type: "checkout.session.async_payment_succeeded", data: { object: session() } });
  assert.equal(orders().length, 1);
});

test("no shipping address means no order, never a broken shipment", async () => {
  const r = await webhook(completed(session({ shipping_details: { name: "Ada", address: {} } })));
  assert.equal(r.status, 200);
  assert.equal(orders().length, 0);
});

test("the newer collected_information address is used", async () => {
  const s = session({ shipping_details: null, collected_information: { shipping_details: { name: "Ada",
    address: { line1: "Vägen 2", city: "Lund", postal_code: "22100", country: "SE" } } } });
  await webhook(completed(s));
  assert.equal(JSON.parse(orders()[0].body).recipient.address.line1, "Vägen 2");
});

test("Prodigi down: 500 so Stripe retries, the row stays pending, and the retry orders it", async () => {
  prodigiFails = true;
  assert.equal((await webhook(completed(session()))).status, 500);
  assert.equal(env.DB.rows.get("cs_live_1").status, "pending");
  prodigiFails = false;
  assert.equal((await webhook(completed(session()))).status, 200);
  assert.equal(env.DB.rows.get("cs_live_1").status, "done");
  assert.ok(orders().every((o) => o.init.headers["Idempotency-Key"] === "cs_live_1"), "every attempt carries the same key");
});

test("the database down is a 500 (retry), never a 200 that would drop a paid order", async () => {
  dbFails = "D1_ERROR: no such table: print_orders";
  assert.equal((await webhook(completed(session()))).status, 500);
  assert.equal(orders().length, 0);
});
