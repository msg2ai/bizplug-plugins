/** Placing a signed quote in Foodics as a pending pick-up order: once, at the signed total, and its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { orderUuid, splitPhone } from "../src/orders.ts";
import { BRANCH, CUSTOMER, instance, strangerKey } from "./helpers.ts";

const BASKET = { items: [{ item: "p-shawarma", options: ["o-cheese"], quantity: 2 }, { item: "p-coffee", options: ["o-small"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

async function quoted(which = instance(), basket: typeof BASKET = BASKET) {
  const token = await which.connect();
  const q = await which.bizplug.call("POST", "/v1/quote", { token, body: basket });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    which.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...basket.items[0], note: "no <b>onions</b>" }, ...basket.items.slice(1)], fulfilment: basket.fulfilment, customer: CUSTOMER, note: "I will come by car", ...over } });
  return { a: which, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one pending pick-up order in the branch, with an order id made from the offer, at the signed total", async () => {
  const { a, token, place, jws } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(a.foodics.state.orders.size, 1);
  const [order] = [...a.foodics.state.orders.values()];
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  const input = order.input;
  assert.equal(input.id, orderUuid(a.kit.tokens.open(token)!.id, key));
  assert.match(input.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([input.type, input.branch_id, input.due_at], [2, BRANCH, undefined]);
  assert.deepEqual(input.products, [
    { product_id: "p-shawarma", quantity: 2, unit_price: 19, options: [{ modifier_option_id: "o-cheese", quantity: 2, unit_price: 3 }], kitchen_notes: "no onions" },
    { product_id: "p-coffee", quantity: 1, unit_price: 12.5, options: [{ modifier_option_id: "o-small", quantity: 1, unit_price: 0 }] },
  ]);
  assert.deepEqual([input.customer_name, input.customer_dial_code, input.customer_phone], ["Sara Al-Qahtani", 966, "565445254"]);
  assert.equal(input.customer_notes, "BizPlug pickup 2027-03-01 18:20: Sara Al-Qahtani - Tel. +966 56 544 5254 - sara@example.com - I will come by car");
  assert.deepEqual(input.meta, { external_number: `BP-${key.slice(0, 8)}`, bizplug_offer: key });
  assert.equal(order.total_price, 56.5, "Foodics' own total is the signed one");

  // Placed again (BizPlug retries, or the customer presses twice): the same answer, still one order.
  assert.deepEqual((await place()).json, r.json);
  assert.equal(a.foodics.state.orders.size, 1);

  const state = async () => (await a.bizplug.call("GET", `/v1/order/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", updated_at: "2027-03-01T15:00:00Z" });
  for (const [status, want] of [[2, "accepted"], [4, "completed"], [3, "declined"], [7, "cancelled"], [6, "accepted"]] as const) {
    order.status = status;
    assert.equal((await state()).state, want, String(status));
  }
});

test("order: a time asked for is sent as due_at, in UTC as Foodics takes it", async () => {
  const { a, place } = await quoted(instance(), { ...BASKET, fulfilment: { type: "pickup", when: "2027-03-02T10:00:00Z" } });
  assert.equal((await place()).json.state, "requested");
  assert.equal([...a.foodics.state.orders.values()][0].input.due_at, "2027-03-02 10:00:00");
});

test("order: an answer lost on the way is found again by its order id (Foodics: Duplicate ID), not made twice", async () => {
  const { a, place } = await quoted();
  a.foodics.fail(0, (c) => c.method === "POST" && c.path === "/orders");
  assert.equal((await place()).status, 503);
  assert.equal(a.foodics.state.orders.size, 0, "the stand-in made nothing this time");
  a.time.advance(2 * 60_000 + 1);
  const first = await place();
  assert.equal(first.json.state, "requested");
  // The order reached Foodics but its answer was lost (and with it this adapter's record): the retry is refused by
  // Foodics as a duplicate id, and answers the order made.
  const { a: b, place: placeB } = await quoted();
  const made = await placeB();
  assert.equal(made.json.state, "requested");
  await b.store.delete([...(b.store as unknown as { map: Map<string, unknown> }).map.keys()].find((k) => k.includes("made:"))!);
  const again = await placeB();
  assert.deepEqual(again.json, made.json, "found by its id");
  assert.equal(b.foodics.state.orders.size, 1);
  assert.ok(b.foodics.calls.some((c) => c.method === "GET" && c.path.startsWith("/orders/")));
});

test("order: a price changed, an item sold out, an order Foodics refuses or makes at another total: nothing stays pending", async () => {
  const { a, place } = await quoted();
  a.foodics.state.products[0].branches[0].pivot.price = 20;
  a.time.advance(61_000);
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices changed/);
  a.foodics.state.products[0].branches[0].pivot.price = 19;
  a.foodics.state.products[1].modifiers[0].options[0].is_in_stock = false;
  a.time.advance(61_000);
  assert.match((await place()).json.error.message, /no longer available \(unknown_option\)/);
  a.foodics.state.products[1].modifiers[0].options[0].is_in_stock = true;
  a.time.advance(61_000);
  a.foodics.fail(422, (c) => c.method === "POST" && c.path === "/orders", 1, { message: "The given data was invalid.", errors: { branch_id: ["The branch is closed."] } });
  const refused = await place();
  assert.deepEqual([refused.status, refused.json.error.message], [400, "Foodics refused the order (The branch is closed.)."]);
  assert.equal(a.foodics.state.orders.size, 0);
  // Foodics' tax changed since the quote: its order is at another total, so it is declined at once.
  a.foodics.state.settings.tax_inclusive_pricing = false;
  const other = await place();
  assert.deepEqual([other.status, other.json.error.code], [409, "unavailable"]);
  assert.equal([...a.foodics.state.orders.values()][0].status, 3, "declined in Foodics");
});

test("order: only a quote this adapter signed, for this connection and basket, unexpired, by a method it takes", async () => {
  const { a, place, jws, token } = await quoted();
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: signJws(payloadOf(jws), strangerKey, "x") }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "p-coffee", options: ["o-small"], quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "bizplug_checkout" }), /^400 This adapter does not take orders by bizplug_checkout/);
  assert.match(await msg({ customer: { name: "Sara" } }), /^400 customer.email/);
  assert.match(await msg({}, await a.connect()), /^400 offer is not a quote for this connection/);
  a.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(a.foodics.state.orders.size, 0);
});

test("cancel: a pending order is declined in Foodics and reads cancelled; one the branch accepted is not; an unknown id is 404", async () => {
  const { a, token, place } = await quoted();
  const { id } = (await place()).json;
  const del = () => a.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal([...a.foodics.state.orders.values()][0].status, 3);
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");
  assert.equal((await a.bizplug.call("GET", `/v1/order/${id}`, { token })).json.state, "cancelled", "withdrawn through BizPlug, not declined by the branch");

  const second = await quoted(a);
  const placed = (await second.place()).json;
  [...a.foodics.state.orders.values()].at(-1).status = 2;
  const refused = await a.bizplug.call("DELETE", `/v1/order/${placed.id}`, { token: second.token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  assert.equal((await a.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token })).status, 404, "another connection's order");
});

test("phone: split into Foodics' dial code and number, or left in the notes", () => {
  assert.deepEqual(splitPhone("+974 5555 1234"), { dial: 974, number: "55551234" });
  assert.deepEqual(splitPhone("00971-50-123-4567"), { dial: 971, number: "501234567" });
  assert.deepEqual(splitPhone("+20 10 1234 5678"), { dial: 20, number: "1012345678" });
  assert.equal(splitPhone("0565445254"), null);
  assert.equal(splitPhone(undefined), null);
});
