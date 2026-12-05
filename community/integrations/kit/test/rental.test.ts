/** rental/1 (DRAFT) in the kit: what BizPlug asks, range arithmetic, local time, signed rental offers, the routes around a small adapter written here, and the contract's files. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  AdapterError, billableUnits, cheapestRate, createCaller, createKit, createRentalApp, freeWindows, json, loadKitConfig, localDateTime, MemoryKv, overlaps, placeOnce,
  readCustomer, readRentalAvailability, readRentalMethod, readRentalRequest, rentalOffers, rentalRequest, RENTAL_METHODS, unknownRental, validTimeZone, zonedTime,
} from "../src/index.ts";
import { bizplugKey, clock, env, NOW } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const H = 3_600_000;
const at = (s: string) => Date.parse(s);

test("a rental: a resource, a [start, end) range in whole UTC minutes, a quantity, extras sorted, locations", () => {
  const r = readRentalRequest({ resource: "c1", start: "2027-03-05T09:00:00.000Z", end: "2027-03-08T09:00:00Z", extras: [{ id: "seat", quantity: 2 }, { id: "gps" }], location: "ams" }, NOW);
  assert.deepEqual(rentalRequest(r), { resource: "c1", start: "2027-03-05T09:00:00Z", end: "2027-03-08T09:00:00Z", quantity: 1, extras: [{ id: "gps", quantity: 1 }, { id: "seat", quantity: 2 }], location: "ams" });
  assert.equal(r.minutes, 3 * 24 * 60);
  const ok = { resource: "c1", start: "2027-03-05T09:00:00Z", end: "2027-03-05T11:00:00Z" };
  for (const [over, part] of [
    [{ resource: undefined }, "resource is required"],
    [{ resource: "a b" }, "resource must be"],
    [{ start: "2027-03-05 09:00" }, "start must be"],
    [{ end: "2027-03-05T11:00:00+01:00" }, "end must be"],
    [{ start: "2027-03-05T09:00:30Z" }, "whole minutes"],
    [{ end: "2027-03-05T09:00:00Z" }, "end must be after start"],
    [{ end: "2027-06-10T09:00:00Z" }, "more than 92 days"],
    [{ start: "2027-03-01T11:00:00Z" }, "start has passed"],
    [{ start: "2028-05-01T09:00:00Z", end: "2028-05-02T09:00:00Z" }, "400 days ahead"],
    [{ quantity: 0 }, "quantity"],
    [{ quantity: 51 }, "quantity"],
    [{ extras: [{ id: "gps" }, { id: "gps" }] }, "twice"],
    [{ extras: [{ quantity: 1 }] }, "extras[0].id"],
    [{ extras: "gps" }, "extras must be"],
    [{ return_location: "x y" }, "return_location"],
  ] as const)
    assert.throws(() => readRentalRequest({ ...ok, ...over } as Record<string, unknown>, NOW), says(part), JSON.stringify(over));
  assert.equal(readRentalRequest({ ...ok, start: "2027-03-01T11:57:00Z" }, NOW).start, "2027-03-01T11:57:00Z", "a few minutes ago is still now");
});

test("availability: a window of at most 31 days that has not ended, about one resource or all", () => {
  const ask = (q: string) => readRentalAvailability(new URL(`https://adapter.example/v1/availability?${q}`), NOW);
  assert.deepEqual(ask("start=2027-03-05T08:00:00Z&end=2027-03-05T17:00:00Z&resource=room-3"), { start: "2027-03-05T08:00:00Z", end: "2027-03-05T17:00:00Z", startMs: at("2027-03-05T08:00:00Z"), endMs: at("2027-03-05T17:00:00Z"), resource: "room-3", quantity: 1 });
  assert.equal(ask("start=2027-03-01T00:00:00Z&end=2027-03-02T00:00:00Z&quantity=4").quantity, 4, "a window that started today is fine");
  for (const [q, part] of [["end=2027-03-05T17:00:00Z", "start must be"], ["start=2027-02-27T00:00:00Z&end=2027-02-28T00:00:00Z", "end has passed"], ["start=2027-03-01T00:00:00Z&end=2027-04-05T00:00:00Z", "31 days"], ["start=2027-03-05T08:00:00Z&end=2027-03-05T17:00:00Z&location=a%20b", "location"], ["start=2027-03-05T08:00:00Z&end=2027-03-05T17:00:00Z&quantity=x", "quantity"]])
    assert.throws(() => ask(q), says(part), q);
});

test("half-open ranges: back to back is no overlap; free windows around bookings", () => {
  assert.equal(overlaps(0, 10, 10, 20), false);
  assert.equal(overlaps(0, 11, 10, 20), true);
  assert.equal(overlaps(5, 6, 0, 20), true);
  const day = [at("2027-03-05T08:00:00Z"), at("2027-03-05T17:00:00Z")] as const;
  const busy: [number, number][] = [[at("2027-03-05T12:00:00Z"), at("2027-03-05T13:00:00Z")], [at("2027-03-05T10:00:00Z"), at("2027-03-05T12:30:00Z")], [at("2027-03-05T16:30:00Z"), at("2027-03-05T20:00:00Z")], [at("2027-03-04T00:00:00Z"), at("2027-03-05T08:00:00Z")]];
  assert.deepEqual(freeWindows(day[0], day[1], busy).map(([s, e]) => [new Date(s).toISOString().slice(11, 16), new Date(e).toISOString().slice(11, 16)]), [["08:00", "10:00"], ["13:00", "16:30"]]);
  assert.deepEqual(freeWindows(day[0], day[1], busy, 3 * H).length, 1, "a window shorter than the minimum rental is no window");
  assert.deepEqual(freeWindows(day[0], day[1], []), [[day[0], day[1]]]);
});

test("billing: every started unit counts; the cheapest single rate wins", () => {
  assert.deepEqual([billableUnits(90 * 60_000, "hour"), billableUnits(25 * H, "day"), billableUnits(24 * H, "day"), billableUnits(8 * 24 * H, "week"), billableUnits(1, "day")], [2, 2, 1, 2, 1]);
  const rates = [{ unit: "hour" as const, price: 600 }, { unit: "day" as const, price: 3000 }, { unit: "week" as const, price: 12000 }];
  assert.deepEqual(cheapestRate(rates, 3 * H), { unit: "hour", units: 3, unit_price: 600, total: 1800 });
  assert.deepEqual(cheapestRate(rates, 6 * H), { unit: "day", units: 1, unit_price: 3000, total: 3000 });
  assert.deepEqual(cheapestRate(rates, 5 * 24 * H), { unit: "week", units: 1, unit_price: 12000, total: 12000 });
  assert.equal(cheapestRate([], H), null);
  assert.equal(cheapestRate([{ unit: "day", price: 12.5 }], H), null, "no price that is not a whole number of minor units");
});

test("local time: an IANA zone, across a change of offset", () => {
  assert.equal(validTimeZone("Europe/Amsterdam"), true);
  assert.equal(validTimeZone("Mars/Olympus"), false);
  assert.equal(validTimeZone("+01:00"), false);
  // Amsterdam changes from +01:00 to +02:00 on 2027-03-28 at 02:00.
  assert.equal(localDateTime(at("2027-03-27T09:00:00Z"), "Europe/Amsterdam"), "2027-03-27T10:00");
  assert.equal(localDateTime(at("2027-03-29T09:00:00Z"), "Europe/Amsterdam"), "2027-03-29T11:00");
  assert.equal(zonedTime("2027-03-27T10:00", "Europe/Amsterdam"), at("2027-03-27T09:00:00Z"));
  assert.equal(zonedTime("2027-03-29T10:00", "Europe/Amsterdam"), at("2027-03-29T08:00:00Z"));
  assert.equal(zonedTime("2027-03-28T02:30", "Europe/Amsterdam"), at("2027-03-28T01:30:00Z"), "in the gap: an hour later, 03:30 local");
  assert.equal(zonedTime("2027-03-12T09:00", "Asia/Dubai"), at("2027-03-12T05:00:00Z"));
  assert.ok(Number.isNaN(zonedTime("2027-03-12 09:00", "UTC")));
});

test("methods: the three of rental/1, and only those the adapter takes", () => {
  assert.deepEqual([...RENTAL_METHODS], ["host_confirms", "instant", "partner_link"]);
  assert.equal(readRentalMethod({ method: "instant" }, ["host_confirms", "instant"]), "instant");
  assert.throws(() => readRentalMethod({ method: "bizplug_checkout" }, ["host_confirms"]), says("method must be"));
  assert.throws(() => readRentalMethod({ method: "instant" }, ["host_confirms"]), says("does not take rentals by instant"));
  assert.equal(unknownRental().code, "not_found");
});

test("rental/1 routes: signature on every call, a signed rental offer, one offer makes one booking, state, cancel", async () => {
  const time = clock();
  // Reads let through for other contracts: rental/1 still signs every call.
  const cfg = loadKitConfig(env({ REQUIRE_SIGNED_READS: "false" }), { id: "hire-test", tokenPrefix: "hir" });
  const kit = createKit<{ shop: string }>(cfg, { store: new MemoryKv(time.now), now: time.now });
  const offers = rentalOffers(kit);
  const bookings = new Map<string, string>();
  let made = 0;
  const handle = createRentalApp(kit, {
    connect: async () => json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), shop: "h" }), label: "Hire" }),
    status: async () => json(200, { ok: true, label: "Hire", resources: 1, billing: { state: "free" } }),
    locations: async () => json(200, { locations: [{ id: "main", name: "Main", timezone: "Europe/Amsterdam", currency: "EUR" }], methods: ["host_confirms"] }),
    resources: async () => json(200, { currency: "EUR", minor_unit: true, prices_include_tax: true, resources: [] }),
    availability: async (_c, url) => {
      const a = readRentalAvailability(url, time.now());
      return json(200, { start: a.start, end: a.end, quantity: a.quantity, results: [{ resource: "bike", available: true }] });
    },
    quote: async (conn, body) => {
      const r = rentalRequest(readRentalRequest(body, time.now()));
      return json(200, { state: "quoteable", offer: offers.sign({ ...offers.draft(conn, r, { keep: "bike-1" }), availability: { available: true }, price: { currency: "EUR", minor_unit: true, exact: true, total: 2500 } }) });
    },
    book: async (conn, body) => {
      const method = readRentalMethod(body, ["host_confirms"]);
      const { offer, key, kept } = offers.read<string>(conn, body.offer);
      if (!offers.same(offer, rentalRequest(readRentalRequest(body, time.now())))) throw new AdapterError("invalid_request", "Not the rental offered.");
      readCustomer(body);
      return json(200, await placeOnce(kit.store, { key, method, expired: offers.expired(offer), work: async () => {
        const id = kit.refs.mint(conn, "rental", [`${kept}-${++made}`]);
        bookings.set(id, "requested");
        return { state: "requested", id };
      } }));
    },
    bookingState: async (_c, id) => {
      if (!bookings.has(id)) throw unknownRental();
      return json(200, { id, state: bookings.get(id) });
    },
    cancel: async (_c, id) => {
      if (!bookings.has(id)) throw unknownRental();
      bookings.set(id, "cancelled");
      return json(200, { state: "cancelled" });
    },
  });
  const bizplug = createCaller({ baseUrl: "https://adapter.example", listing: "hire-test", key: bizplugKey, kid: "bizplug-test", handle, now: time.now });
  assert.equal((await bizplug.browse("/")).json.contract, "rental/1");
  const token = (await bizplug.call("POST", "/v1/connect", { body: { fields: {} } })).json.connection_token;
  for (const path of ["/v1/status", "/v1/locations", "/v1/resources", "/v1/availability?start=2027-03-05T08:00:00Z&end=2027-03-05T17:00:00Z"]) {
    assert.equal((await bizplug.call("GET", path, { token, signature: false })).status, 401, `${path} unsigned`);
    assert.equal((await bizplug.call("GET", path, { token })).status, 200, path);
  }
  const rental = { resource: "bike", start: "2027-03-05T08:00:00Z", end: "2027-03-05T17:00:00Z", extras: [{ id: "lock" }] };
  const quote = await bizplug.call("POST", "/v1/quote", { token, body: rental });
  const offer = quote.json.offer;
  assert.deepEqual([offer.kind, offer.offer.kind, offer.offer.contract, offer.offer.node_id], ["signed_rental_offer", "rental_offer", "rental/1", "hire-test"]);
  assert.deepEqual(offer.offer.request, { resource: "bike", start: "2027-03-05T08:00:00Z", end: "2027-03-05T17:00:00Z", quantity: 1, extras: [{ id: "lock", quantity: 1 }] });
  assert.ok(Date.parse(offer.offer.valid_until) - Date.parse(offer.offer.generated_at) <= 15 * 60_000);
  const body = { method: "host_confirms", offer: offer.signature.jws, ...rental, customer: { name: "Ana", email: "ana@example.com" } };
  const first = await bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(first.json.state, "requested", first.text);
  assert.deepEqual((await bizplug.call("POST", "/v1/book", { token, body })).json, first.json);
  assert.equal(made, 1, "one offer, one booking");
  assert.equal((await bizplug.call("POST", "/v1/book", { token, body: { ...body, end: "2027-03-05T18:00:00Z" } })).status, 400, "another range than offered");
  assert.equal((await bizplug.call("POST", "/v1/book", { token, body: { ...body, method: "instant" } })).status, 400);
  assert.equal((await bizplug.call("POST", "/v1/book", { token, body, signature: false })).status, 401);
  assert.equal((await bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json.state, "requested");
  assert.deepEqual((await bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).json, { state: "cancelled" });
  assert.equal((await bizplug.call("GET", "/v1/book/nope", { token })).status, 404);
  assert.equal((await bizplug.call("GET", "/v1/menu", { token })).json.error.message, "Not a rental/1 call.");

  // An offer that ran out books nothing.
  time.advance(10 * 60_000 + 1);
  const late = await bizplug.call("POST", "/v1/quote", { token, body: { ...rental, start: "2027-03-06T08:00:00Z", end: "2027-03-06T10:00:00Z" } });
  time.advance(10 * 60_000 + 1);
  const expired = await bizplug.call("POST", "/v1/book", { token, body: { ...body, offer: late.json.offer.signature.jws, start: "2027-03-06T08:00:00Z", end: "2027-03-06T10:00:00Z" } });
  assert.match(expired.json.error.message, /expired/);
});

test("rental-1: a DRAFT OpenAPI file whose every reference resolves and whose paths are the kit's routes; its page names them", () => {
  const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");
  const routes = ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/locations", "/v1/resources", "/v1/availability", "/v1/quote", "/v1/book", "/v1/book/{id}"];
  const spec = JSON.parse(read("rental-1.openapi.json"));
  assert.equal(spec.openapi, "3.1.0");
  assert.match(spec.info.title, /\(DRAFT\)$/);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...routes].sort());
  const refs = JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [];
  for (const r of new Set(refs)) {
    const [, , kind, key] = JSON.parse(r).split("/");
    assert.ok(spec.components[kind]?.[key], `${r} resolves`);
  }
  const page = read("rental-1.md");
  assert.match(page, /DRAFT/);
  for (const route of routes) assert.ok(page.includes(route), `rental-1.md names ${route}`);
});
