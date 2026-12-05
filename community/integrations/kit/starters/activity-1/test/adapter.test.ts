/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every
 * call here is signed the way BizPlug signs it. Keep these when you change the adapter for your booking system:
 * most of them are about activity/1, not about Starter Tours.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../src/index.ts";
import { CUSTOMER, KEY, NOW, TOUR, TOUR_TOTAL, fakeSystem, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `ask`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, ask: Record<string, unknown> = TOUR) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: ask });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  return { answer: r.json, offer: r.json.offer?.offer, jws, body: (method: string) => ({ method, offer: jws, ...ask, customer: CUSTOMER, note: "One of us is vegetarian." }) };
}

test("connect: the key is checked with the booking system, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Starter Tours: Amalfi Boats (2 tours)");
  const token = r.json.connection_token as string;
  assert.match(token, /^str_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  const asked = app.system.calls.length;
  assert.deepEqual((await app.bizplug.call("GET", "/v1/status", { token })).json, { ok: true, label: "Starter Tours: Amalfi Boats (2 tours)", items: 2, billing: { state: "free" } });
  assert.equal(app.system.calls.length, asked, "answered from what connecting just read");
  for (const fields of [{}, { api_key: "wrong-key" }, { api_key: "bad key\n" }, { api_key: KEY, booking_url: "http://amalfiboats.example/book" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(fields));
  }
});

test("BizPlug's signature is required on every call, reads included", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/products", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/products")).status, 401, "no token");
});

test("location and products: who the business is and what it sells, as plain text and minor units", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.deepEqual((await app.bizplug.call("GET", "/v1/location", { token })).json, { id: "c-77", name: "Amalfi Boats", currency: "EUR", timezone: "Europe/Rome", phone: "+39 089 000000", website: "https://amalfiboats.example/", methods: ["host_confirms", "instant"] });
  const r = await app.bizplug.call("GET", "/v1/products", { token });
  assert.deepEqual({ ...r.json, products: undefined }, { currency: "EUR", minor_unit: true, prices_include_tax: true, products: undefined });
  assert.deepEqual(r.json.products, [
    {
      id: "harbour", title: "Harbour boat tour", description: "Three hours along the coast", duration_minutes: 180, timed: true, meeting_point: { name: "Pier 3, Amalfi harbour" },
      ticket_categories: [{ id: "adult", name: "Adult", min_age: 18, price: 4500 }, { id: "child", name: "Child", min_age: 4, max_age: 17, price: 2250 }],
      max_tickets: 12, extras: [{ id: "lunch", name: "Lunch on board", price: 1800, per: "person" }],
      cancellation: { summary: "Free cancellation up to 24 hours before the start.", refund_schedule: [{ hours_before_start: 24, refund_percent: 100 }] },
    },
    { id: "museum", title: "Paper museum day pass", timed: false, ticket_categories: [{ id: "adult", name: "Adult", price: 1200 }, { id: "student", name: "Student", price: 800 }] },
  ]);
});

test("availability: start times in UTC and local time, places left, a closed day and a day-ticket", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/availability?product=harbour&from=2027-03-01&to=2027-03-06", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.product, r.json.timezone, r.json.currency, r.json.minor_unit, r.json.slots.length], ["harbour", "Europe/Rome", "EUR", true, 12]);
  assert.deepEqual(r.json.slots[0], { date: "2027-03-01", start: "2027-03-01T08:30:00Z", local_time: "09:30", available: false, reason: "closed", remaining: 12, prices: [{ category: "adult", price: 4500 }, { category: "child", price: 2250 }] });
  assert.deepEqual(r.json.slots.at(-1), { date: "2027-03-06", start: "2027-03-06T13:00:00Z", local_time: "14:00", available: true, remaining: 12, prices: [{ category: "adult", price: 5000 }, { category: "child", price: 2250 }] });
  const day = await app.bizplug.call("GET", "/v1/availability?product=museum&from=2027-03-02", { token });
  assert.deepEqual(day.json.slots, [{ date: "2027-03-02", available: true, remaining: null, prices: [{ category: "adult", price: 1200 }, { category: "student", price: 800 }] }]);
  assert.equal((await app.bizplug.call("GET", "/v1/availability?product=harbour&from=2027-03-02&to=2027-04-30", { token })).status, 400, "more than 31 days");
  assert.equal((await app.bizplug.call("GET", "/v1/availability?product=castle&from=2027-03-02", { token })).status, 404);
});

