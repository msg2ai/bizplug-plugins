/** Placing a signed quote in WooCommerce as an order the shop confirms: once, at the signed total, and its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { CUSTOMER, fakeWoo, instance, strangerKey } from "./helpers.ts";

const BASKET = { items: [{ item: "101", variant: "1011", quantity: 2 }, { item: "102", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

async function quoted(which = instance(), fields: Record<string, string> = {}) {
  const token = await which.connect(fields);
  const q = await which.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    which.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...BASKET.items[0], note: "for Mum, <i>no card</i>" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "Collecting after work", ...over } });
  return { a: which, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one order in WooCommerce, made pending at the signed total, then on hold for the shop", async () => {
  const { a, token, place, offer, jws } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(a.woo.state.orders.size, 1);
  const o = [...a.woo.state.orders.values()][0];
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  const create = a.woo.calls.find((c) => c.method === "POST" && c.path === "/orders")!;
  assert.deepEqual([create.body.status, create.body.set_paid, create.query.dp], ["pending", false, "2"]);
  assert.deepEqual(create.body.line_items, [{ product_id: 101, variation_id: 1011, quantity: 2, meta_data: [{ key: "Note", value: "for Mum, no card" }] }, { product_id: 102, quantity: 1 }]);
  assert.deepEqual(create.body.shipping_lines, [{ method_id: "local_pickup", method_title: "Pickup in store", total: "0.00" }]);
  assert.deepEqual(create.body.billing, { first_name: "Ana", last_name: "Silva", email: CUSTOMER.email, phone: CUSTOMER.phone });
  assert.deepEqual(create.body.meta_data, [{ key: "bizplug_offer", value: key }, { key: "bizplug_pickup_at", value: offer.fulfilment.ready_at }]);
  assert.equal(create.body.customer_note, "Pickup 2027-03-01 12:30 (Europe/London), placed through BizPlug: the customer pays in store.\nCollecting after work");
  assert.deepEqual([o.status, o.total], ["on-hold", "94.99"], "moved on to on hold once its total was the signed one");

  assert.deepEqual((await place()).json, r.json, "placed again: the same answer");
  assert.equal(a.woo.state.orders.size, 1);

  const state = async () => (await a.bizplug.call("GET", `/v1/order/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", updated_at: "2027-03-01T12:00:00Z" });
  for (const [status, expected] of [["processing", "accepted"], ["completed", "completed"], ["failed", "declined"], ["refunded", "cancelled"]]) {
    o.status = status;
    assert.equal((await state()).state, expected, status);
  }
});

test("order: a shop that chose `pending` keeps it pending; a JPY store's figures have no decimals", async () => {
  const w = fakeWoo();
  w.state.general.find((s) => s.id === "woocommerce_currency")!.value = "JPY";
  w.state.variations[0].price = "3500";
  w.state.products[1].price = "2499";
  const { a, place } = await quoted(instance({ woo: w }), { order_status: "pending" });
  assert.equal((await place()).json.state, "requested");
  const o = [...a.woo.state.orders.values()][0];
  const create = a.woo.calls.find((c) => c.method === "POST" && c.path === "/orders")!;
  assert.deepEqual([o.status, o.total, create.query.dp, create.body.shipping_lines[0].total], ["pending", "9499", "0", "0"]);
});

test("order: an answer lost on the way is found again by its mark, not made twice, and still moved on hold", async () => {
  const { a, place, jws } = await quoted();
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  a.woo.fail(0, (c) => c.method === "PUT");
  assert.equal((await place()).status, 503, "made, but not moved on hold");
  assert.equal([...a.woo.state.orders.values()][0].status, "pending");
  a.time.advance(2 * 60_000 + 1);
  const r = await place();
  assert.equal(r.json.state, "requested");
  assert.equal(a.woo.state.orders.size, 1, "no second order");
  const o = [...a.woo.state.orders.values()][0];
  assert.deepEqual([o.status, o.meta_data[0]], ["on-hold", { key: "bizplug_offer", value: key }]);
  const search = a.woo.calls.filter((c) => c.method === "GET" && c.path === "/orders").at(-1)!;
  assert.deepEqual([search.query.search, search.query.dates_are_gmt], [CUSTOMER.email, "true"]);
});

test("order: a total that is not the signed one, an item sold out, or an order WooCommerce refuses: nothing stays made", async () => {
  const { a, place } = await quoted();
  a.woo.state.variations[0].price = "36.00";
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices or taxes changed/);
  assert.equal(a.woo.state.orders.size, 0, "made pending, then deleted");
  a.woo.state.variations[0].price = "35.00";
  a.woo.state.products[1].stock_quantity = 0;
  assert.match((await place()).json.error.message, /no longer available \(sold_out\)/);
  a.woo.state.products[1].stock_quantity = 4;
  a.woo.fail(400, (c) => c.method === "POST" && c.path === "/orders", 1, { code: "woocommerce_rest_invalid_product_id", message: "Product ID provided is invalid.", data: { status: 400 } });
  const refused = await place();
  assert.deepEqual([refused.status, refused.json.error.message], [400, "WooCommerce refused the order (Product ID provided is invalid.)."]);
  assert.equal(a.woo.state.orders.size, 0);
  assert.equal((await place()).json.state, "requested", "nothing was made: the same quote can still be placed");
});

test("order: only a quote this adapter signed, for this connection and basket, unexpired, by a method it takes", async () => {
  const { a, place, jws, token } = await quoted();
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: signJws(payloadOf(jws), strangerKey, "x") }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "102", quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "partner_link" }), /^400 This adapter does not take orders by partner_link/);
  assert.match(await msg({ customer: { name: "Ana", email: "nope" } }), /^400 customer.email/);
  assert.match(await msg({}, await a.connect()), /^400 offer is not a quote for this connection/);
  a.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(a.woo.state.orders.size, 0);
});

test("cancel: an order on hold is cancelled in WooCommerce (its stock given back); one the shop took is not; an unknown id is 404", async () => {
  const { a, token, place } = await quoted();
  const { id } = (await place()).json;
  const del = () => a.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal([...a.woo.state.orders.values()][0].status, "cancelled");
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");

  const second = await quoted(a);
  const placed = (await second.place()).json;
  [...a.woo.state.orders.values()].at(-1).status = "processing";
  const refused = await a.bizplug.call("DELETE", `/v1/order/${placed.id}`, { token: second.token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  a.woo.state.orders.clear();
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token: second.token })).json.state, "cancelled", "deleted in WooCommerce");
  assert.equal((await a.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token })).status, 404, "another connection's order");
});
