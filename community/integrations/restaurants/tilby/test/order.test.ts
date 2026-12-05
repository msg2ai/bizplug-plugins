/** Placing a signed quote in Tilby as an open take-away sale: once, at the signed price, and its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { CUSTOMER, instance, strangerKey } from "./helpers.ts";

const BASKET = {
  items: [{ item: "101", options: ["60.601", "50.502"], quantity: 2 }, { item: "201", quantity: 1 }],
  fulfilment: { type: "pickup", when: "asap" },
};

async function quoted(which = instance("orders")) {
  const token = await which.connect();
  const q = await which.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    which.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...BASKET.items[0], note: "ben cotta, <i>grazie</i>" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "Arrivo in bici", ...over } });
  return { a: which, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one open take-away sale in Tilby, as documented, at the signed price", async () => {
  const { a, token, place, offer } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(a.tilby.state.sales.size, 1);
  const sale = [...a.tilby.state.sales.values()][0];
  assert.deepEqual(
    { status: sale.status, order_type: sale.order_type, currency: sale.currency, deliver_at: sale.deliver_at, seller: [sale.seller_id, sale.seller_name], amount: sale.amount, final_amount: sale.final_amount, final_net_amount: sale.final_net_amount, channel: sale.channel },
    { status: "open", order_type: "take_away", currency: "EUR", deliver_at: offer.fulfilment.ready_at, seller: [38, "Mario Rossi"], amount: 23.5, final_amount: 23.5, final_net_amount: 21.23, channel: "bizplug" },
  );
  assert.match(sale.external_id, /^bizplug-[A-Za-z0-9_-]{22}$/);
  assert.match(sale.notes, /Arrivo in bici - Tel\. \+39 333 1234567 - ana@example\.com/);
  assert.deepEqual({ ...sale.sale_customer, uuid: "u" }, { uuid: "u", first_name: "Ana", last_name: "Silva", email: "ana@example.com", mobile: "+39 333 1234567" });
  const [pizza, water] = sale.sale_items;
  assert.deepEqual(
    { item_id: pizza.item_id, name: pizza.name, sku: pizza.sku, category: [pizza.category_id, pizza.category_name], department: [pizza.department_id, pizza.department_name, pizza.department.vat_id], vat_perc: pizza.vat_perc, price: pizza.price, quantity: pizza.quantity, final_price: pizza.final_price, final_net_price: pizza.final_net_price, type: pizza.type, notes: pizza.notes },
    { item_id: 101, name: "Margherita", sku: "PZ-MARG", category: [1, "Pizze"], department: [10, "Cucina", 2], vat_perc: 10, price: 8, quantity: 2, final_price: 11, final_net_price: 10, type: "sale", notes: "ben cotta, grazie" },
  );
  assert.deepEqual(pizza.variations.map((v: { variation_id: number; variation_value_id: number; price_difference: number }) => [v.variation_id, v.variation_value_id, v.price_difference]), [[50, 502, 1], [60, 601, 2]]);
  assert.deepEqual([water.department_id, water.vat_perc, water.final_price, water.final_net_price], [11, 22, 1.5, 1.23]);

  // Placed again (BizPlug retries, or the guest presses twice): the same answer, still one sale.
  assert.deepEqual((await place()).json, r.json);
  assert.equal(a.tilby.state.sales.size, 1);

  // Its state follows the sale in Tilby.
  const state = async () => (await a.bizplug.call("GET", `/v1/order/${r.json.id}`, { token })).json.state;
  assert.equal(await state(), "requested");
  sale.status = "closed";
  assert.equal(await state(), "completed");
});

test("order: an answer lost on the way is found again by its mark, not sent twice", async () => {
  const { a, place, jws } = await quoted();
  // The sale reached Tilby, but the adapter never heard back (a timeout): Tilby holds it with the offer's mark.
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  a.tilby.state.sales.set(4999, { id: 4999, status: "open", external_id: `bizplug-${key}`, deleted_at: null });
  const r = await place();
  assert.equal(r.json.state, "requested");
  assert.equal(a.tilby.state.sales.size, 1, "no second sale");
  const other = a.kit.tokens.open(await a.connect())!;
  assert.equal(a.kit.refs.open(other, "order", r.json.id), null, "an order id opens only for its own connection");
});

test("order: when Tilby does not say whether it made the sale, the quote is held back, then tried again", async () => {
  const { a, place } = await quoted();
  a.tilby.fail(0, (c) => c.method === "POST" && c.path === "/sales");
  assert.equal((await place()).status, 503);
  const again = await place();
  assert.deepEqual([again.status, again.json.error.code], [503, "upstream_unavailable"], "held back: the first attempt may have made a sale");
  a.time.advance(2 * 60_000 + 1);
  const later = await place();
  assert.equal(later.json.state, "requested");
  assert.equal(a.tilby.state.sales.size, 1);
});

test("order: a price changed or an item gone since the quote, or a sale Tilby refuses, sends nothing and frees the quote", async () => {
  const { a, place } = await quoted();
  a.tilby.state.items[0].price1 = 8.5;
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices changed/);
  a.tilby.state.items[0].price1 = 8;
  a.tilby.state.items[3].on_sale = false;
  assert.match((await place()).json.error.message, /no longer available/);
  a.tilby.state.items[3].on_sale = true;
  a.tilby.fail(422, (c) => c.method === "POST" && c.path === "/sales");
  assert.deepEqual([(await place()).status], [400]);
  assert.equal(a.tilby.state.sales.size, 0);
  // Nothing was made each time, so the same quote can still be placed.
  a.time.advance(30_000);
  assert.equal((await place()).json.state, "requested");
});

test("order: only a quote this adapter signed, for this connection and basket, unexpired, by a method it takes", async () => {
  const { a, place, jws, token } = await quoted();
  const forged = signJws(payloadOf(jws), strangerKey, "x");
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: forged }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "201", quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ fulfilment: { type: "pickup", when: "2027-03-01T18:30:00Z" } }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "bizplug_checkout" }), /^400 This adapter does not take orders by bizplug_checkout/);
  assert.match(await msg({ customer: { name: "Ana" } }), /^400 customer.email/);
  const other = await a.connect();
  assert.match(await msg({}, other), /^400 offer is not a quote for this connection/);
  assert.equal((await a.bizplug.call("POST", "/v1/order", { token, body: {}, signature: false })).status, 401);
  a.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(a.tilby.state.sales.size, 0);
});

test("cancel: an open sale is withdrawn from Tilby; one the restaurant closed is not; an unknown id is 404", async () => {
  const { a, token, place } = await quoted();
  const { id } = (await place()).json;
  const del = () => a.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.ok([...a.tilby.state.sales.values()][0].deleted_at);
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");
  assert.equal((await a.bizplug.call("GET", `/v1/order/${id}`, { token })).json.state, "cancelled");

  const second = await quoted(a);
  const placed = (await second.place()).json;
  [...a.tilby.state.sales.values()].at(-1).status = "closed";
  const refused = await a.bizplug.call("DELETE", `/v1/order/${placed.id}`, { token: second.token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  assert.equal((await a.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token })).status, 404, "another connection's order");
});