test("quote: exactly these tickets on this departure, signed, for exactly what was asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  assert.equal(q.answer.offer.kind, "signed_activity_offer");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, generated_at, valid_until, ...rest } = q.offer;
  assert.ok(typeof offer_id === "string" && Date.parse(valid_until) - Date.parse(generated_at) <= 15 * 60_000);
  assert.deepEqual(rest, {
    kind: "activity_offer", protocol_version: "0.1", contract: "activity/1", canonical_domain: "starter.adapter.example", node_id: "starter",
    request: TOUR,
    agent_permission: { may_quote_as_official_direct_offer: true },
    availability: { available: true, remaining: 12 },
    activity: { product: { id: "harbour", title: "Harbour boat tour" }, date: "2027-03-05", start: "2027-03-05T08:30:00Z", local_time: "09:30", timezone: "Europe/Rome", duration_minutes: 180, meeting_point: { name: "Pier 3, Amalfi harbour" } },
    lines: [{ category: "adult", name: "Adult", quantity: 2, unit_price: 4500, total: 9000 }, { category: "child", name: "Child", quantity: 1, unit_price: 2250, total: 2250 }],
    extras: [{ id: "lunch", name: "Lunch on board", quantity: 3, unit_price: 1800, total: 5400 }],
    price: { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: TOUR_TOTAL, charges: [], discounts: [], taxes: [], total: TOUR_TOTAL },
    cancellation: { summary: "Free cancellation up to 24 hours before the start.", refund_schedule: [{ hours_before_start: 24, refund_percent: 100 }] },
    booking: { methods: ["instant"], payment: "at_business" },
  });
});

test("quote: what cannot be had is refused with the reason, and nothing is signed for it", async () => {
  const app = makeApp();
  const token = await app.connect();
  const ask = async (over: Record<string, unknown>) => (await app.bizplug.call("POST", "/v1/quote", { token, body: { ...TOUR, ...over } })).json;
  const closed = await ask({ date: "2027-03-08", start: "2027-03-08T08:30:00Z" });
  assert.deepEqual([closed.state, closed.reason, closed.offer], ["unavailable", "closed", undefined]);
  assert.equal((await ask({ start: "2027-03-05T09:00:00Z" })).reason, "closed", "no such start time");
  assert.equal((await ask({ tickets: [{ category: "senior", quantity: 1 }] })).reason, "unknown_category");
  assert.equal((await ask({ extras: [{ id: "wine", quantity: 1 }] })).reason, "unknown_extra");
  assert.equal((await ask({ tickets: [{ category: "adult", quantity: 13 }] })).reason, "too_many_tickets");
  assert.equal((await ask({ product: "castle" })).reason, "unknown_product");
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...TOUR, start: undefined } })).status, 400, "a timed tour needs a start");
  // Ten seats taken: three tickets do not fit, and the other departure that day is offered instead.
  app.system.bookings.set("B1", { id: "B1", reference: "ST-1", external_ref: "", tour: "harbour", date: "2027-03-05", time: "09:30", people: 10, total: 0, status: "confirmed", updated_at: "" });
  assert.deepEqual(await ask({}), { state: "unavailable", reason: "not_enough_places", remaining: 2, alternatives: [{ date: "2027-03-05", start: "2027-03-05T13:00:00Z" }] });
});

test("book instant: one offer makes one booking, however often it is sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json.state, first.json.reference], ["confirmed", "ST-1001"]);
  const [again, twice] = await Promise.all([1, 2].map(() => app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })));
  assert.deepEqual([again.json, twice.json], [first.json, first.json]);
  const sent = app.system.calls.filter((c) => c.method === "POST" && c.path === "/v1/bookings");
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0].body, external_ref: undefined }, { tour: "harbour", date: "2027-03-05", time: "09:30", tickets: [{ type: "adult", quantity: 2 }, { type: "child", quantity: 1 }], extras: [{ id: "lunch", quantity: 3 }], contact: CUSTOMER, note: "One of us is vegetarian.", total: 166.5, external_ref: undefined });
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json, { id: first.json.id, state: "confirmed", reference: "ST-1001", product: "harbour", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: 3, updated_at: "2027-03-01T12:00:00Z" });
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).status, 400, "not a method this offer allows");
});

test("book host_confirms: a whole-day ticket becomes a request the business confirms", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token, { product: "museum", date: "2027-03-03", tickets: [{ category: "student", quantity: 2 }] });
  assert.deepEqual([q.offer.price.total, q.offer.booking.methods, q.offer.activity.start], [1600, ["host_confirms"], undefined]);
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(r.json.state, "requested", r.text);
  assert.equal((await app.bizplug.call("GET", `/v1/book/${r.json.id}`, { token })).json.state, "requested");
});

