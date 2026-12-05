/** A signed quote from Booqable's own price, a booking made once (offer-derived tag and lookup), its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { CUSTOMER, instance, L, P } from "./helpers.ts";

const RANGE = { start: "2027-03-12T09:00:00Z", end: "2027-03-15T09:00:00Z" }; // Friday 10:00 to Monday 10:00 in Amsterdam

test("quote: Booqable's price for the range and the extras, in cents, signed for at most 15 minutes", async () => {
  const a = instance();
  const token = await a.connect();
  const q = await a.bizplug.call("POST", "/v1/quote", { token, body: { resource: P.bike, ...RANGE, quantity: 2, extras: [{ id: P.lock }, { id: P.helmet, quantity: 2 }] } });
  assert.equal(q.json.state, "quoteable", q.text);
  const offer = q.json.offer.offer;
  assert.deepEqual(payloadOf(q.json.offer.signature.jws), offer, "the JWS signs exactly the offer");
  assert.deepEqual([offer.kind, offer.contract, offer.node_id, offer.canonical_domain], ["rental_offer", "rental/1", "booqable", "adapters.example"]);
  assert.equal(Date.parse(offer.valid_until) - Date.parse(offer.generated_at), 10 * 60_000);
  assert.deepEqual(offer.request, { resource: P.bike, ...RANGE, quantity: 2, extras: [P.helmet, P.lock].sort().map((id) => ({ id, quantity: id === P.helmet ? 2 : 1 })) }, "extras sorted by id");
  assert.deepEqual(offer.rental, { resource: { id: P.bike, name: "City bike", type: "equipment" }, timezone: "Europe/Amsterdam", local_start: "2027-03-12T10:00", local_end: "2027-03-15T10:00", location: { id: L.centraal, name: "Amsterdam Centraal" }, return_location: { id: L.centraal, name: "Amsterdam Centraal" } });
  assert.deepEqual(offer.lines, [
    { kind: "rental", id: P.bike, label: "City bike, 3 days", quantity: 2, unit_price: 4500, total: 9000 },
    ...[{ kind: "extra", id: P.helmet, label: "Helmet, 3 days", quantity: 2, unit_price: 750, total: 1500 }, { kind: "extra", id: P.lock, label: "Extra lock", quantity: 1, unit_price: 900, total: 900 }].sort((x, y) => (x.id < y.id ? -1 : 1)),
  ]);
  assert.deepEqual(offer.price, { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 11400, charges: [], discounts: [], taxes: [], total: 11400 });
  assert.deepEqual(offer.deposit, { amount: 10000, currency: "EUR", refundable: true, collected: "by_business" });
  assert.deepEqual(offer.booking, { methods: ["host_confirms"], payment: "with_business" });
  const prices = a.booqable.calls.find((c) => c.path === "/item_prices")!;
  assert.deepEqual([prices.query["filter[from]"], prices.query["filter[till]"]], ["2027-03-12T10:00:00Z", "2027-03-15T10:00:00Z"]);
});

test("quote: across the change to summer time, Booqable is asked for the local days; a price structure; taxes added; no exact price", async () => {
  const a = instance();
  const token = await a.connect();
  const quote = async (body: Record<string, unknown>) => (await a.bizplug.call("POST", "/v1/quote", { token, body })).json;
  // Saturday 10:00 to Monday 10:00 local is 47 hours of real time and 2 days on Booqable's clock.
  const dst = await quote({ resource: P.van, start: "2027-03-27T09:00:00Z", end: "2027-03-29T08:00:00Z" });
  assert.deepEqual([dst.offer.offer.rental.local_start, dst.offer.offer.rental.local_end], ["2027-03-27T10:00", "2027-03-29T10:00"]);
  assert.deepEqual(dst.offer.offer.lines[0], { kind: "rental", id: P.van, label: "Cargo van, 2 days", quantity: 1, unit_price: 11000, total: 11000 });
  assert.equal((await quote({ resource: P.desk, start: "2027-03-02T08:00:00Z", end: "2027-03-02T17:00:00Z" })).offer.offer.price.total, 2000, "a fixed price");
  assert.equal((await quote({ resource: P.room, start: "2027-03-02T08:00:00Z", end: "2027-03-02T09:30:00Z" })).offer.offer.price.total, 5000, "two started hours");
  assert.deepEqual(await quote({ resource: P.bike, ...RANGE, extras: [{ id: P.catering }] }), { state: "unknown", reason: "Booqable gave no exact price for Catering." });
  a.booqable.state.settings.pricing.tax_strategy = "exclusive";
  a.time.advance(3 * 60_000);
  const net = await quote({ resource: P.bike, ...RANGE });
  assert.deepEqual([net.offer.offer.price.tax_included, net.offer.offer.price.taxes_added, net.offer.offer.price.total], [false, true, 4500]);
});

test("quote: what cannot be booked as asked says why, with other resources free at that time", async () => {
  const a = instance();
  const token = await a.connect();
  const quote = async (body: Record<string, unknown>) => (await a.bizplug.call("POST", "/v1/quote", { token, body })).json;
  a.booqable.reserveDirectly(P.ebike, "2027-03-12T09:00:00Z", "2027-03-13T09:00:00Z");
  assert.deepEqual(await quote({ resource: P.ebike, ...RANGE }), { state: "unavailable", reason: "booked", alternatives: [{ resource: P.bike, ...RANGE }] });
  assert.deepEqual(await quote({ resource: P.old, ...RANGE }), { state: "unavailable", reason: "unknown_resource" });
  assert.deepEqual(await quote({ resource: P.bike, ...RANGE, extras: [{ id: P.van }] }), { state: "unavailable", reason: "unknown_extra" });
  assert.deepEqual(await quote({ resource: P.bike, start: "2027-03-01T12:30:00Z", end: "2027-03-01T15:00:00Z" }), { state: "unavailable", reason: "too_soon" });
  assert.deepEqual(await quote({ resource: P.bike, ...RANGE, extras: [{ id: P.helmet, quantity: 11 }] }), { state: "unavailable", reason: "extra_not_offered" });
  assert.equal((await a.bizplug.call("POST", "/v1/quote", { token, body: { resource: P.bike, ...RANGE, location: "nope" } })).status, 400);
  assert.equal((await a.bizplug.call("POST", "/v1/quote", { token, body: { resource: P.bike, start: RANGE.end, end: RANGE.start } })).status, 400);
});

test("book host_confirms: a draft order in Booqable, tagged with the offer, booked once; its state; cancelling", async () => {
  const a = instance();
  const token = await a.connect();
  const rental = { resource: P.bike, ...RANGE, quantity: 2, extras: [{ id: P.lock }], location: L.centraal, return_location: L.zuid };
  const q = await a.bizplug.call("POST", "/v1/quote", { token, body: rental });
  const body = { method: "host_confirms", offer: q.json.offer.signature.jws, ...rental, customer: CUSTOMER, note: "Arriving on the 9:40 train." };
  const r = await a.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(r.json.state, "requested", r.text);
  const orders = [...a.booqable.state.orders.values()];
  assert.equal(orders.length, 1);
  const o = orders[0];
  assert.deepEqual({ status: o.status, starts_at: o.starts_at, stops_at: o.stops_at, start: o.start_location_id, stop: o.stop_location_id, lines: o.lines }, { status: "draft", starts_at: "2027-03-12T10:00:00Z", stops_at: "2027-03-15T10:00:00Z", start: L.centraal, stop: L.zuid, lines: [{ product_id: P.bike, quantity: 2 }, { product_id: P.lock, quantity: 1 }] });
  assert.match(o.tag_list[1], /^bizplug-[A-Za-z0-9_-]{22}$/);
  assert.equal([...a.booqable.state.customers.values()][0].email, CUSTOMER.email);
  assert.equal(a.booqable.state.notes[0].body, "Booked through BizPlug for Ana Silva - ana@example.com - Tel. +31 6 1234 5678 - Arriving on the 9:40 train.");

  // The same offer again, here or on another instance sharing the store: the same booking, nothing new in Booqable.
  assert.deepEqual((await a.bizplug.call("POST", "/v1/book", { token, body })).json, r.json);
  assert.equal(a.booqable.state.orders.size, 1);
  assert.equal(a.booqable.state.customers.size, 1);
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body: { ...body, method: "instant" } })).status, 400, "not a method of this connection");
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body: { ...body, quantity: 3 } })).status, 400, "not the rental quoted");

  const state = async () => (await a.bizplug.call("GET", `/v1/book/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", ...RANGE, updated_at: "2027-03-01T12:00:00Z" });
  o.status = "reserved";
  assert.equal((await state()).state, "confirmed");
  o.status = "started";
  assert.equal((await a.bizplug.call("DELETE", `/v1/book/${r.json.id}`, { token })).status, 409, "picked up: the customer contacts the business");
  o.status = "reserved";
  assert.deepEqual((await a.bizplug.call("DELETE", `/v1/book/${r.json.id}`, { token })).json, { state: "cancelled" });
  assert.equal(o.status, "canceled");
  assert.deepEqual((await a.bizplug.call("DELETE", `/v1/book/${r.json.id}`, { token })).json, { state: "cancelled" }, "idempotent");
  assert.equal((await a.bizplug.call("GET", "/v1/book/not-an-id-of-ours-xxxxxxxxx", { token })).status, 404);
});

test("book instant: reserved in Booqable; taken meanwhile is a 409 with nothing left behind; an answer lost is found by its tag", async () => {
  const a = instance();
  const token = await a.connect({ confirmation: "both" });
  const quote = async (body: Record<string, unknown>) => (await a.bizplug.call("POST", "/v1/quote", { token, body })).json.offer.signature.jws;
  const room = { resource: P.room, start: "2027-03-02T08:00:00Z", end: "2027-03-02T10:00:00Z" };
  const first = await a.bizplug.call("POST", "/v1/book", { token, body: { method: "instant", offer: await quote(room), ...room, customer: CUSTOMER } });
  assert.equal(first.json.state, "confirmed", first.text);
  const made = [...a.booqable.state.orders.values()][0];
  assert.deepEqual([made.status, typeof made.number], ["reserved", "number"]);

  // Quoted while free, taken by the time it is booked: the availability check refuses it before anything is made.
  const later = { resource: P.room, start: "2027-03-03T08:00:00Z", end: "2027-03-03T10:00:00Z" };
  const offer = await quote(later);
  a.booqable.reserveDirectly(P.room, "2027-03-03T10:30:00Z", "2027-03-03T11:30:00Z");
  const taken = await a.bizplug.call("POST", "/v1/book", { token, body: { method: "instant", offer, ...later, customer: CUSTOMER } });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(a.booqable.state.orders.size, 2, "nothing made");

  // Taken between the check and the reservation: Booqable's shortage error, the draft cancelled, 409.
  const next = { resource: P.room, start: "2027-03-04T08:00:00Z", end: "2027-03-04T10:00:00Z" };
  const offer2 = await quote(next);
  a.booqable.fail(422, (c) => c.path === "/order_status_transitions" && c.body?.data?.attributes?.transition_to === "reserved", 1, { errors: [{ code: "items_not_available", status: "422", meta: { blocking: [{ reason: "shortage", item_id: P.room }] } }] });
  const short = await a.bizplug.call("POST", "/v1/book", { token, body: { method: "instant", offer: offer2, ...next, customer: CUSTOMER } });
  assert.deepEqual([short.status, short.json.error.code], [409, "unavailable"]);
  const left = [...a.booqable.state.orders.values()].at(-1)!;
  assert.equal(left.status, "canceled", "the half-made draft is withdrawn");

  // Booqable makes the order but its answer is lost: the retry finds it by the offer's tag and books the products onto it.
  const fourth = { resource: P.bike, start: "2027-03-05T08:00:00Z", end: "2027-03-05T10:00:00Z" };
  const body = { method: "host_confirms", offer: await quote(fourth), ...fourth, customer: CUSTOMER };
  a.booqable.fail(-1, (c) => c.method === "POST" && c.path === "/orders");
  const lost = await a.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(lost.status, 503);
  const bikes = () => [...a.booqable.state.orders.values()].filter((o) => o.tag_list.length && o.start_location_id === L.centraal && o.starts_at === "2027-03-05T09:00:00Z");
  assert.deepEqual(bikes().map((o) => [o.status, o.lines.length]), [["draft", 0]], "made in Booqable, unknown to the adapter");
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body })).status, 503, "while the outcome is unknown the offer stays claimed");
  a.time.advance(2 * 60_000 + 1);
  const retried = await a.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(retried.json.state, "requested", retried.text);
  assert.deepEqual(bikes().map((o) => [o.status, o.lines.length]), [["draft", 1]], "one order for the offer, now with its bike");

  // Products booked but that answer lost: the order is withdrawn (its outcome unknown), and a retry makes a whole new one.
  const sixth = { resource: P.bike, start: "2027-03-07T08:00:00Z", end: "2027-03-07T10:00:00Z" };
  const body6 = { method: "host_confirms", offer: await quote(sixth), ...sixth, customer: CUSTOMER };
  a.booqable.fail(-1, (c) => c.path === "/order_fulfillments");
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body: body6 })).status, 503);
  a.time.advance(2 * 60_000 + 1);
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body: body6 })).json.state, "requested");
  const sundays = [...a.booqable.state.orders.values()].filter((o) => o.starts_at === "2027-03-07T09:00:00Z");
  assert.deepEqual(sundays.map((o) => o.status).sort(), ["canceled", "draft"], "never two live orders for one offer");

  // An expired offer that never booked books nothing.
  const fifth = { resource: P.bike, start: "2027-03-06T08:00:00Z", end: "2027-03-06T10:00:00Z" };
  const offer4 = await quote(fifth);
  a.time.advance(10 * 60_000 + 1);
  assert.match((await a.bizplug.call("POST", "/v1/book", { token, body: { method: "host_confirms", offer: offer4, ...fifth, customer: CUSTOMER } })).json.error.message, /expired/);
});
