/**
 * What the Rezdy adapter promises BizPlug, and what it must never do, checked against the stand-in for Rezdy's API
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { referenceOf, splitName } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { API, CUSTOMER, KEY, NOW, TOUR, TOUR_TOTAL, fakeRezdy, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `ask`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, ask: Record<string, unknown> = TOUR) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: ask });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  return { answer: r.json, offer: r.json.offer?.offer, jws, body: (method: string) => ({ method, offer: jws, ...ask, customer: CUSTOMER, note: "One of us is vegetarian." }) };
}
/** A booking Rezdy holds for `seats` seats on a session, made elsewhere. */
const soldElsewhere = (app: App, local: string, seats: number) => app.system.sold.set(`PCAPRI ${local}`, seats);

test("connect: the API key is checked with Rezdy, sent in the apiKey header, and sealed into the token, never answered", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Rezdy: Amalfi Boat Tours (2 products)");
  const token = r.json.connection_token as string;
  assert.match(token, /^rez_[A-Za-z0-9_-]+$/);
  assert.ok(!r.text.includes(KEY));
  assert.deepEqual(app.system.calls.map((c) => `${c.method} ${c.path}`), ["GET /products", "GET /companies/alias/amalfiboattours"]);
  assert.equal(app.system.calls[0].key, KEY);
  assert.equal(app.system.calls[0].query.get("apiKey"), null, "the key never travels in an address");
  const asked = app.system.calls.length;
  assert.deepEqual((await app.bizplug.call("GET", "/v1/status", { token })).json, { ok: true, label: "Rezdy: Amalfi Boat Tours (2 products)", items: 2, billing: { state: "free" } });
  assert.equal(app.system.calls.length, asked, "answered from what connecting just read");
  for (const fields of [{}, { api_key: "wrong-key" }, { api_key: "bad key\n" }, { api_key: KEY, booking_url: "http://amalfiboats.example/book" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(fields));
  }
  app.system.fail(0, (c) => c.path === "/products");
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } })).status, 503, "Rezdy down: try again");
});

