/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every call
 * here is signed the way BizPlug signs it. Keep these when you change the adapter for your booking system: most of
 * them are about rental/1, not about Starter Rentals.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../src/index.ts";
import { CUSTOMER, KEY, fakeSystem, makeApp } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** Two city bikes with helmets, Wednesday 10 March 2027 from 10:00 to 13:00 in Amsterdam. */
const RENTAL = { resource: "city-bike", start: "2027-03-10T09:00:00Z", end: "2027-03-10T12:00:00Z", quantity: 2, extras: [{ id: "helmet", quantity: 2 }] };

async function quoteFor(app: App, token: string, rental: Record<string, unknown> = RENTAL) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: rental });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...rental, customer: CUSTOMER, note: "Arriving by train." });
  return { answer: r.json, offer: r.json.offer?.offer, jws, body };
}

test("connect: the key is checked with the booking system, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Starter Rentals: Velo & Co (3 to rent)");
  const token = r.json.connection_token as string;
  assert.match(token, /^str_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Starter Rentals: Velo & Co (3 to rent)", resources: 3, billing: { state: "free" } });
  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
  const huf = makeApp({ system: fakeSystem({ currency: "HUF" }) });
  const refused = await huf.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error.message, /HUF/);
});

test("BizPlug's signature is required on every call, reads included, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/resources", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/resources", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/resources")).status, 401, "no token");
});

test("locations and resources: the catalogue as plain text, prices in minor units", async () => {
  const app = makeApp();
  const token = await app.connect();
  const l = await app.bizplug.call("GET", "/v1/locations", { token });
  assert.deepEqual(l.json.locations[0], { id: "centraal", name: "Amsterdam Centraal", timezone: "Europe/Amsterdam", currency: "EUR", address: { line1: "Stationsplein 1", city: "Amsterdam", postal_code: "1012 AB", country: "NL" }, pickup: true, return: true });
  assert.deepEqual([l.json.methods, l.json.lead_minutes], [["host_confirms", "instant"], 60]);
  const r = await app.bizplug.call("GET", "/v1/resources", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.currency, r.json.minor_unit, r.json.prices_include_tax], ["EUR", true, true]);
  const [bike, cargo, room] = r.json.resources;
  assert.deepEqual([bike.kind, bike.quantity, bike.rates, bike.deposit], ["category", 10, [{ unit: "hour", price: 450 }, { unit: "day", price: 1500 }], { amount: 5000, refundable: true }]);
  assert.equal(cargo.kind, "resource");
  assert.equal(cargo.description, "Room for two children and the shopping.");
  assert.deepEqual([room.type, room.deposit], ["meeting_room", null]);
  assert.deepEqual(bike.extras.map((e: { id: string; price: number }) => [e.id, e.price]), [["helmet", 250], ["child-seat", 500]]);
  assert.equal((await app.bizplug.call("GET", "/v1/resources?location=nowhere", { token })).status, 400);
});

test("availability: free throughout, or booked with the windows that are free, in local time too", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.system.bookings.set("B1", { id: "B1", status: "confirmed", item: "cargo-bike", from: "2027-03-10T10:00:00Z", to: "2027-03-10T12:00:00Z", quantity: 1, reference: "", updated_at: "" });
  const r = await app.bizplug.call("GET", "/v1/availability?start=2027-03-10T08:00:00Z&end=2027-03-10T16:00:00Z", { token });
  assert.equal(r.status, 200, r.text);
  const [bike, cargo] = r.json.results;
  assert.deepEqual([bike.available, bike.quantity_available], [true, 10]);
  assert.deepEqual([cargo.available, cargo.reason], [false, "booked"]);
  assert.deepEqual(cargo.free, [
    { start: "2027-03-10T08:00:00Z", end: "2027-03-10T10:00:00Z", local_start: "2027-03-10T09:00", local_end: "2027-03-10T11:00" },
    { start: "2027-03-10T12:00:00Z", end: "2027-03-10T16:00:00Z", local_start: "2027-03-10T13:00", local_end: "2027-03-10T17:00" },
  ]);
  const soon = await app.bizplug.call("GET", "/v1/availability?start=2027-03-01T12:30:00Z&end=2027-03-01T14:00:00Z&resource=city-bike", { token });
  assert.deepEqual([soon.json.results.length, soon.json.results[0].reason], [1, "too_soon"]);
  assert.equal((await app.bizplug.call("GET", "/v1/availability?start=2027-03-10T08:00:00Z&end=2027-04-30T08:00:00Z", { token })).status, 400, "more than 31 days");
});

