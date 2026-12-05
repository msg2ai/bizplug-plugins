/** Placing a signed quote in Shopify as a draft order: once, at the signed total, and its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { CUSTOMER, instance, strangerKey } from "./helpers.ts";

const BASKET = { items: [{ item: "8001", variant: "44001", quantity: 2 }, { item: "8002", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

async function quoted(which = instance()) {
  const token = await which.connect();
  const q = await which.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    which.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...BASKET.items[0], note: "gift, <b>no</b> price tag" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "I will come at lunch", ...over } });
  return { a: which, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one draft order in Shopify, tagged, holding the items, at the signed total", async () => {
  const { a, token, place, offer, jws } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(a.shopify.state.drafts.size, 1);
  const draft = [...a.shopify.state.drafts.values()][0];
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  const input = draft.input;
  assert.deepEqual(input.tags, ["bizplug", `bizplug-${key}`]);
  assert.deepEqual(input.lineItems, [{ variantId: "gid://shopify/ProductVariant/44001", quantity: 2, customAttributes: [{ key: "Note", value: "gift, no price tag" }] }, { variantId: "gid://shopify/ProductVariant/44010", quantity: 1 }]);
  assert.deepEqual(input.customAttributes, [{ key: "bizplug_offer", value: key }, { key: "Pickup", value: offer.fulfilment.ready_at }, { key: "Phone", value: CUSTOMER.phone }]);
  assert.equal(input.email, CUSTOMER.email);
  assert.equal(input.note, "Pickup 2027-03-01 10:30 (America/New_York), placed through BizPlug: the customer pays in store.\nI will come at lunch\nPhone: +1 917 555 0142");
  assert.equal(input.reserveInventoryUntil, "2027-03-02T15:00:00Z", "held for 24 hours by default");
  assert.deepEqual([input.shippingAddress.firstName, input.shippingAddress.lastName, input.shippingAddress.address1, input.shippingLine.title], ["Ana", "Silva", "12 Mercer St", "Pickup in store"]);
  assert.deepEqual(draft.totalPriceSet.shopMoney, { amount: "306.51", currencyCode: "USD" }, "Shopify's own total is the signed one");

  // Placed again (BizPlug retries, or the customer presses twice): the same answer, still one draft.
  assert.deepEqual((await place()).json, r.json);
  assert.equal(a.shopify.state.drafts.size, 1);

  // Its state follows the draft and the order it becomes.
  const state = async () => (await a.bizplug.call("GET", `/v1/order/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", updated_at: "2027-03-01T15:00:00Z" });
  draft.status = "COMPLETED";
  draft.order = { id: "gid://shopify/Order/5001", cancelledAt: null, closed: false, displayFulfillmentStatus: "UNFULFILLED", updatedAt: "2027-03-01T16:00:00Z" };
  assert.deepEqual(await state(), { id: r.json.id, state: "accepted", updated_at: "2027-03-01T16:00:00Z" });
  draft.order.displayFulfillmentStatus = "FULFILLED";
  assert.equal((await state()).state, "completed");
  draft.order.cancelledAt = "2027-03-01T17:00:00Z";
  assert.equal((await state()).state, "cancelled");
});

test("order: an answer lost on the way is found again by its tag, not made twice", async () => {
  const { a, place, jws } = await quoted();
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  a.shopify.state.drafts.set(999, { id: "gid://shopify/DraftOrder/999", name: "#D0", status: "OPEN", tags: ["bizplug", `bizplug-${key}`], totalPriceSet: { shopMoney: { amount: "306.51", currencyCode: "USD" } }, order: null, updatedAt: "2027-03-01T15:00:00Z" });
  const r = await place();
  assert.equal(r.json.state, "requested");
  assert.equal(a.shopify.state.drafts.size, 1, "no second draft");
  assert.deepEqual(a.kit.refs.open(a.kit.tokens.open(await a.connect())!, "order", r.json.id), null, "an order id opens only for its own connection");
});

test("order: when Shopify does not say whether it made the draft, the quote is held back, then tried again", async () => {
  const { a, place } = await quoted();
  a.shopify.fail(0, (c) => c.op === "Create");
  assert.equal((await place()).status, 503);
  const again = await place();
  assert.deepEqual([again.status, again.json.error.code], [503, "upstream_unavailable"], "held back: the first attempt may have made a draft");
  a.time.advance(2 * 60_000 + 1);
  assert.equal((await place()).json.state, "requested");
  assert.equal(a.shopify.state.drafts.size, 1);
});

test("order: a price or tax changed, an item sold out, or a draft Shopify refuses: nothing stays made, and the quote is freed", async () => {
  const { a, place } = await quoted();
  // The price changed after the quote: Shopify's draft total is not the signed one, so the draft is taken back.
  a.shopify.state.products[0].variants[0].price = "135.00";
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices or taxes changed/);
  assert.equal(a.shopify.state.drafts.size, 0);
  a.shopify.state.products[0].variants[0].price = "129.00";
  a.shopify.state.products[0].variants[0].inventoryQuantity = 1;
  assert.match((await place()).json.error.message, /no longer available \(insufficient_stock\)/);
  a.shopify.state.products[0].variants[0].inventoryQuantity = 3;
  a.shopify.fail(200, (c) => c.op === "Create", 1, { data: { draftOrderCreate: { draftOrder: null, userErrors: [{ field: ["email"], message: "Email is invalid" }] } } });
  const refused = await place();
  assert.deepEqual([refused.status, refused.json.error.message], [400, "Shopify refused the order (Email is invalid)."]);
  assert.equal(a.shopify.state.drafts.size, 0);
  // Nothing was made each time, so the same quote can still be placed.
  assert.equal((await place()).json.state, "requested");
  assert.equal(a.shopify.state.drafts.size, 1);
});

test("order: only a quote this adapter signed, for this connection and basket, unexpired, by a method it takes", async () => {
  const { a, place, jws, token } = await quoted();
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: signJws(payloadOf(jws), strangerKey, "x") }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "8002", quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "bizplug_checkout" }), /^400 This adapter does not take orders by bizplug_checkout/);
  assert.match(await msg({ customer: { name: "Ana" } }), /^400 customer.email/);
  assert.match(await msg({}, await a.connect()), /^400 offer is not a quote for this connection/);
  assert.equal((await a.bizplug.call("POST", "/v1/order", { token, body: {}, signature: false })).status, 401);
  a.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(a.shopify.state.drafts.size, 0);
});

test("cancel: a draft is withdrawn from Shopify; one the shop completed is not; an unknown id is 404", async () => {
  const { a, token, place } = await quoted();
  const { id } = (await place()).json;
  const del = () => a.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(a.shopify.state.drafts.size, 0);
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");
  assert.equal((await a.bizplug.call("GET", `/v1/order/${id}`, { token })).json.state, "cancelled");

  const second = await quoted(a);
  const placed = (await second.place()).json;
  const draft = [...a.shopify.state.drafts.values()].at(-1);
  draft.status = "COMPLETED";
  draft.order = { id: "gid://shopify/Order/5002", cancelledAt: null, displayFulfillmentStatus: "UNFULFILLED" };
  const refused = await a.bizplug.call("DELETE", `/v1/order/${placed.id}`, { token: second.token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  assert.equal((await a.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token })).status, 404, "another connection's order");
});

test("order: a draft left at another total (its taking back failed) is taken back on the retry, never answered", async () => {
  const { a, place } = await quoted();
  a.shopify.state.products[0].variants[0].price = "135.00";
  a.shopify.fail(0, (c) => c.op === "Remove");
  assert.equal((await place()).status, 503);
  assert.equal(a.shopify.state.drafts.size, 1, "left behind");
  a.time.advance(2 * 60_000 + 1);
  const r = await place();
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  assert.equal(a.shopify.state.drafts.size, 0);
});
