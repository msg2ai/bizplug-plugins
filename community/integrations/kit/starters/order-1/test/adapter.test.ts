/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every call
 * here is signed the way BizPlug signs it. Keep these when you change the adapter for your shop system: most of them
 * are about order/1, not about Starter Shop.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../src/index.ts";
import { CUSTOMER, KEY, fakeSystem, makeApp, products } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
const IMG = "https://cdn.shop.example/img";
const PICKUP = { type: "pickup", when: "asap" };
/** Two blazers in black, size M, and a tote with gift wrap: 2 × 129.00 + 24.50 + 3.00. */
const BASKET = { items: [{ item: "101", variant: "101-bm", quantity: 2 }, { item: "102", options: ["wrap"], quantity: 1 }], fulfilment: PICKUP };
const TOTAL = 28550;

/** A signed quote for `basket`, and the body /v1/order takes for it. */
async function quoteFor(app: App, token: string, basket: Record<string, unknown> = BASKET) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: basket });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...basket, customer: CUSTOMER, note: "I'll come by bike." });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test("connect: the key is checked with the shop system, the token carries the connection, status asks the shop", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Starter Shop: Linen & Thread");
  const token = r.json.connection_token as string;
  assert.match(token, /^str_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  assert.deepEqual((await app.bizplug.call("GET", "/v1/status", { token })).json, { ok: true, label: "Starter Shop: Linen & Thread", billing: { state: "free" } });
  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }, { api_key: KEY, pickup_hours: "weekdays" }, { api_key: KEY, lead_minutes: "-5" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(fields));
  }
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/menu")).status, 401, "no token");
});

test("location: the shop, its address and zone, the pickup hours it typed and how it takes orders", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/location", { token: await app.connect({ pickup_hours: "mon-fri 10:00-19:00; sat 10:00-14:00", lead_minutes: "45" }) });
  assert.deepEqual(r.json, {
    id: "lisbon-1", name: "Linen & Thread", currency: "EUR", timezone: "Europe/Lisbon",
    address: { line1: "Rua Augusta 10", city: "Lisboa", postal_code: "1100-053", country: "PT" }, phone: "+351 21 000 0000",
    hours: [...["mon", "tue", "wed", "thu", "fri"].map((day) => ({ day, open: "10:00", close: "19:00" })), { day: "sat", open: "10:00", close: "14:00" }],
    fulfilment: ["pickup"], methods: ["host_confirms", "bizplug_checkout"], lead_minutes: 45,
  });
});

test("menu: variants with attributes, SKU, stock and photo; add-ons; no price rather than a rounded one", async () => {
  const app = makeApp();
  const m = (await app.bizplug.call("GET", "/v1/menu", { token: await app.connect() })).json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax, m.truncated], ["EUR", true, true, undefined]);
  assert.deepEqual(m.categories, [{ id: "jackets", name: "Jackets" }, { id: "bags", name: "Bags" }, { id: "home", name: "Home" }], "only collections in use");
  assert.deepEqual(m.items.map((i: { id: string }) => i.id), ["101", "102", "103", "105"], "an inactive product is not on offer");
  const [blazer, tote, socks, candle] = m.items;
  const attrs = (colour: string, size: string) => [{ name: "Colour", value: colour }, { name: "Size", value: size }];
  assert.deepEqual(blazer, {
    id: "101", name: "Linen blazer", description: "Unlined, washed linen.", category_ids: ["jackets"], image_urls: [`${IMG}/blazer.jpg`], option_groups: [],
    price: 12900, available: true, variant_required: true,
    variants: [
      { id: "101-bm", name: "Black / M", price: 12900, available: true, stock: 3, sku: "LB-101-bm", image_url: `${IMG}/blazer-black.jpg`, attributes: attrs("Black", "M") },
      { id: "101-bl", name: "Black / L", price: 13900, available: false, stock: 0, sku: "LB-101-bl", attributes: attrs("Black", "L") },
      { id: "101-nm", name: "Navy / M", price: 12900, available: true, sku: "LB-101-nm", attributes: attrs("Navy", "M") },
    ],
  });
  assert.deepEqual(tote.option_groups, [{ id: "add-ons", name: "Add-ons", min: 0, max: 1, options: [{ id: "wrap", name: "Gift wrap", price: 300 }] }]);
  assert.deepEqual([tote.price, tote.stock, tote.variant_required], [2450, undefined, undefined], "not counted: no stock");
  assert.deepEqual([socks.price, socks.stock, socks.sku], [900, 5, "SOCK-1"]);
  assert.equal(candle.price, null, "12.345 EUR is not an amount in cents");
});