test("BizPlug's signature is required on every call, reads included", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/products", { token, signature: false })).status, 401);
  assert.equal((await app.stranger.call("GET", "/v1/products", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/products")).status, 401, "no token");
});

test("location and products: who the business is and what it sells, as plain text and minor units; what cannot be sold exactly is left out", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.deepEqual((await app.bizplug.call("GET", "/v1/location", { token })).json, { id: "13398", name: "Amalfi Boat Tours", currency: "EUR", timezone: "Europe/Rome", phone: "+39 089 000000", website: "https://amalfiboats.example/", methods: ["host_confirms", "instant"] });
  const r = await app.bizplug.call("GET", "/v1/products", { token });
  assert.deepEqual({ ...r.json, products: undefined }, { currency: "EUR", minor_unit: true, prices_include_tax: true, products: undefined });
  assert.deepEqual(r.json.products, [
    {
      id: "PCAPRI", title: "Capri boat tour", description: "A day around Capri by gozzo boat, with a swim stop.", image_urls: ["https://img.rezdy.com/capri-1280.jpg"], duration_minutes: 480, timed: true,
      meeting_point: { name: "Molo Pennello, 84011 Amalfi, it", address: "Molo Pennello, 84011 Amalfi, it", latitude: 40.6333, longitude: 14.6029 },
      ticket_categories: [{ id: "101", name: "Adult", price: 9500 }, { id: "102", name: "Child", price: 5000 }],
      min_tickets: 1, max_tickets: 12,
      cancellation: { summary: "Free cancellation up to 1 day before the start.", refund_schedule: [{ hours_before_start: 24, refund_percent: 100 }] },
      booking_url: "https://amalfiboattours.rezdy.com/123/capri-boat-tour",
    },
    { id: "PKAYAK", title: "Sea kayak at sunset", description: "Two hours of kayaking along the cliffs.", duration_minutes: 120, timed: true, ticket_categories: [{ id: "201", name: "Family of 4", price: 12000 }, { id: "202", name: "Adult", price: 4000 }] },
  ]);
});

test("availability: sessions in UTC and local time, seats left, session prices for this product only, a closed day", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/availability?product=PCAPRI&from=2027-03-01&to=2027-03-06", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.product, r.json.timezone, r.json.currency, r.json.minor_unit, r.json.slots.length], ["PCAPRI", "Europe/Rome", "EUR", true, 10], "Monday has no session");
  const q = app.system.to("/availability").at(-1)!.query;
  assert.deepEqual([q.get("productCode"), q.get("startTimeLocal"), q.get("endTimeLocal"), q.get("limit")], ["PCAPRI", "2027-03-01 00:00:00", "2027-03-06 23:59:59", "100"]);
  assert.deepEqual(r.json.slots[0], { date: "2027-03-02", start: "2027-03-02T08:30:00Z", local_time: "09:30", available: true, remaining: 12, prices: [{ category: "101", price: 9500 }, { category: "102", price: 5000 }] });
  assert.deepEqual(r.json.slots.find((s: { date: string; local_time: string }) => s.date === "2027-03-05" && s.local_time === "14:00"), { date: "2027-03-05", start: "2027-03-05T13:00:00Z", local_time: "14:00", available: false, reason: "sold_out", remaining: 0, prices: [{ category: "101", price: 9500 }, { category: "102", price: 5000 }] });
  assert.deepEqual(r.json.slots.at(-1), { date: "2027-03-06", start: "2027-03-06T13:00:00Z", local_time: "14:00", available: true, remaining: 12, prices: [{ category: "101", price: 11000 }, { category: "102", price: 5000 }] }, "Saturday's own price");
  // Today: the 14:00 is within the two hours' notice Rezdy asks for.
  const today = await app.bizplug.call("GET", "/v1/availability?product=PCAPRI&from=2027-03-02&to=2027-03-02", { token });
  assert.equal(today.json.slots.length, 2);
  app.time.set(Date.parse("2027-03-02T11:30:00Z"));
  const late = await app.bizplug.call("GET", "/v1/availability?product=PCAPRI&from=2027-03-02", { token });
  assert.deepEqual(late.json.slots.map((s: { reason?: string }) => s.reason ?? "open"), ["too_soon", "too_soon"]);
  assert.equal((await app.bizplug.call("GET", "/v1/availability?product=PCAPRI&from=2027-03-02&to=2027-04-30", { token })).status, 400, "more than 31 days");
  assert.equal((await app.bizplug.call("GET", "/v1/availability?product=PGIFT1&from=2027-03-02", { token })).status, 404, "not offered");
});

test("quote: Rezdy's own price for exactly these tickets, signed, valid at most 15 minutes", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token, { ...TOUR, tickets: [...TOUR.tickets].reverse() });
  assert.equal(q.answer.state, "quoteable");
  assert.equal(q.answer.offer.kind, "signed_activity_offer");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, generated_at, valid_until, ...rest } = q.offer;
  assert.ok(typeof offer_id === "string" && Date.parse(valid_until) - Date.parse(generated_at) <= 15 * 60_000);
  assert.deepEqual(rest, {
    kind: "activity_offer", protocol_version: "0.1", contract: "activity/1", canonical_domain: "rezdy.adapter.example", node_id: "rezdy",
    request: TOUR,
    agent_permission: { may_quote_as_official_direct_offer: true },
    availability: { available: true, remaining: 12 },
    activity: { product: { id: "PCAPRI", title: "Capri boat tour" }, date: "2027-03-05", start: "2027-03-05T08:30:00Z", local_time: "09:30", timezone: "Europe/Rome", duration_minutes: 480, meeting_point: { name: "Molo Pennello, 84011 Amalfi, it", address: "Molo Pennello, 84011 Amalfi, it", latitude: 40.6333, longitude: 14.6029 } },
    lines: [{ category: "101", name: "Adult", quantity: 2, unit_price: 9500, total: 19000 }, { category: "102", name: "Child", quantity: 1, unit_price: 5000, total: 5000 }],
    price: { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: TOUR_TOTAL, charges: [], discounts: [], taxes: [], total: TOUR_TOTAL },
    cancellation: { summary: "Free cancellation up to 1 day before the start.", refund_schedule: [{ hours_before_start: 24, refund_percent: 100 }] },
    booking: { methods: ["instant"], payment: "at_business" },
  });
  const sent = app.system.to("/bookings/quote")[0].body;
  assert.deepEqual(sent, { items: [{ productCode: "PCAPRI", startTimeLocal: "2027-03-05 09:30:00", quantities: [{ optionLabel: "Adult", value: 2 }, { optionLabel: "Child", value: 1 }] }] });
  assert.equal(app.system.bookings.size, 0, "a quote reserves nothing");
  // Saturday's session price, as Rezdy quotes it.
  const sat = await quoteFor(app, token, { ...TOUR, date: "2027-03-06", start: "2027-03-06T13:00:00Z" });
  assert.equal(sat.offer.price.total, 2 * 11000 + 5000);
});

