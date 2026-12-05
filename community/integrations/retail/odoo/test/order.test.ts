/** Placing a signed quote in Odoo as a quotation: once, at the signed total, and its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { CUSTOMER, instance, RPC_FIELDS, strangerKey } from "./helpers.ts";

const BASKET = { items: [{ item: "20", variant: "201", quantity: 2 }, { item: "21", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

async function quoted(which = instance(), fields?: Record<string, string>) {
  const token = fields ? await which.connect({}, fields) : await which.connect();
  const q = await which.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    which.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...BASKET.items[0], note: "gift, <b>no</b> price tag" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "I will come at lunch", ...over } });
  return { a: which, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one quotation in Odoo, at the signed prices and total, for the customer as a contact", async () => {
  const { a, token, place, jws } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(a.odoo.state.orders.length, 1);
  const o = a.odoo.state.orders[0];
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  assert.deepEqual([o.state, o.client_order_ref, o.origin, o.company_id, o.commitment_date, o.amount_total], ["draft", `bizplug-${key}`, "BizPlug", 1, "2027-03-01 09:30:00", 282.5]);
  assert.deepEqual(a.odoo.state.partners, [{ id: 100, name: "Ana Silva", email: "ana@example.com", phone: "+39 333 1234567" }]);
  assert.equal(o.partner_id, 100);
  assert.deepEqual(o.order_line, [
    [0, 0, { product_id: 201, product_uom_qty: 2, price_unit: 129, name: "Linen blazer (Black, M)\nNote: gift, no price tag" }],
    [0, 0, { product_id: 210, product_uom_qty: 1, price_unit: 24.5 }],
    [0, 0, { display_type: "line_note", name: "Pickup 2027-03-01 10:30 (Europe/Rome), placed through BizPlug: the customer pays at pickup.\nI will come at lunch\nPhone: +39 333 1234567" }],
  ]);

  // Placed again: the same answer, still one quotation; a second order by the same customer finds the contact.
  assert.deepEqual((await place()).json, r.json);
  assert.equal(a.odoo.state.orders.length, 1);

  const state = async () => (await a.bizplug.call("GET", `/v1/order/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", updated_at: "2027-03-01T09:00:00Z" });
  o.state = "sale";
  assert.equal((await state()).state, "accepted", "confirmed; no Inventory app, so no delivery status");
  a.odoo.state.inventory = true;
  o.delivery_status = "partial";
  assert.equal((await state()).state, "accepted");
  o.delivery_status = "full";
  assert.equal((await state()).state, "completed");
  o.state = "cancel";
  assert.equal((await state()).state, "cancelled");
});

test("order: an answer lost on the way is found again by its reference, not made twice", async () => {
  const { a, place, jws } = await quoted();
  const key = a.kit.offers.key(payloadOf(jws).offer_id as string);
  a.odoo.state.orders.push({ id: 77, name: "S00077", state: "draft", client_order_ref: `bizplug-${key}`, amount_total: 282.5, currency_id: [1, "EUR"], write_date: "2027-03-01 09:00:00", order_line: [] });
  const r = await place();
  assert.equal(r.json.state, "requested");
  assert.equal(a.odoo.state.orders.length, 1, "no second quotation");
  assert.deepEqual(a.kit.refs.open(a.kit.tokens.open(await a.connect())!, "order", r.json.id), null, "an order id opens only for its own connection");
});

test("order: when Odoo does not say whether it made the quotation, the quote is held back, then tried again", async () => {
  const { a, place } = await quoted();
  a.odoo.fail(0, (c) => c.model === "sale.order" && c.method === "create");
  assert.equal((await place()).status, 503);
  const again = await place();
  assert.deepEqual([again.status, again.json.error.code], [503, "upstream_unavailable"], "held back");
  a.time.advance(2 * 60_000 + 1);
  assert.equal((await place()).json.state, "requested");
  assert.equal(a.odoo.state.orders.length, 1);
});

test("order: a price changed, Odoo totals otherwise, or refuses: nothing stays made, and the quote is freed", async () => {
  const { a, place } = await quoted();
  a.odoo.state.products[0].lst_price = 135;
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.equal(a.odoo.state.orders.length, 0, "found before anything was made");
  a.odoo.state.products[0].lst_price = 129;
  // Odoo's own total differs (a fiscal position, a tax changed): the quotation is deleted again.
  a.odoo.state.extraTax = 1;
  const other = await place();
  assert.deepEqual([other.status, other.json.error.code], [409, "unavailable"]);
  assert.equal(a.odoo.state.orders.length, 0, "taken back");
  a.odoo.state.extraTax = 0;
  a.odoo.fail(422, (c) => c.model === "sale.order" && c.method === "create", 1, { name: "odoo.exceptions.UserError", message: "The product is archived" });
  const refused = await place();
  assert.deepEqual([refused.status, refused.json.error.message], [400, "Odoo refused the order (The product is archived)."]);
  assert.equal((await place()).json.state, "requested");
  assert.equal(a.odoo.state.orders.length, 1);
});

test("order: only a quote this adapter signed, for this connection and basket, unexpired, by a method it takes", async () => {
  const { a, place, jws, token } = await quoted();
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: signJws(payloadOf(jws), strangerKey, "x") }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "21", quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "bizplug_checkout" }), /^400 This adapter does not take orders by bizplug_checkout/);
  assert.match(await msg({ customer: { name: "Ana" } }), /^400 customer.email/);
  assert.match(await msg({}, await a.connect()), /^400 offer is not a quote for this connection/);
  a.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(a.odoo.state.orders.length, 0);
});

test("cancel: a quotation is cancelled in Odoo; a confirmed order is not; an unknown id is 404", async () => {
  const { a, token, place } = await quoted();
  const { id } = (await place()).json;
  const del = () => a.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(a.odoo.state.orders[0].state, "cancel");
  assert.deepEqual(a.odoo.calls.find((c) => c.method === "action_cancel")!.params, { ids: [1], context: { disable_cancel_warning: true } });
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");

  const second = await quoted(a);
  const placed = (await second.place()).json;
  a.odoo.state.orders.at(-1)!.state = "sale";
  const refused = await a.bizplug.call("DELETE", `/v1/order/${placed.id}`, { token: second.token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  assert.equal((await a.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token })).status, 404, "another connection's order");
  a.odoo.state.orders.length = 0;
  assert.equal((await a.bizplug.call("GET", `/v1/order/${placed.id}`, { token: second.token })).json.state, "cancelled", "deleted in Odoo");
});

test("the same order through Odoo 17's JSON-RPC: execute_kw with the record ids as the first argument", async () => {
  const { a, place, token } = await quoted(undefined, RPC_FIELDS);
  const r = await place();
  assert.equal(r.json.state, "requested", r.text);
  assert.equal(a.odoo.state.orders.length, 1);
  assert.deepEqual((await a.bizplug.call("DELETE", `/v1/order/${r.json.id}`, { token })).json, { state: "cancelled" });
  assert.ok(a.odoo.calls.every((c) => c.host === "https://erp17.linen.example"));
});