test("menu: q and category ask the shop's own search; a catalog of more than 500 says truncated", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await app.bizplug.call("GET", "/v1/menu?q=linen%20blazer", { token });
  assert.deepEqual(q.json.items.map((i: { id: string }) => i.id), ["101"]);
  assert.equal(app.system.calls.at(-1)!.query.get("search"), "linen blazer");
  const c = await app.bizplug.call("GET", "/v1/menu?category=bags", { token });
  assert.deepEqual([c.json.items.map((i: { id: string }) => i.id), c.json.categories], [["102"], [{ id: "bags", name: "Bags" }]]);
  assert.equal((await app.bizplug.call("GET", `/v1/menu?q=${"x".repeat(101)}`, { token })).status, 400);
  assert.equal((await app.bizplug.call("GET", "/v1/menu?category=a%20b", { token })).status, 400);

  const tote = products()[1];
  const big = makeApp({ system: fakeSystem({ products: Array.from({ length: 520 }, (_, i) => ({ ...tote, id: `t${i}`, title: `Tote ${i}` })) }) });
  const m = (await big.bizplug.call("GET", "/v1/menu", { token: await big.connect() })).json;
  assert.deepEqual([m.items.length, m.truncated], [500, true]);
  assert.equal(big.system.to("/v1/products", "GET").length, 5, "five pages of 100");
});

test("quote: priced from the products as they are now, signed, for exactly the basket asked", async () => {
  const app = makeApp();
  const q = await quoteFor(app, await app.connect());
  assert.equal(q.answer.state, "quoteable");
  assert.equal(q.answer.offer.kind, "signed_order_offer");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, ...rest } = q.offer;
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  assert.deepEqual(rest, {
    kind: "order_offer", protocol_version: "0.1", contract: "order/1", canonical_domain: "starter.adapter.example", node_id: "starter",
    generated_at: "2027-03-01T12:00:00Z", valid_until: "2027-03-01T12:10:00Z",
    request: { items: [{ item: "101", variant: "101-bm", options: [], quantity: 2 }, { item: "102", options: ["wrap"], quantity: 1 }], fulfilment: PICKUP },
    agent_permission: { may_quote_as_official_direct_offer: true },
    availability: { available: true },
    lines: [
      { item: "101", variant: "101-bm", name: "Linen blazer (Black / M)", options: [], quantity: 2, unit_price: 12900, total: 25800 },
      { item: "102", name: "Canvas tote", options: [{ id: "wrap", name: "Gift wrap", price: 300 }], quantity: 1, unit_price: 2750, total: 2750 },
    ],
    price: { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: TOTAL, charges: [], discounts: [], taxes: [], total: TOTAL },
    fulfilment: { ...PICKUP, ready_at: "2027-03-01T12:30:00Z" },
    ordering: { methods: ["host_confirms", "bizplug_checkout"] },
  });
});