test("quote: Starter Rentals's own price, exact and signed, the request as asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { answer, offer, jws } = await quoteFor(app, token);
  assert.equal(answer.state, "quoteable");
  assert.deepEqual(payloadOf(jws), offer);
  assert.deepEqual(offer.request, { resource: "city-bike", start: "2027-03-10T09:00:00Z", end: "2027-03-10T12:00:00Z", quantity: 2, extras: [{ id: "helmet", quantity: 2 }] });
  assert.deepEqual(offer.lines, [
    { kind: "rental", id: "city-bike", label: "City bike, 3 hours", unit: "hour", units: 3, quantity: 2, unit_price: 450, total: 2700 },
    { kind: "extra", id: "helmet", label: "Helmet", unit: "rental", units: 1, quantity: 2, unit_price: 250, total: 500 },
  ]);
  assert.deepEqual([offer.price.subtotal, offer.price.total, offer.price.exact, offer.deposit.amount], [3200, 3200, true, 10000]);
  assert.deepEqual([offer.rental.local_start, offer.rental.local_end, offer.rental.timezone], ["2027-03-10T10:00", "2027-03-10T13:00", "Europe/Amsterdam"]);
  assert.ok(Date.parse(offer.valid_until) - Date.parse(offer.generated_at) <= 15 * 60_000);
});

test("quote: what cannot be rented as asked is unavailable, with the reason", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (over: Record<string, unknown>) => (await quoteFor(app, token, { ...RENTAL, ...over })).answer;
  assert.equal((await reason({ resource: "rocket" })).reason, "unknown_resource");
  assert.equal((await reason({ extras: [{ id: "parachute", quantity: 1 }] })).reason, "unknown_extra");
  assert.equal((await reason({ location: "centraal", return_location: "zuid" })).reason, "one_way_not_offered");
  assert.equal((await reason({ start: "2027-03-01T12:30:00Z", end: "2027-03-01T14:00:00Z" })).reason, "too_soon");
  assert.equal((await reason({ quantity: 11 })).reason, "booked");
  const late = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...RENTAL, start: "2027-02-01T09:00:00Z", end: "2027-02-01T12:00:00Z" } });
  assert.equal(late.status, 400, "a rental in the past is not a question");
});

test("book: one offer makes one booking, however often it is sent; state and cancel", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.state, "requested");
  const again = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual(again.json, first.json);
  assert.equal(app.system.bookings.size, 1);
  assert.equal([...app.system.bookings.values()][0].status, "option");
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })).status, 400, "the same offer another way");
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: { ...q.body("host_confirms"), quantity: 3 } })).status, 400, "not the rental quoted");

  const state = await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token });
  assert.deepEqual(state.json, { id: first.json.id, state: "requested", resource: "city-bike", start: RENTAL.start, end: RENTAL.end, updated_at: "2027-03-01T12:00:00Z" });
  for (let i = 0; i < 2; i++) assert.deepEqual((await app.bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).json, { state: "cancelled" });
  assert.equal((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json.state, "cancelled");
  assert.equal((await app.bizplug.call("GET", `/v1/book/${first.json.id.slice(0, -3)}AAA`, { token })).status, 404);
});

test("book: instant is confirmed; a rental taken since the quote is 409; one picked up cannot be cancelled", async () => {
  const app = makeApp();
  const token = await app.connect();
  const room = { resource: "meeting-room", start: "2027-03-10T09:00:00Z", end: "2027-03-10T11:00:00Z" };
  const a = await quoteFor(app, token, room);
  const b = await quoteFor(app, token, room);
  const made = await app.bizplug.call("POST", "/v1/book", { token, body: a.body("instant") });
  assert.equal(made.json.state, "confirmed", made.text);
  const taken = await app.bizplug.call("POST", "/v1/book", { token, body: b.body("instant") });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal((await quoteFor(app, token, { ...room, start: "2027-03-10T11:00:00Z", end: "2027-03-10T12:00:00Z" })).answer.state, "quoteable", "[start, end): touching is not overlapping");
  [...app.system.bookings.values()][0].status = "out";
  assert.equal((await app.bizplug.call("GET", `/v1/book/${made.json.id}`, { token })).json.state, "in_use");
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${made.json.id}`, { token })).status, 409);
});

test("book: a booking whose answer was lost is found by its reference, not made twice", async () => {
  let lose = true;
  const time = makeApp().time;
  const system = fakeSystem({
    now: time.now,
    // The first POST /v1/bookings is made, but its answer never arrives.
    on: async (c) => {
      if (c.method === "POST" && c.path === "/v1/bookings" && lose) {
        lose = false;
        await system.fetch(`https://api.starter.example${c.path}`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify(c.body) });
        return new Response("", { status: 502 });
      }
      return undefined;
    },
  });
  const app = makeApp({ system, time });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).status, 503);
  app.time.advance(3 * 60_000);
  const retry = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(retry.json.state, "requested", retry.text);
  assert.equal(system.bookings.size, 1);
});