test("quote: what cannot be had is refused with the reason, and nothing is signed for it", async () => {
  const app = makeApp();
  const token = await app.connect();
  const ask = async (over: Record<string, unknown>) => (await app.bizplug.call("POST", "/v1/quote", { token, body: { ...TOUR, ...over } })).json;
  const closed = await ask({ date: "2027-03-08", start: "2027-03-08T08:30:00Z" });
  assert.deepEqual([closed.state, closed.reason, closed.offer], ["unavailable", "closed", undefined], "Monday");
  assert.equal((await ask({ start: "2027-03-05T09:00:00Z" })).reason, "closed", "no such start time");
  assert.equal((await ask({ tickets: [{ category: "999", quantity: 1 }] })).reason, "unknown_category", "another product's option");
  assert.equal((await ask({ extras: [{ id: "9", quantity: 1 }] })).reason, "unknown_extra", "Rezdy's extras are not offered");
  assert.equal((await ask({ tickets: [{ category: "101", quantity: 13 }] })).reason, "too_many_tickets");
  assert.equal((await ask({ tickets: [{ category: "102", quantity: 7 }] })).reason, "too_many_tickets", "the option's own maximum");
  assert.equal((await ask({ product: "PFEE01" })).reason, "unknown_product", "a fee on top: not offered");
  assert.equal((await ask({ start: "2027-03-05T13:00:00Z" })).reason, "sold_out");
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...TOUR, start: undefined } })).status, 400, "a start is needed");
  soldElsewhere(app, "2027-03-05 09:30:00", 10);
  assert.deepEqual(await ask({}), { state: "unavailable", reason: "not_enough_places", remaining: 2, alternatives: [] });
  // A family ticket takes four seats: two of them do not fit in the kayak's eight... but do exactly.
  const kayak = await quoteFor(app, token, { product: "PKAYAK", date: "2027-03-03", start: "2027-03-03T17:00:00Z", tickets: [{ category: "201", quantity: 2 }] });
  assert.deepEqual([kayak.offer.price.total, kayak.offer.booking.methods], [24000, ["host_confirms"]]);
  const over = await app.bizplug.call("POST", "/v1/quote", { token, body: { product: "PKAYAK", date: "2027-03-03", start: "2027-03-03T17:00:00Z", tickets: [{ category: "201", quantity: 2 }, { category: "202", quantity: 1 }] } });
  assert.deepEqual([over.json.reason, over.json.remaining], ["not_enough_places", 8]);
});

test("quote: Rezdy's refusal is the reason; a total that is not the lines' sum is unknown, never signed", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.system.fail(200, (c) => c.path === "/bookings/quote", 1, false, { requestStatus: { success: false, error: { errorCode: "21", errorMessage: "Not enough seats available" } } });
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: TOUR })).json.reason, "not_enough_places");
  app.system.fail(200, (c) => c.path === "/bookings/quote", 1, false, { requestStatus: { success: true }, booking: { totalAmount: 243.5, totalCurrency: "EUR", items: [] } });
  const unknown = await app.bizplug.call("POST", "/v1/quote", { token, body: TOUR });
  assert.deepEqual([unknown.json.state, unknown.json.offer], ["unknown", undefined]);
  app.system.fail(200, (c) => c.path === "/bookings/quote", 1, false, { requestStatus: { success: false, error: { errorCode: "3", errorMessage: "Business rule" } } });
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: TOUR })).json.state, "unknown");
});