test("quote: what cannot be ordered is said per line, so the assistant can change the basket", async () => {
  const app = makeApp();
  const token = await app.connect({ pickup_hours: "mon-sat 10:00-19:00" });
  const problems = async (items: unknown[], fulfilment: unknown = PICKUP) => {
    const r = await app.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } });
    assert.equal(r.json.state, "unavailable", r.text);
    assert.equal(r.json.offer, undefined);
    return r.json.problems;
  };
  assert.deepEqual(
    await problems([
      { item: "101", quantity: 1 },
      { item: "101", variant: "101-bl", quantity: 1 },
      { item: "101", variant: "101-bm", quantity: 2 },
      { item: "101", variant: "101-bm", quantity: 2 },
      { item: "999", quantity: 1 },
      { item: "104", quantity: 1 },
      { item: "102", options: ["ribbon"], quantity: 1 },
      { item: "105", quantity: 1 },
      { item: "103", variant: "103-x", quantity: 1 },
    ]),
    [
      { line: 0, item: "101", reason: "variant_required" },
      { line: 1, item: "101", reason: "sold_out" },
      { line: 2, item: "101", reason: "insufficient_stock", stock: 3 },
      { line: 3, item: "101", reason: "insufficient_stock", stock: 3 },
      { line: 4, item: "999", reason: "unknown_item" },
      { line: 5, item: "104", reason: "unknown_item" },
      { line: 6, item: "102", reason: "unknown_option" },
      { line: 7, item: "105", reason: "no_price" },
      { line: 8, item: "103", reason: "unknown_option" },
    ],
  );
  const socks = [{ item: "103", quantity: 1 }];
  assert.deepEqual(await problems(socks, { type: "pickup", when: "2027-03-01T12:10:00Z" }), [{ reason: "too_soon" }]);
  assert.deepEqual(await problems(socks, { type: "pickup", when: "2027-03-01T20:00:00Z" }), [{ reason: "closed" }]);
  assert.deepEqual(await problems(socks, { type: "delivery", when: "asap", postal_code: "1100-053" }), [{ reason: "fulfilment_not_offered" }]);
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { items: [{ item: "103", quantity: 100 }], fulfilment: PICKUP } })).status, 400, "the kit's limits");

  const taxAdded = makeApp({ system: fakeSystem({ includeTax: false }) });
  const r = await taxAdded.bizplug.call("POST", "/v1/quote", { token: await taxAdded.connect(), body: BASKET });
  assert.equal(r.json.state, "unknown", "a tax it cannot state exactly is never guessed");
});

test("order host_confirms: one quote makes one order however often it is sent; state; cancel", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/order", { token, body: q.body("host_confirms") });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.state, "requested");
  assert.match(first.json.id, /^[A-Za-z0-9_-]{23,128}$/);
  const again = await Promise.all([1, 2].map(() => app.bizplug.call("POST", "/v1/order", { token, body: q.body("host_confirms") })));
  assert.deepEqual(again.map((a) => a.json), [first.json, first.json]);
  const sent = app.system.to("/v1/orders", "POST");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, {
    lines: [{ product_id: "101", variant_id: "101-bm", add_on_ids: [], quantity: 2 }, { product_id: "102", add_on_ids: ["wrap"], quantity: 1 }],
    customer: CUSTOMER, pickup_at: "2027-03-01T12:30:00Z", note: "Placed through BizPlug.\nI'll come by bike.", status: "pending",
  });
  assert.equal(app.system.catalog[0].variants[0].stock, 1, "the shop holds the stock");
  assert.equal((await app.bizplug.call("POST", "/v1/order", { token, body: q.body("bizplug_checkout") })).status, 400, "the same quote cannot be placed another way");

  const state = (await app.bizplug.call("GET", `/v1/order/${first.json.id}`, { token })).json;
  assert.deepEqual(state, { id: first.json.id, state: "requested", updated_at: "2027-03-01T12:00:00Z" });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/order/${first.json.id}`, { token })).json, { state: "cancelled" });
  assert.equal((await app.bizplug.call("GET", `/v1/order/${first.json.id}`, { token })).json.state, "cancelled");

  // Once the shop has accepted an order, the customer calls the shop.
  const second = await app.bizplug.call("POST", "/v1/order", { token, body: (await quoteFor(app, token)).body("host_confirms") });
  app.system.orders.get("O5002")!.status = "accepted";
  assert.equal((await app.bizplug.call("GET", `/v1/order/${second.json.id}`, { token })).json.state, "accepted");
  const late = await app.bizplug.call("DELETE", `/v1/order/${second.json.id}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
});

