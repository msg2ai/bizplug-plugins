/** activity/1 (DRAFT) in the kit: its contract files, what BizPlug asks, local times, signed activity offers, and the routes around a small adapter written here. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ACTIVITY_METHODS, AdapterError, activityOffers, createActivityApp, createCaller, createKit, isTimeZone, json, loadKitConfig, localTime, MemoryKv, placeOnce, readActivityMethod, readActivityRange, readActivityRequest, readCustomer, ticketCount, zonedTime } from "../src/index.ts";
import { bizplugKey, clock, env, NOW } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");
const ROUTES = ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/location", "/v1/products", "/v1/availability", "/v1/quote", "/v1/book", "/v1/book/{id}"];

test("activity-1: a DRAFT OpenAPI file whose every reference resolves and whose paths are the kit's routes", () => {
  const spec = JSON.parse(read("activity-1.openapi.json"));
  assert.equal(spec.openapi, "3.1.0");
  assert.match(spec.info.title, /\(DRAFT\)$/);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...ROUTES].sort());
  const refs = JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [];
  for (const r of new Set(refs)) {
    const [, , kind, key] = JSON.parse(r).split("/");
    assert.ok(spec.components[kind]?.[key], `${r} resolves`);
  }
  assert.deepEqual(spec.components.schemas.Method.enum, [...ACTIVITY_METHODS]);
  const page = read("activity-1.md");
  assert.match(page, /DRAFT/);
  for (const route of ROUTES) assert.ok(page.includes(route), `activity-1.md names ${route}`);
});

const range = (q: string) => readActivityRange(new URL(`https://adapter.example/v1/availability?${q}`), NOW);

test("availability: a product and up to 31 days, none passed nor more than two years ahead", () => {
  assert.deepEqual(range("product=1201&from=2027-03-05&to=2027-03-07"), { product: "1201", from: "2027-03-05", to: "2027-03-07", dates: ["2027-03-05", "2027-03-06", "2027-03-07"] });
  assert.deepEqual(range("product=1201&from=2027-03-05").dates, ["2027-03-05"], "to left out: one day");
  assert.equal(range("product=a&from=2027-02-28&to=2027-03-30").dates.length, 31, "yesterday may be today where the business is");
  for (const [q, part] of [["from=2027-03-05", "product"], ["product=a b&from=2027-03-05", "product"], ["product=1&from=2027-02-27", "has passed"], ["product=1&from=2027-02-30", "from must be"], ["product=1&from=2027-03-05&to=2027-03-04", "before from"], ["product=1&from=2027-03-01&to=2027-04-01", "31 days"], ["product=1&from=2029-03-02", "730 days"]])
    assert.throws(() => range(q), says(part), q);
});

test("a quote's request: normalised (sorted, empty extras left out), checked field by field", () => {
  const r = readActivityRequest({ product: "1201", date: "2027-03-05", start: "2027-03-05T08:30:00.000Z", tickets: [{ category: "child", quantity: 1 }, { category: "adult", quantity: 2 }], extras: [] }, NOW);
  assert.deepEqual(r, { product: "1201", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: [{ category: "adult", quantity: 2 }, { category: "child", quantity: 1 }] });
  assert.equal(ticketCount(r), 3);
  assert.deepEqual(readActivityRequest({ product: "p", date: "2027-03-05", tickets: [{ category: "a", quantity: 1 }], extras: [{ id: "z", quantity: 1 }, { id: "lunch", quantity: 3 }] }, NOW).extras, [{ id: "lunch", quantity: 3 }, { id: "z", quantity: 1 }]);
  assert.equal(readActivityRequest({ product: "p", date: "2027-03-05", start: "2027-03-04T23:30:00Z", tickets: [{ category: "a", quantity: 1 }] }, NOW).start, "2027-03-04T23:30:00Z", "00:30 in Rome is the evening before in UTC");
  const t = [{ category: "a", quantity: 1 }];
  for (const [body, part] of [
    [{ date: "2027-03-05", tickets: t }, "product"],
    [{ product: "p", date: "2027-02-26", tickets: t }, "has passed"],
    [{ product: "p", date: "2027-03-05", start: "2027-03-05 08:30", tickets: t }, "start must be"],
    [{ product: "p", date: "2027-03-05", start: "2027-03-08T08:30:00Z", tickets: t }, "not on date"],
    [{ product: "p", date: "2027-03-01", start: "2027-03-01T10:00:00Z", tickets: t }, "start has passed"],
    [{ product: "p", date: "2027-03-05", tickets: [] }, "at least one"],
    [{ product: "p", date: "2027-03-05", tickets: "2" }, "must be a list"],
    [{ product: "p", date: "2027-03-05", tickets: [{ category: "a", quantity: 0 }] }, "quantity"],
    [{ product: "p", date: "2027-03-05", tickets: [{ category: "a", quantity: 1.5 }] }, "quantity"],
    [{ product: "p", date: "2027-03-05", tickets: [{ category: "a", quantity: 1 }, { category: "a", quantity: 2 }] }, "twice"],
    [{ product: "p", date: "2027-03-05", tickets: [{ category: "a", quantity: 60 }, { category: "b", quantity: 41 }] }, "At most 100"],
    [{ product: "p", date: "2027-03-05", tickets: t, extras: [{ id: "x", quantity: 100 }] }, "quantity"],
  ] as const)
    assert.throws(() => readActivityRequest(body as Record<string, unknown>, NOW), says(part), JSON.stringify(body));
});

test("method: one of activity/1's, and one the offer allows", () => {
  assert.equal(readActivityMethod({ method: "instant" }, ["instant", "host_confirms"]), "instant");
  assert.throws(() => readActivityMethod({ method: "bizplug_checkout" }, ["instant"]), says("method must be"));
  assert.throws(() => readActivityMethod({ method: "partner_link" }, ["instant"]), says("cannot be booked by partner_link"));
});

test("local times: wall-clock start times where the business is, across daylight saving", () => {
  assert.equal(isTimeZone("Europe/Rome"), true);
  assert.equal(isTimeZone("Asia/Dubai"), true);
  assert.equal(isTimeZone("Mars/Olympus"), false);
  assert.equal(isTimeZone("+02:00"), false);
  assert.equal(new Date(zonedTime("2027-03-05", "09:30", "Europe/Rome")).toISOString(), "2027-03-05T08:30:00.000Z");
  assert.equal(new Date(zonedTime("2027-07-05", "09:30:00", "Europe/Rome")).toISOString(), "2027-07-05T07:30:00.000Z", "summer time");
  assert.equal(new Date(zonedTime("2027-07-05", "09:30", "Asia/Dubai")).toISOString(), "2027-07-05T05:30:00.000Z");
  assert.equal(new Date(zonedTime("2027-03-28", "02:30", "Europe/Rome")).toISOString(), "2027-03-28T01:30:00.000Z", "a time the spring change skips: an hour later (03:30 CEST)");
  assert.equal(new Date(zonedTime("2027-10-31", "02:30", "Europe/Rome")).toISOString(), "2027-10-31T00:30:00.000Z", "the hour the autumn change repeats: the first");
  assert.deepEqual(localTime(Date.parse("2027-03-04T23:30:00Z"), "Europe/Rome"), { date: "2027-03-05", time: "00:30" });
  assert.ok(Number.isNaN(zonedTime("2027-02-30", "09:00", "Europe/Rome")));
  assert.ok(Number.isNaN(zonedTime("2027-03-05", "9h", "Europe/Rome")));
});

test("activity/1 routes: products, availability, a signed quote, one offer makes one booking, its state and cancelling", async () => {
  const time = clock();
  const cfg = loadKitConfig(env(), { id: "tours-test", tokenPrefix: "tou" });
  const kit = createKit<{ shop: string }>(cfg, { store: new MemoryKv(time.now), now: time.now });
  const offers = activityOffers(kit);
  let made = 0;
  const handle = createActivityApp(kit, {
    connect: async () => json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), shop: "t" }), label: "Tours" }),
    status: async () => json(200, { ok: true, label: "Tours", items: 1, billing: { state: "free" } }),
    location: async () => json(200, { id: "t", name: "Tours", currency: "EUR", timezone: "Europe/Rome", methods: ["instant"] }),
    products: async () => json(200, { currency: "EUR", minor_unit: true, prices_include_tax: true, products: [{ id: "1201", title: "Capri", timed: true, ticket_categories: [{ id: "adult", name: "Adult", price: 9500 }] }] }),
    availability: async (_conn, url) => {
      const { product, dates } = readActivityRange(url, time.now());
      return json(200, { product, timezone: "Europe/Rome", slots: dates.map((date) => ({ date, start: new Date(zonedTime(date, "09:30", "Europe/Rome")).toISOString().replace(".000", ""), local_time: "09:30", available: true, remaining: 5 })) });
    },
    quote: async (conn, body) => {
      const r = readActivityRequest(body, time.now());
      const total = 9500 * ticketCount(r);
      return json(200, { state: "quoteable", offer: offers.sign({ ...offers.draft(conn, r), availability: { available: true }, lines: [{ category: "adult", name: "Adult", quantity: ticketCount(r), unit_price: 9500, total }], price: { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: total, total }, booking: { methods: ["instant"], payment: "at_business" } }) });
    },
    book: async (conn, body) => {
      const { offer, key } = offers.read(conn, body.offer);
      if (!offers.same(offer, readActivityRequest(body, time.now()))) throw new AdapterError("invalid_request", "Not the tickets quoted.");
      readActivityMethod(body, ["instant"]);
      readCustomer(body);
      return json(200, await placeOnce(kit.store, { key, method: "instant", expired: offers.expired(offer), work: async () => ({ state: "confirmed", id: kit.refs.mint(conn, "activity", [String(++made)]), reference: `T-${made}` }) }));
    },
    bookingState: async (conn, id) => {
      if (!kit.refs.open(conn, "activity", id)) throw new AdapterError("not_found", "No such booking on this connection.");
      return json(200, { id, state: "confirmed" });
    },
  });
  const bizplug = createCaller({ baseUrl: "https://adapter.example", listing: "tours-test", key: bizplugKey, kid: "bizplug-test", handle, now: time.now });
  assert.equal((await bizplug.browse("/")).json.contract, "activity/1");
  const token = (await bizplug.call("POST", "/v1/connect", { body: { fields: {} } })).json.connection_token;
  assert.equal((await bizplug.call("GET", "/v1/products", { token, signature: false })).status, 401, "reads are signed too");
  assert.equal((await bizplug.call("GET", "/v1/products", { token })).json.products[0].id, "1201");
  const avail = await bizplug.call("GET", "/v1/availability?product=1201&from=2027-03-05&to=2027-03-06", { token });
  assert.deepEqual(avail.json.slots.map((s: { start: string }) => s.start), ["2027-03-05T08:30:00Z", "2027-03-06T08:30:00Z"]);
  assert.equal((await bizplug.call("GET", "/v1/availability?product=1201&from=2027-03-05&to=2027-05-05", { token })).status, 400);
  const ask = { product: "1201", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: [{ category: "adult", quantity: 2 }] };
  const quote = await bizplug.call("POST", "/v1/quote", { token, body: ask });
  assert.deepEqual([quote.json.offer.kind, quote.json.offer.offer.kind, quote.json.offer.offer.contract], ["signed_activity_offer", "activity_offer", "activity/1"]);
  assert.deepEqual(quote.json.offer.offer.request, ask);
  const body = { method: "instant", offer: quote.json.offer.signature.jws, ...ask, customer: { name: "Ana", email: "ana@example.com" } };
  const first = await bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(first.json.state, "confirmed");
  assert.deepEqual((await bizplug.call("POST", "/v1/book", { token, body })).json, first.json, "a repeat answers what the first answered");
  assert.equal(made, 1);
  assert.equal((await bizplug.call("POST", "/v1/book", { token, body: { ...body, tickets: [{ category: "adult", quantity: 3 }] } })).status, 400, "other tickets than quoted");
  assert.equal((await bizplug.call("POST", "/v1/book", { token, body, signature: false })).status, 401);
  assert.equal((await bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json.state, "confirmed");
  assert.equal((await bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).status, 404, "no cancel given: not an activity/1 call here");
  // Expired: a new offer, unbooked, after 15 minutes.
  const late = await bizplug.call("POST", "/v1/quote", { token, body: { ...ask, tickets: [{ category: "adult", quantity: 1 }] } });
  time.advance(16 * 60_000);
  const expired = await bizplug.call("POST", "/v1/book", { token, body: { ...body, offer: late.json.offer.signature.jws, tickets: [{ category: "adult", quantity: 1 }] } });
  assert.equal(expired.status, 400);
  assert.match(expired.json.error.message, /expired/);
});