test("book instant: one offer makes one booking in Rezdy, however often it is sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json.state, first.json.reference], ["confirmed", "R000100"]);
  const [again, twice] = await Promise.all([1, 2].map(() => app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })));
  assert.deepEqual([again.json, twice.json], [first.json, first.json]);
  const sent = app.system.calls.filter((c) => c.method === "POST" && c.path === "/bookings");
  assert.equal(sent.length, 1);
  const ref = sent[0].body!.resellerReference as string;
  assert.ok(ref.length <= 30 && ref.startsWith("BIZPLUG-"));
  assert.deepEqual({ ...sent[0].body, resellerReference: undefined }, {
    items: [{ productCode: "PCAPRI", startTimeLocal: "2027-03-05 09:30:00", quantities: [{ optionLabel: "Adult", value: 2 }, { optionLabel: "Child", value: 1 }] }],
    customer: { firstName: "Ana Maria", lastName: "Silva", email: "ana@example.com", phone: "+39 333 1234567" }, comments: "One of us is vegetarian.", resellerReference: undefined,
  });
  assert.equal(app.system.bookings.get("R000100").totalDue, 240, "no payment recorded: the business takes it");
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json, { id: first.json.id, state: "confirmed", reference: "R000100", product: "PCAPRI", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: 3, updated_at: "2027-03-01T12:00:00Z" });
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).status, 400, "not a method this offer allows");
});

test("book host_confirms: a product the business confirms becomes a pending request", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token, { product: "PKAYAK", date: "2027-03-03", start: "2027-03-03T17:00:00Z", tickets: [{ category: "202", quantity: 2 }] });
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual(Object.keys(r.json).sort(), ["id", "state"]);
  assert.equal(r.json.state, "requested", r.text);
  assert.equal((await app.bizplug.call("GET", `/v1/book/${r.json.id}`, { token })).json.state, "requested");
});

test("book: a booking whose answer was lost is found by its reseller reference, never made twice", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  app.system.fail(0, (c) => c.method === "POST" && c.path === "/bookings", 1, true);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })).status, 503);
  assert.equal(app.system.bookings.size, 1, "Rezdy made it");
  app.time.advance(2 * 60_000 + 1000);
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") });
  assert.deepEqual([r.json.state, r.json.reference], ["confirmed", "R000100"]);
  assert.equal(app.system.bookings.size, 1);
});

test("book: only an offer this adapter signed for this connection, still valid and for the same tickets", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400, JSON.stringify(body).slice(0, 80));
  await refused(q.body("instant"), other);
  await refused({ ...q.body("instant"), tickets: [{ category: "101", quantity: 3 }] });
  await refused({ ...q.body("instant"), offer: `${q.jws.slice(0, -3)}AAA` });
  await refused({ ...q.body("instant"), customer: { name: "Ana" } });
  app.time.advance(16 * 60_000);
  await refused(q.body("instant"));
  assert.equal(app.system.calls.filter((c) => c.path === "/bookings").length, 0);
});

test("book: seats taken or a price changed since the quote answer 409, nothing is booked and nothing stays claimed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  soldElsewhere(app, "2027-03-05 09:30:00", 11);
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  assert.equal(app.system.bookings.size, 0);
  soldElsewhere(app, "2027-03-05 09:30:00", 0);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })).json.state, "confirmed");
});

test("partner_link: the customer is sent through a link only this adapter can make, to the business's own page", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "https://amalfiboats.example/book" });
  const q = await quoteFor(app, token);
  assert.deepEqual(q.offer.booking.methods, ["instant", "partner_link"]);
  const link = q.offer.booking.direct_booking_url as string;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice("https://rezdy.adapter.example".length));
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://amalfiboats.example/book?product=PCAPRI&date=2027-03-05&time=09%3A30&tickets=3"]);
  assert.equal(app.system.calls.filter((c) => c.path === "/bookings").length, 0, "nothing is booked here");
});

