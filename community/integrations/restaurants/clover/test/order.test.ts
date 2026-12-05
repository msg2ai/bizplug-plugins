/** Placing a signed quote in Clover as an open order: once, at the signed total; its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { CUSTOMER, makeApp, strangerKey } from "./helpers.ts";

const BASKET = { items: [{ item: "ITBAGEL000001", options: ["MODBACON00001"], quantity: 2 }, { item: "ITWATER000003", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

async function quoted(app = makeApp()) {
  const token = await app.connect();
  const q = await app.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    app.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...BASKET.items[0], note: "toasted, <b>please</b>" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "By bike", ...over } });
  return { app, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one open Clover order of the take-out type, at the signed total, made once", async () => {
  const { app, token, place, offer } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(app.clover.state.orders.size, 1);
  const o = [...app.clover.state.orders.values()][0];
  assert.equal(o.total, offer.price.total);
  assert.equal(o.total, 1615, "(650 x 2 + 200) + 8.875% of 1300, rounded by Clover");
  assert.equal(o.state, "open", "made visible on the devices");
  assert.deepEqual(o.orderType, { id: "OTTAKEOUT0002" });
  assert.match(o.title, /^BizPlug Ana Silva #[A-Za-z0-9_-]{12}$/);
  assert.equal(o.note, "Pickup 2027-03-01 08:20 - Ana Silva - Tel. +1 212 555 0100 - ana@example.com - By bike");
  const lines = o.lineItems.elements;
  assert.deepEqual(lines.map((l: { item: { id: string }; note?: string; modifications: unknown[] }) => [l.item.id, l.note ?? "", l.modifications.length]), [["ITBAGEL000001", "toasted, please", 1], ["ITBAGEL000001", "toasted, please", 1], ["ITWATER000003", "", 0]]);

  // Placed again (BizPlug retries, the customer presses twice): the same answer, still one order.
  assert.deepEqual((await place()).json, r.json);
  assert.equal(app.clover.state.orders.size, 1);

  const state = async () => (await app.bizplug.call("GET", `/v1/order/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", updated_at: "2027-03-01T13:00:00Z" });
  o.paymentState = "PAID";
  assert.equal((await state()).state, "completed");
  o.paymentState = "REFUNDED";
  assert.equal((await state()).state, "cancelled");
});

test("order: an answer lost on the way is found again by its title, not sent twice", async () => {
  const { app, place } = await quoted();
  // Clover does not answer: whether it made the order is unknown, so the quote is held back for two minutes.
  app.clover.fail(0, (c) => c.method === "POST" && c.path === "/atomic_order/orders");
  const first = await place();
  assert.equal(first.status, 503);
  assert.equal(app.clover.state.orders.size, 0);
  assert.equal((await place()).status, 503, "held back");
  app.time.advance(2 * 60_000 + 1);
  const r = await place();
  assert.equal(r.json.state, "requested");
  const o = [...app.clover.state.orders.values()][0];
  // Clover made an order, but its answer was lost: the next attempt finds it by its title.
  const third = await quoted(app);
  const key = app.kit.offers.key(payloadOf(third.jws).offer_id as string);
  app.clover.state.orders.set("ORDLOST000001", { ...o, id: "ORDLOST000001", title: `BizPlug Ana Silva #${key.slice(0, 12)}`, state: null });
  const found = await third.place();
  assert.equal(found.json.state, "requested");
  assert.equal(app.clover.state.orders.size, 2, "the lost one was found, not made again");
  assert.equal(app.clover.state.orders.get("ORDLOST000001").state, "open");
});

test("order: a price changed or an item gone since the quote, or an order Clover refuses, makes nothing", async () => {
  const { app, place } = await quoted();
  app.clover.state.items[2].price = 250;
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices changed/);
  app.clover.state.items[2].price = 200;
  app.clover.state.items[0].available = false;
  assert.match((await place()).json.error.message, /no longer available \(sold_out\)/);
  app.clover.state.items[0].available = true;
  app.clover.fail(400, (c) => c.method === "POST" && c.path === "/atomic_order/orders");
  assert.equal((await place()).status, 400);
  assert.equal(app.clover.state.orders.size, 0);
  // Clover made the order at another total than the one signed (a rule of its own): it is deleted again.
  app.clover.state.createExtra = 50;
  const other = await place();
  assert.deepEqual([other.status, other.json.error.code], [409, "unavailable"]);
  assert.equal(app.clover.state.orders.size, 0, "withdrawn");
  assert.ok(app.clover.calls.some((c) => c.method === "DELETE"));
  app.clover.state.createExtra = 0;
  assert.equal((await place()).json.state, "requested", "nothing was left each time, so the same quote still places");
});

test("order: only a quote this adapter signed, for this connection and basket, unexpired, by a method it takes", async () => {
  const { app, place, jws, token } = await quoted();
  const forged = signJws(payloadOf(jws), strangerKey, "x");
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: forged }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "ITWATER000003", quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "bizplug_checkout" }), /^400 This adapter does not take orders by bizplug_checkout/);
  assert.match(await msg({ customer: { name: "Ana" } }), /^400 customer.email/);
  assert.match(await msg({}, await app.connect()), /^400 offer is not a quote for this connection/);
  app.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(app.clover.state.orders.size, 0);
});

test("cancel: an unpaid order is deleted in Clover; a paid one is not; an unknown id is 404", async () => {
  const { app, token, place } = await quoted();
  const { id } = (await place()).json;
  const del = () => app.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(app.clover.state.orders.size, 0);
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");
  assert.equal((await app.bizplug.call("GET", `/v1/order/${id}`, { token })).json.state, "cancelled");

  const second = await quoted(app);
  const placed = (await second.place()).json;
  [...app.clover.state.orders.values()].at(-1).paymentState = "PARTIALLY_PAID";
  const refused = await app.bizplug.call("DELETE", `/v1/order/${placed.id}`, { token: second.token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  assert.equal((await app.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await app.bizplug.call("GET", `/v1/order/${placed.id}`, { token })).status, 404, "another connection's order");
});
