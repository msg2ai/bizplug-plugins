/**
 * Ordering through BizPlug's checkout: held here, then recorded in Loyverse as a paid sales receipt once BizPlug
 * charged the signed total, once; its state; releasing a hold; and what is refused.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { CUSTOMER, makeApp, STORE } from "./helpers.ts";

const BASKET = { items: [{ item: "item-flat", options: ["opt-oat"], quantity: 2 }, { item: "item-bolo", variant: "var-bolo-slice", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const TOTAL = 970;

async function quoted(app = makeApp()) {
  const token = await app.connect();
  const q = await app.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    app.bizplug.call("POST", "/v1/order", { token: t, body: { method: "bizplug_checkout", offer: jws, items: [{ ...BASKET.items[0], note: "extra <b>hot</b>" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "By bike", ...over } });
  const pay = (id: string, over: Record<string, unknown> = {}, t = token) => app.bizplug.call("POST", `/v1/order/${id}/confirm`, { token: t, body: { payment: { provider: "stripe", reference: "pi_123", amount: TOTAL, currency: "EUR", ...over } } });
  const state = async (id: string, t = token) => (await app.bizplug.call("GET", `/v1/order/${id}`, { token: t })).json;
  return { app, token, jws, place, pay, state };
}

test("order: held here, nothing in Loyverse; paid: one sales receipt with the signed prices, the payment type and the customer's details", async () => {
  const { app, place, pay, state } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "held");
  assert.equal(r.json.hold_until, "2027-03-01T13:45:00Z");
  assert.equal(app.system.to("/receipts", "POST").length, 0, "nothing is written before the payment");
  assert.deepEqual((await place()).json, r.json, "the same offer twice is the same hold");
  assert.equal((await state(r.json.id)).state, "held");

  const paid = await pay(r.json.id);
  assert.deepEqual(paid.json, { state: "confirmed", order_reference: "1-1001" });
  const sent = app.system.to("/receipts", "POST")[0].body;
  assert.equal(sent.store_id, STORE);
  assert.match(sent.order, /^BizPlug-[A-Za-z0-9_-]+$/);
  assert.equal(sent.source, "BizPlug");
  assert.match(sent.note, /^BizPlug pickup 2027-03-01 13:20, paid online \(stripe pi_123\)\.\nAna Silva, \+351 912 345 678, ana@example\.com\nBy bike$/);
  assert.deepEqual(sent.line_items, [
    { variant_id: "var-flat", quantity: 2, price: 3.2, line_note: "extra hot", line_taxes: [{ id: "tax-iva13" }], line_modifiers: [{ modifier_option_id: "opt-oat", price: 0.4 }] },
    { variant_id: "var-bolo-slice", quantity: 1, price: 2.5, line_taxes: [{ id: "tax-iva13" }], line_modifiers: [] },
  ]);
  assert.deepEqual(sent.payments, [{ payment_type_id: "pt-bizplug", money_amount: 9.7, paid_at: "2027-03-01T13:00:00Z" }]);
  assert.equal([...app.system.receipts.values()][0].total_money, 9.7, "Loyverse's total is the signed one");

  // BizPlug repeats the confirmation until it hears back: still one receipt.
  assert.deepEqual((await pay(r.json.id)).json, paid.json);
  assert.equal(app.system.receipts.size, 1);
  assert.equal((await state(r.json.id)).state, "confirmed");
  // Paid: refunded in Loyverse, not from the chat.
  const del = await app.bizplug.call("DELETE", `/v1/order/${r.json.id}`, { token: (await quoted(app)).token });
  assert.equal(del.status, 404, "another connection's order");
  // A receipt the restaurant cancelled in Loyverse.
  [...app.system.receipts.values()][0].cancelled_at = "2027-03-01T14:00:00.000Z";
  assert.equal((await state(r.json.id)).state, "cancelled");
});

test("order: a paid order cannot be released; a hold is released, then cannot be paid; a hold that ran out is released", async () => {
  const { app, token, place, pay, state } = await quoted();
  const { id } = (await place()).json;
  await pay(id);
  const refused = await app.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);

  const second = await quoted(app);
  const held = (await second.place()).json;
  const release = () => app.bizplug.call("DELETE", `/v1/order/${held.id}`, { token: second.token });
  assert.deepEqual((await release()).json, { state: "released" });
  assert.deepEqual((await release()).json, { state: "released" }, "twice is the same");
  assert.equal((await second.state(held.id)).state, "released");
  const late = await second.pay(held.id);
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);

  const third = await quoted(app);
  const ran = (await third.place()).json;
  app.time.advance(45 * 60_000);
  assert.equal((await third.state(ran.id)).state, "released");
  assert.equal((await third.pay(ran.id)).status, 409);
  assert.equal(app.system.receipts.size, 1);
});

test("confirm: a receipt an earlier attempt made is found by its order name; a payment of another amount is refused", async () => {
  const { app, place, pay, jws } = await quoted();
  const { id } = (await place()).json;
  assert.equal((await pay(id, { amount: TOTAL - 1 })).status, 400);
  assert.equal((await pay(id, { currency: "USD" })).status, 400);
  assert.equal((await pay(id, { reference: "" })).status, 400);
  // The receipt reached Loyverse, but the adapter never heard back.
  const key = app.kit.offers.key(payloadOf(jws).offer_id as string);
  app.system.receipts.set("1-0999", { receipt_number: "1-0999", receipt_type: "SALE", order: `BizPlug-${key}`, store_id: STORE, cancelled_at: null, total_money: 9.7 });
  assert.deepEqual((await pay(id)).json, { state: "confirmed", order_reference: "1-0999" });
  assert.equal(app.system.to("/receipts", "POST").length, 0, "no second receipt");
});

test("confirm: when Loyverse does not answer, the payment is not recorded yet, and the retry records it once", async () => {
  let down = true;
  const app = makeApp();
  const real = app.system.fetch;
  const { place, pay } = await quoted(makeApp({ system: { ...app.system, fetch: async (u, init) => (down && init.method === "POST" && u.endsWith("/receipts") ? Promise.reject(new TypeError("down")) : real(u, init)) }, time: app.time }));
  const { id } = (await place()).json;
  assert.equal((await pay(id)).status, 503);
  down = false;
  assert.equal((await pay(id)).status, 503, "held back: the first attempt may have made a receipt");
  app.time.advance(2 * 60_000 + 1);
  assert.equal((await pay(id)).json.state, "confirmed");
  assert.equal(app.system.receipts.size, 1);
});

test("order: only BizPlug's checkout; only this adapter's quote for this basket, at the price still asked", async () => {
  const { app, place, token } = await quoted();
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ method: "host_confirms" }), /^400 This adapter does not take orders by host_confirms/);
  assert.match(await msg({ items: [{ item: "item-nata", quantity: 1 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ customer: { name: "Ana" } }), /^400 customer.email/);
  assert.match(await msg({}, await app.connect()), /^400 offer is not a quote for this connection/);
  app.system.state.items[0].variants[0].stores[0].price = 3.4;
  assert.match(await msg({}), /^409 The restaurant's prices changed/);
  app.system.state.items[0].variants[0].stores[0].price = 3.2;
  app.system.state.items[2].variants[0].stores[0].available_for_sale = false;
  assert.match(await msg({}), /^409 Something in the basket is no longer available \(sold_out\)/);
  app.system.state.items[2].variants[0].stores[0].available_for_sale = true;
  assert.match(await msg({}), /^200 held/, "nothing was held before, so the quote can still be ordered");
  assert.equal((await app.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
});