test("cancel: before the product's cancellation policy, twice the same; inside it 409; another connection's id 404", async () => {
  const app = makeApp();
  const token = await app.connect();
  const id = (await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("instant") })).json.id;
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${id}`, { token: await app.connect() })).status, 404);
  const done = await app.bizplug.call("DELETE", `/v1/book/${id}`, { token });
  assert.deepEqual(done.json, { state: "cancelled" });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/book/${id}`, { token })).json, done.json);
  assert.equal((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json.state, "cancelled");
  assert.equal(app.system.calls.filter((c) => c.method === "DELETE").length, 1, "an order already cancelled is not sent again");

  const late = (await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token, { ...TOUR, date: "2027-03-02", start: "2027-03-02T08:30:00Z" })).body("instant") })).json.id;
  const r = await app.bizplug.call("DELETE", `/v1/book/${late}`, { token });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"], "less than a day before the start");
  assert.equal(app.system.calls.filter((c) => c.method === "DELETE").length, 1);
});

test("Rezdy's trouble is a 503 or a 401, never a guess; its rate limit (406) too; disconnect ends the token", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.system.fail(0, (c) => c.path === "/availability");
  let r = await app.bizplug.call("GET", "/v1/availability?product=PCAPRI&from=2027-03-02", { token });
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
  app.system.fail(406, (c) => c.path === "/availability");
  r = await app.bizplug.call("GET", "/v1/availability?product=PCAPRI&from=2027-03-02", { token });
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
  assert.match(r.json.error.message, /rate limit/);
  app.system.fail(200, (c) => c.path === "/availability", 1, false, "<html>Maintenance</html>");
  r = await app.bizplug.call("GET", "/v1/availability?product=PCAPRI&from=2027-03-02", { token });
  assert.equal(r.status, 503);
  assert.ok(!r.text.includes("Maintenance"));
  app.system.revoke(KEY);
  app.time.advance(61_000);
  r = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /connect again/);
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token })).status, 401);
});

test("no database: another instance with the same two secrets books an offer and reads a booking it never saw", async () => {
  const shared = secrets();
  const system = fakeRezdy({ now: () => a.time.now() });
  const a: App = makeApp({ env: shared, system });
  const b = makeApp({ env: shared, system, store: a.store, time: a.time });
  const token = await a.connect();
  const booked = await b.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(a, token)).body("instant") });
  assert.equal(booked.json.state, "confirmed", booked.text);
  assert.equal((await a.bizplug.call("GET", `/v1/book/${booked.json.id}`, { token })).json.state, "confirmed");
  assert.equal((await makeApp({ system }).bizplug.call("GET", "/v1/status", { token })).status, 401, "other secrets: nobody's token");
});

test("config and helpers: Rezdy's production address by default, https only; one reference per offer; names split at the last space", () => {
  const base = { ADAPTER_BASE_URL: "https://rezdy.adapter.example", ...secrets() };
  assert.equal(loadConfig(base).api, API);
  assert.equal(loadConfig({ ...base, REZDY_API_BASE: "https://api.rezdy-staging.com/v1/" }).api, "https://api.rezdy-staging.com/v1");
  assert.throws(() => loadConfig({ ...base, REZDY_API_BASE: "http://api.rezdy.com/v1" }), /https/);
  const ref = referenceOf("conn", "offer");
  assert.ok(ref.length <= 30);
  assert.equal(referenceOf("conn", "offer"), ref);
  assert.notEqual(referenceOf("conn2", "offer"), ref);
  assert.deepEqual(splitName("Ana Maria Silva"), { firstName: "Ana Maria", lastName: "Silva" });
  assert.deepEqual(splitName("Cher"), { firstName: "Cher" });
  assert.equal(NOW, Date.parse("2027-03-01T12:00:00Z"));
});