test("book: a booking whose answer was lost is found by its reference, never made twice", async () => {
  let lose = true;
  const system = fakeSystem({ now: () => app.time.now() });
  const fetch = system.fetch;
  // The booking system makes the booking, then the answer is lost on the way back.
  system.fetch = async (url, init) => {
    const res = await fetch(url, init);
    return lose && init.method === "POST" && url.endsWith("/v1/bookings") ? new Response("gateway timeout", { status: 504 }) : res;
  };
  const app: App = makeApp({ system });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })).status, 503);
  lose = false;
  app.time.advance(2 * 60_000 + 1000);
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") });
  assert.deepEqual([r.json.state, r.json.reference], ["confirmed", "ST-1001"]);
  assert.equal(system.bookings.size, 1);
});

test("book: only an offer this adapter signed for this connection, still valid and for the same tickets", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400, JSON.stringify(body).slice(0, 80));
  await refused(q.body("instant"), other);
  await refused({ ...q.body("instant"), tickets: [{ category: "adult", quantity: 3 }] });
  await refused({ ...q.body("instant"), offer: `${q.jws.slice(0, -3)}AAA` });
  await refused({ ...q.body("instant"), customer: { name: "Ana" } });
  app.time.advance(11 * 60_000);
  await refused(q.body("instant"));
  assert.equal(app.system.to("/v1/bookings").length, 0);
});

test("partner_link: the customer is sent through a link only this adapter can make, to the business's own page", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "https://amalfiboats.example/book" });
  const q = await quoteFor(app, token);
  assert.deepEqual(q.offer.booking.methods, ["instant", "partner_link"]);
  const link = q.offer.booking.direct_booking_url as string;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice("https://starter.adapter.example".length));
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://amalfiboats.example/book?tour=harbour&date=2027-03-05&time=09%3A30&tickets=3"]);
  assert.equal(app.system.to("/v1/bookings").length, 0, "nothing is booked here");
});

test("book: places taken since the quote answer 409, and nothing stays claimed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  app.system.bookings.set("B1", { id: "B1", reference: "ST-1", external_ref: "", tour: "harbour", date: "2027-03-05", time: "09:30", people: 11, total: 0, status: "confirmed", updated_at: "" });
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  app.system.bookings.delete("B1");
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })).json.state, "confirmed");
});

test("cancel: before the cut-off with the refund, twice the same; past it 409; another connection's id 404", async () => {
  const app = makeApp();
  const token = await app.connect();
  const id = (await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("instant") })).json.id;
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${id}`, { token: await app.connect() })).status, 404);
  const done = await app.bizplug.call("DELETE", `/v1/book/${id}`, { token });
  assert.deepEqual(done.json, { state: "cancelled", refund: { amount: TOUR_TOTAL, currency: "EUR" } });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/book/${id}`, { token })).json, done.json);
  assert.equal((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json.state, "cancelled");

  const late = (await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token, { ...TOUR, date: "2027-03-02", start: "2027-03-02T08:30:00Z" })).body("instant") })).json.id;
  const r = await app.bizplug.call("DELETE", `/v1/book/${late}`, { token });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"], "less than 24 hours before the start");
});

test("the booking system's trouble is a 503 or a 401, never a guess; disconnect ends the token", async () => {
  let mode = "";
  const app = makeApp({ system: fakeSystem({ now: () => NOW, on: (c) => (!c.path.endsWith("/departures") ? undefined : mode === "down" ? Promise.reject(new Error("ECONNRESET")) : mode === "html" ? new Response("<html>Maintenance</html>") : undefined) }) });
  const token = await app.connect();
  for (mode of ["down", "html"]) {
    const r = await app.bizplug.call("GET", "/v1/availability?product=harbour&from=2027-03-02", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance"));
  }
  app.system.revoke(KEY);
  app.time.advance(61_000);
  assert.deepEqual((await app.bizplug.call("GET", "/v1/status", { token })).json.error.code, "unauthorized");
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token })).status, 401);
});

test("no database: another instance with the same two secrets books an offer and reads a booking it never saw", async () => {
  const shared = secrets();
  const system = fakeSystem({ now: () => a.time.now() });
  const a: App = makeApp({ env: shared, system });
  const b = makeApp({ env: shared, system, store: a.store, time: a.time });
  const token = await a.connect();
  const booked = await b.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(a, token)).body("instant") });
  assert.equal(booked.json.state, "confirmed", booked.text);
  assert.equal((await a.bizplug.call("GET", `/v1/book/${booked.json.id}`, { token })).json.state, "confirmed");
  assert.equal((await makeApp({ system }).bizplug.call("GET", "/v1/status", { token })).status, 401, "other secrets: nobody's token");
});
