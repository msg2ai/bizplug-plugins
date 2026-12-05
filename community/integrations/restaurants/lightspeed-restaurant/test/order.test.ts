/** A signed quote sent to Lightspeed as a To Go order, once; its state from Lightspeed's notifications; no withdrawing. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, signJws } from "../../../kit/src/index.ts";
import { BL, clock, CUSTOMER, fakeLightspeed, makeApp, strangerKey } from "./helpers.ts";

const BASKET = { items: [{ item: "BRG-1", options: ["p0.MOD-BCN", "i.236025632784494"], quantity: 2 }, { item: "FRY-1", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

async function quoted(app = makeApp()) {
  const token = await app.connect();
  const q = await app.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(q.json.state, "quoteable", q.text);
  const jws: string = q.json.offer.signature.jws;
  const place = (over: Record<string, unknown> = {}, t = token) =>
    app.bizplug.call("POST", "/v1/order", { token: t, body: { method: "host_confirms", offer: jws, items: [{ ...BASKET.items[0], note: "no pickles" }, BASKET.items[1]], fulfilment: BASKET.fulfilment, customer: CUSTOMER, note: "Arriving by bike", ...over } });
  return { app, token, jws, offer: q.json.offer.offer, place };
}

test("order host_confirms: one To Go order in Lightspeed, as documented, unpaid, at the signed price", async () => {
  const { app, token, place, offer, jws } = await quoted();
  const r = await place();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  assert.equal(app.system.state.orders.length, 1);
  const o = app.system.state.orders[0];
  const conn = app.kit.tokens.open(token)!;
  const key = app.kit.offers.key(payloadOf(jws).offer_id as string);
  assert.deepEqual(o, {
    businessLocationId: BL,
    thirdPartyReference: `bizplug-${key}`,
    endpointId: conn.endpointId,
    customerInfo: { firstName: "Ana", lastName: "de Vries", email: "ana@example.com", contactNumberAsE164: "+31612345678" },
    orderNote: "BizPlug - Arriving by bike - 2 x Burger: no pickles",
    accountProfileCode: "takeaway",
    orderCollectionTimeAsIso8601: offer.fulfilment.ready_at,
    maxTimeToAttemptOrderDeliverToPos: 300000,
    items: [{ sku: "BRG-1", quantity: 2, modifiers: [{ modifierId: "236025632784494" }], subItems: [{ sku: "MOD-BCN", quantity: 1 }] }, { sku: "FRY-1", quantity: 1 }],
  });
  assert.equal((o as Record<string, unknown>).payment, undefined, "paid at pickup");
  assert.deepEqual((await place()).json, r.json, "the same offer twice: the same order");
  assert.equal(app.system.state.orders.length, 1);
});

test("order: an answer lost on the way is held back, then sent again, and Lightspeed's 409 on the reference means it has it", async () => {
  const time = clock();
  const system = fakeLightspeed({ now: time.now });
  let lose = true;
  // The order reaches Lightspeed, but its answer never comes back.
  const fetch: typeof system.fetch = async (u, init) => {
    const res = await system.fetch(u, init);
    if (lose && u.endsWith("/o/op/1/order/toGo")) {
      lose = false;
      throw new TypeError("connection reset");
    }
    return res;
  };
  const { app, place } = await quoted(makeApp({ time, system: { ...system, fetch } }));
  assert.equal((await place()).status, 503);
  const again = await place();
  assert.deepEqual([again.status, again.json.error.code], [503, "upstream_unavailable"], "held back: the first attempt may have made an order");
  app.time.advance(2 * 60_000 + 1);
  const later = await place();
  assert.equal(later.json.state, "requested", later.text);
  assert.equal(system.state.orders.length, 1, "one order at Lightspeed");
  assert.equal(system.to("/o/op/1/order/toGo").length, 2);
});

test("order: a price changed or an item sold out since the quote, or an order Lightspeed refuses, sends nothing", async () => {
  const { app, place } = await quoted();
  app.system.state.menu.menuEntryGroups[0].menuEntry[0].productPrice = 13;
  const changed = await place();
  assert.deepEqual([changed.status, changed.json.error.code], [409, "unavailable"]);
  assert.match(changed.json.error.message, /prices changed/);
  app.system.state.menu.menuEntryGroups[0].menuEntry[0].productPrice = 12.5;
  app.system.state.restricted.push({ sku: "FRY-1", count: 0 });
  assert.match((await place()).json.error.message, /no longer available \(sold_out\)/);
  app.system.state.restricted.pop();
  app.system.state.webhooks.clear();
  assert.equal((await place()).status, 400, "Lightspeed refuses an unknown endpointId");
  assert.equal(app.system.state.orders.length, 0);
});

test("order: only this adapter's quote, for this connection and basket, unexpired, by host_confirms", async () => {
  const { app, place, jws, token } = await quoted();
  const msg = async (over: Record<string, unknown>, t = token) => {
    const r = await place(over, t);
    return `${r.status} ${r.json.error?.message ?? r.json.state}`;
  };
  assert.match(await msg({ offer: signJws(payloadOf(jws), strangerKey, "x") }), /^400 offer is not a quote this adapter signed/);
  assert.match(await msg({ items: [{ item: "FRY-1", quantity: 2 }] }), /^400 The basket is not the one quoted/);
  assert.match(await msg({ method: "bizplug_checkout" }), /^400 This adapter does not take orders by bizplug_checkout/);
  assert.match(await msg({}, await app.connect()), /^400 offer is not a quote for this connection/);
  app.time.advance(10 * 60_000 + 1);
  assert.match(await msg({}), /^400 The quote has expired/);
  assert.equal(app.system.state.orders.length, 0);
});

test("state: from Lightspeed's notifications to the connection's webhook, never going back; cancel only what the POS cancelled", async () => {
  const { app, token, place } = await quoted();
  const { id } = (await place()).json;
  const ref = app.system.state.orders[0].thirdPartyReference;
  const state = async () => (await app.bizplug.call("GET", `/v1/order/${id}`, { token })).json;
  assert.deepEqual(await state(), { id, state: "requested" });
  // A notification with the wrong password changes nothing.
  assert.equal(await app.system.notify(app.handle, ref, "SUCCESS", { password: "guess" }), 401);
  assert.equal((await state()).state, "requested");
  assert.equal(await app.system.notify(app.handle, ref, "SUCCESS"), 200);
  assert.deepEqual(await state(), { id, state: "accepted", updated_at: "2027-03-01T12:00:00Z" });
  const refused = await app.bizplug.call("DELETE", `/v1/order/${id}`, { token });
  assert.deepEqual([refused.status, refused.json.error.code], [409, "unavailable"]);
  await app.system.notify(app.handle, ref, "READY_FOR_PICKUP");
  assert.equal((await state()).state, "ready");
  await app.system.notify(app.handle, ref, "SUCCESS");
  assert.equal((await state()).state, "ready", "never back");
  await app.system.notify(app.handle, ref, "CLOSED");
  assert.equal((await state()).state, "completed");
  // Unknown statuses and other integrations' references are taken and ignored.
  assert.equal(await app.system.notify(app.handle, "someone-else", "SUCCESS"), 200);

  const second = await quoted(app);
  const two = (await second.place()).json.id;
  await app.system.notify(app.handle, app.system.state.orders[1].thirdPartyReference, "CANCELLED");
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/order/${two}`, { token: second.token })).json, { state: "cancelled" });
  const third = await quoted(app);
  const three = (await third.place()).json.id;
  await app.system.notify(app.handle, app.system.state.orders[2].thirdPartyReference, "FAILURE");
  assert.equal((await app.bizplug.call("GET", `/v1/order/${three}`, { token: third.token })).json.state, "declined");
  assert.equal((await app.bizplug.call("GET", "/v1/order/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.equal((await app.bizplug.call("GET", `/v1/order/${two}`, { token })).status, 404, "another connection's order");
});