test("order bizplug_checkout: a hold long enough for the checkout, confirmed once with the signed total", async () => {
  const app = makeApp();
  const token = await app.connect();
  const held = await app.bizplug.call("POST", "/v1/order", { token, body: (await quoteFor(app, token)).body("bizplug_checkout") });
  assert.deepEqual([held.json.state, held.json.hold_until], ["held", "2027-03-01T12:45:00Z"]);
  const id = held.json.id as string;
  const pay = (amount: number, currency = "EUR") => app.bizplug.call("POST", `/v1/order/${id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_1", amount, currency } } });
  assert.equal((await pay(TOTAL - 1)).status, 400, "another amount than the one signed");
  assert.equal((await pay(TOTAL, "USD")).status, 400);
  const confirmed = await pay(TOTAL);
  assert.deepEqual(confirmed.json, { state: "confirmed", order_reference: "O5001" });
  assert.deepEqual((await pay(TOTAL)).json, confirmed.json, "BizPlug repeats the call: it is paid once");
  assert.equal(app.system.orders.get("O5001")!.paid, "pi_1");
  assert.equal((await app.bizplug.call("GET", `/v1/order/${id}`, { token })).json.state, "confirmed");
  assert.equal((await app.bizplug.call("DELETE", `/v1/order/${id}`, { token })).status, 409, "a paid order is not released here");

  // An unpaid hold is released; one that ran out cannot be paid.
  const other = await app.bizplug.call("POST", "/v1/order", { token, body: (await quoteFor(app, token, { items: [{ item: "103", quantity: 1 }], fulfilment: PICKUP })).body("bizplug_checkout") });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/order/${other.json.id}`, { token })).json, { state: "released" });
  assert.equal((await app.bizplug.call("GET", `/v1/order/${other.json.id}`, { token })).json.state, "released");
  const third = await app.bizplug.call("POST", "/v1/order", { token, body: (await quoteFor(app, token, { items: [{ item: "103", quantity: 2 }], fulfilment: PICKUP })).body("bizplug_checkout") });
  app.time.advance(46 * 60_000);
  const late = await app.bizplug.call("POST", `/v1/order/${third.json.id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_2", amount: 1800, currency: "EUR" } } });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  assert.equal((await app.bizplug.call("GET", `/v1/order/${third.json.id}`, { token })).json.state, "released");
});

test("order: sold out since the quote answers 409 and nothing stays claimed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token, { items: [{ item: "103", quantity: 5 }], fulfilment: PICKUP });
  app.system.catalog[2].stock = 2;
  const r = await app.bizplug.call("POST", "/v1/order", { token, body: q.body("host_confirms") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  app.system.catalog[2].stock = 5;
  assert.equal((await app.bizplug.call("POST", "/v1/order", { token, body: q.body("host_confirms") })).json.state, "requested");
});

test("order: only a quote this adapter signed for this connection, still valid and for the same basket", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/order", { token: as, body })).status, 400);
  await refused(q.body("host_confirms"), other);
  await refused({ ...q.body("host_confirms"), items: [{ item: "101", variant: "101-bm", quantity: 3 }] });
  await refused({ ...q.body("host_confirms"), offer: `${q.jws.slice(0, -3)}AAA` });
  await refused(q.body("partner_link"));
  await refused({ ...q.body("host_confirms"), customer: { name: "Ana Silva" } });
  app.time.advance(11 * 60_000);
  await refused(q.body("host_confirms"));
  assert.equal(app.system.to("/v1/orders").length, 0);
  // An order id opens only for its own connection.
  const placed = await app.bizplug.call("POST", "/v1/order", { token, body: (await quoteFor(app, token)).body("host_confirms") });
  assert.equal((await app.bizplug.call("GET", `/v1/order/${placed.json.id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/order/O5001", { token })).status, 404);
});

test("disconnect ends the token; a key the shop stopped taking answers 401; the shop's trouble is a 503", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  app.system.revoke(KEY);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);

  const down = makeApp({ system: fakeSystem({ on: (c) => (c.path === "/v1/collections" ? new Response("<html>Maintenance</html>", { status: 502 }) : undefined) }) });
  const m = await down.bizplug.call("GET", "/v1/menu", { token: await down.connect() });
  assert.deepEqual([m.status, m.json.error.code], [503, "upstream_unavailable"]);
  assert.ok(!m.text.includes("Maintenance"), "nothing of the shop's answer is passed on");
});
