/** Placing a signed quote in BigCommerce as an order awaiting payment: once, at the signed total, and its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { CUSTOMER, instance, strangerKey } from "./helpers.ts";

const BASKET = { items: [{ item: "111", variant: "201", options: ["31.42"], quantity: 2 }, { item: "112", options: ["32.44"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

async function quoted(which = instance()) {
  const token = await which.connect();
  const q = await which.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    which.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...BASKET.items[0], note: "gift, <b>no</b> price tag" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "I will come at lunch", ...over } });
  return { a: which, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one order in BigCommerce, awaiting payment, marked, at the signed total", async () => {
  const { a, token, place, jws } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(a.bc.state.orders.size, 1);
  const made = [...a.bc.state.orders.values()][0];
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  assert.deepEqual(made.input, {
    status_id: 7, customer_id: 0, external_source: "Chat (BizPlug)", external_order_id: `bizplug-${key}`,
    billing_address: { first_name: "Ana", last_name: "Silva", street_1: "12 Brick Lane", city: "London", zip: "E1 6RF", country: "United Kingdom", country_iso2: "GB", email: CUSTOMER.email, phone: CUSTOMER.phone },
    products: [{ product_id: 111, quantity: 2, variant_id: 201, product_options: [{ id: 31, value: "42" }] }, { product_id: 112, quantity: 1, product_options: [{ id: 32, value: "44" }] }],
    customer_message: "I will come at lunch",
    staff_notes: "Pickup 2027-03-01 10:30 (Europe/London) at location 1, placed through BizPlug: the customer pays at pickup.\nLinen blazer (Black / M): gift, no price tag\nPhone: +44 7700 900142",
  });
  assert.equal(made.view.total_inc_tax, "311.4000", "BigCommerce's own total is the signed one");

  // Placed again (BizPlug retries, or the customer presses twice): the same answer, still one order.
  assert.deepEqual((await place()).json, r.json);
  assert.equal(a.bc.state.orders.size, 1);

  // Its state follows BigCommerce's status.
  const state = async () => (await a.bizplug.call("GET", `/v1/order/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", updated_at: "2027-03-01T10:00:00Z" });
  for (const [status, expected] of [[11, "accepted"], [8, "ready"], [10, "completed"], [6, "declined"], [5, "cancelled"], [4, "cancelled"]] as const) {
    made.view.status_id = status;
    assert.equal((await state()).state, expected, String(status));
  }
  made.view.status_id = 7;
  made.view.is_deleted = true;
  assert.equal((await state()).state, "cancelled", "archived");
});

test("order: when BigCommerce does not answer, the quote is held back for a while, then tried again, never twice", async () => {
  const { a, place } = await quoted();
  a.bc.fail(0, (c) => c.method === "POST" && c.path === "/v2/orders");
  assert.equal((await place()).status, 503);
  assert.equal((await place()).json.error.code, "upstream_unavailable", "held back: the first attempt may have made an order");
  a.time.advance(2 * 60_000 + 1);
  const first = await place();
  assert.equal(first.json.state, "requested");
  const r = await place();
  assert.deepEqual(r.json, first.json);
  assert.equal(a.bc.state.orders.size, 1, "no second order");
  const ext = [...a.bc.state.orders.values()][0].view.external_order_id;
  assert.ok(a.bc.calls.some((c) => c.method === "GET" && c.path === "/v2/orders" && c.query.get("external_order_id") === ext));
});

test("order: when BigCommerce made the order but its answer was lost, the retry finds it by external_order_id", async () => {
  const { a } = await quoted();
  let lost = true;
  const real = a.bc.fetch;
  const wrapped = async (u: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const res = await real(u, init);
    if (lost && init.method === "POST" && u.endsWith("/v2/orders")) {
      lost = false;
      throw new TypeError("connection reset after the order was made");
    }
    return res;
  };
  const b = instance({ bc: { ...a.bc, fetch: wrapped as never }, store: a.store, time: a.time, env: a.env });
  const token = await b.connect();
  const q = await b.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  const body = { method: "host_confirms", offer: q.json.offer.signature.jws, ...BASKET, customer: CUSTOMER };
  assert.equal((await b.bizplug.call("POST", "/v1/order", { token, body })).status, 503);
  assert.equal(a.bc.state.orders.size, 1, "BigCommerce made it");
  b.time.advance(2 * 60_000 + 1);
  const r = await b.bizplug.call("POST", "/v1/order", { token, body });
  assert.equal(r.json.state, "requested", r.text);
  assert.equal(a.bc.state.orders.size, 1, "found, not made twice");
});

test("order: a price changed, an item sold out, tax taken out of the prices, or an order BigCommerce refuses: nothing stays made", async () => {
  const { a, place } = await quoted();
  // The catalog price changed after the quote: nothing is sent.
  a.bc.state.products[0].variants[0].calculated_price = 135;
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices changed/);
  assert.equal(a.bc.state.orders.size, 0);
  a.bc.state.products[0].variants[0].calculated_price = 129;
  a.bc.state.products[0].variants[0].inventory_level = 1;
  assert.match((await place()).json.error.message, /no longer available \(insufficient_stock\)/);
  a.bc.state.products[0].variants[0].inventory_level = 3;
  a.bc.state.store.is_price_entered_with_tax = false;
  assert.equal((await place()).status, 409);
  a.bc.state.store.is_price_entered_with_tax = true;
  a.bc.fail(400, (c) => c.method === "POST" && c.path === "/v2/orders", 1, [{ status: 400, message: "The field 'email' is invalid." }]);
  const refused = await place();
  assert.deepEqual([refused.status, refused.json.error.message], [400, "BigCommerce refused the order (The field 'email' is invalid.)."]);
  assert.equal(a.bc.state.orders.size, 0);
  // Nothing was made each time, so the same quote can still be placed.
  assert.equal((await place()).json.state, "requested");
  assert.equal(a.bc.state.orders.size, 1);
});

test("order: BigCommerce pricing the order at another total than the signed one archives it at once", async () => {
  const { a, place } = await quoted();
  // A price list or customer-group price the catalog does not show: BigCommerce's order total differs from the quote.
  a.bc.state.orderDelta = 500;
  const r = await place();
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  assert.match(r.json.error.message, /prices changed/);
  const [made] = [...a.bc.state.orders.values()];
  assert.equal(made.view.is_deleted, true, "archived");
  // Archiving fails: the claim is held, and the retry archives the order it finds, never answering it.
  a.bc.fail(0, (c) => c.method === "DELETE");
  assert.equal((await place()).status, 503);
  const left = [...a.bc.state.orders.values()].at(-1);
  assert.equal(left.view.is_deleted, false, "left behind");
  a.time.advance(2 * 60_000 + 1);
  assert.equal((await place()).status, 409);
  assert.equal(left.view.is_deleted, true);
  // Once BigCommerce prices it as quoted, the same quote is placed.
  a.bc.state.orderDelta = 0;
  assert.equal((await place()).json.state, "requested");
  assert.equal([...a.bc.state.orders.values()].filter((o) => !o.view.is_deleted).length, 1);
});

test("order: only a quote this adapter signed, for this connection and basket, unexpired, by a method it takes", async () => {
  const { a, place, jws, token } = await quoted();
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: signJws(payloadOf(jws), strangerKey, "x") }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "116", quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "bizplug_checkout" }), /^400 This adapter does not take orders by bizplug_checkout/);
  assert.match(await msg({ customer: { name: "Ana" } }), /^400 customer.email/);
  assert.match(await msg({}, await a.connect()), /^400 offer is not a quote for this connection/);
  assert.equal((await a.bizplug.call("POST", "/v1/order", { token, body: {}, signature: false })).status, 401);
  a.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(a.bc.state.orders.size, 0);
});

test("cancel: an order awaiting payment is cancelled in BigCommerce; one the shop took is not; an unknown id is 404", async () => {
  const { a, token, place } = await quoted();
  const { id } = (await place()).json;
  const del = () => a.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal([...a.bc.state.orders.values()][0].view.status_id, 5);
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");
  assert.equal((await a.bizplug.call("GET", `/v1/order/${id}`, { token })).json.state, "cancelled");

  const second = await quoted(a);
  const placed = (await second.place()).json;
  [...a.bc.state.orders.values()].at(-1).view.status_id = 11;
  const refused = await a.bizplug.call("DELETE", `/v1/order/${placed.id}`, { token: second.token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  assert.equal((await a.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token })).status, 404, "another connection's order");
});
