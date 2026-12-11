/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for a host's booking
 * system (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { bookingPage } from "../src/app.ts";
import { reservedStays } from "../src/client.ts";
import { API, BASE, KEY, NOW, STAY, fakeHost, makeApp } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test("connect: the key is checked by reading the homes, and the token carries the connection, never the key", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_base: API, api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Own booking system: 2 homes, 2 left out");
  const token = r.json.connection_token as string;
  assert.match(token, /^dap_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY) && !token.includes("casa-azul"), "the address and key travel sealed");

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.host.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Own booking system: 2 homes, 2 left out", units: 2, billing: { state: "free" } });
  assert.equal(app.host.calls.length, asked);

  for (const fields of [
    {},
    { api_base: API },
    { api_base: API, api_key: "" },
    { api_base: API, api_key: "wrong-key" },
    { api_base: API, api_key: "bad key" },
    { api_key: KEY },
    { api_base: "http://api.casa-azul.example/api", api_key: KEY },
    { api_base: "https://user:pw@api.casa-azul.example/api", api_key: KEY },
    { api_base: "https://api.casa-azul.example/api?x=1", api_key: KEY },
    { api_base: "https://elsewhere.example/api", api_key: KEY },
    { api_base: API, api_key: KEY, currency: "dollars" },
    { api_base: API, api_key: KEY, property_ids: "1, villa" },
    { api_base: API, api_key: KEY, property_ids: "1, 999" },
    { api_base: API, api_key: KEY, property_ids: "1, 41" },
  ]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
  // Naming the homes connects only those.
  const one = await app.connect({ property_ids: "30" });
  assert.deepEqual((await app.bizplug.call("GET", "/v1/units", { token: one })).json.units.map((u: { id: string }) => u.id), ["30"]);
});

test("units: each home as stay/1 offers it, text as plain text, photos in their order, https only", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/units", { token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.units[0], {
    id: "1",
    name: "Villa Azul",
    max_guests: 16,
    bedrooms: 4,
    bathrooms: 4,
    description: "Villa Azul by Casa Azul & the sea .",
    photos: ["https://img.casa-azul.example/1-1/public", "https://img.casa-azul.example/1-2/public"],
    url: "https://casa-azul.example/homes/villa-azul/",
  });
  assert.deepEqual(r.json.units.map((u: { id: string }) => u.id), ["1", "30"], "the inactive home and the one without a guest count are left out");
  // The key travels only to the API, in its query.
  for (const c of app.host.calls.filter((c) => !c.path.includes("/ecbo/"))) assert.equal(c.query.get("apikey"), KEY);
});

test("calendar: a reserved night is closed whatever its rate; prices in cents, with the minimum stay", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=1&from=2027-04-19&to=2027-04-24", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, {
    unit: "1",
    currency: "USD",
    minor_unit: true,
    days: [
      { date: "2027-04-19", available: true, price: 30000, min_nights: 3 },
      { date: "2027-04-20", available: false, min_nights: 3 },
      { date: "2027-04-21", available: false, min_nights: 3 },
      { date: "2027-04-22", available: false, min_nights: 3 },
      { date: "2027-04-23", available: true, price: 30000, min_nights: 3 },
      { date: "2027-04-24", available: true, price: 36000, min_nights: 3 },
    ],
  });
  assert.equal(app.host.to("/ecbo/1")[0].query.get("apikey"), null, "the public feed is read without the key");
  const unknown = await app.bizplug.call("GET", "/v1/calendar?unit=41&from=2027-04-19&to=2027-04-24", { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
});

test("quote: the website's own total, signed, with its parts only when they add up to it", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, booking, ...rest } = q.offer;
  // 3 nights at 300 = 900, cleaning 440, taxes 13% of 1,340 = 174.20: 1,514.20.
  assert.deepEqual(rest, {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: "direct-api.adapter.example",
    node_id: "direct-api",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 6, unit: "1", adults: 4, children: 2 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "1", name: "Villa Azul" },
    rules: { pets: false },
    availability: { available: true },
    price: {
      currency: "USD",
      agent_total: 151420,
      minor_unit: true,
      exact: true,
      adjustments: [
        { label: "Cleaning fee", amount: 44000 },
        { label: "State tax", amount: 8040 },
        { label: "County tax", amount: 1340 },
        { label: "Tourist tax", amount: 8040 },
      ],
    },
  });
  assert.deepEqual(booking.checkout, ["partner_link"]);
  assert.ok((booking.direct_booking_url as string).startsWith(`${BASE}/go/`));
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));

  // A week gets the weekly discount, as the website gives it.
  const week = await quoteFor(app, token, { ...STAY, check_in: "2027-05-03", check_out: "2027-05-10" });
  assert.deepEqual(week.offer.price.adjustments[0], { label: "Weekly discount", amount: -21600 });
  const sum = week.offer.price.adjustments.reduce((s: number, a: { amount: number }) => s + a.amount, 0);
  // Six nights at 300 and a Saturday at 360: 2,160.
  assert.equal(216000 + sum, week.offer.price.agent_total, "rent and its parts make the signed total");
});

test("quote: a stay the website will not take is signed unavailable with its reason; anything unclear is unknown", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable", JSON.stringify(q.answer));
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  assert.equal(await reason({ ...STAY, adults: 15, children: 2 }), "too_many_guests");
  assert.equal(await reason({ ...STAY, check_in: "2027-04-21", check_out: "2027-04-25" }), "dates_unavailable");
  assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
  assert.equal(app.host.to("/quote").length, 1, "only the short stay needed the Quote API to say no");

  const answering = (status: number, body: unknown) => makeApp({ host: fakeHost({ now: () => NOW, on: (c) => (c.path.endsWith("/quote") ? Response.json(body, { status }) : undefined) }) });
  const cases: [number, unknown][] = [
    [400, { schema: 1, status: "error", error: "invalid_request", message: "Choose valid travel dates." }],
    [404, { schema: 1, status: "error", error: "property_not_found", message: "..." }],
    [200, { schema: 1, status: "quoted", propertyId: 30, checkIn: STAY.check_in, checkOut: STAY.check_out, currency: "USD", baseRent: 900, discount: null, cleaningFee: 440, taxes: { total: 0 }, total: 1340 }],
    [200, { schema: 1, status: "quoted", propertyId: 1, checkIn: STAY.check_in, checkOut: STAY.check_out, currency: "EUR", baseRent: 900, discount: null, cleaningFee: 440, taxes: { total: 0 }, total: 1340 }],
    [200, { schema: 1, status: "quoted", propertyId: 1, checkIn: STAY.check_in, checkOut: STAY.check_out, currency: "USD", baseRent: 900, discount: null, cleaningFee: 440, taxes: { total: 0 }, total: 1340.005 }],
  ];
  for (const [status, body] of cases) {
    const other = answering(status, body);
    const q = await other.bizplug.call("POST", "/v1/quote", { token: await other.connect(), body: STAY });
    assert.equal(q.json.state, "unknown", JSON.stringify(body));
    assert.equal(q.json.offer, undefined);
  }
  // A quote whose parts do not add up is still signed at its total, without the parts.
  const odd = answering(200, { schema: 1, status: "quoted", propertyId: 1, checkIn: STAY.check_in, checkOut: STAY.check_out, currency: "USD", baseRent: 900, discount: null, cleaningFee: 440, taxes: { state: 10, total: 10 }, total: 1400 });
  const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
  assert.equal(q.json.state, "quoteable");
  assert.deepEqual(q.json.offer.offer.price, { currency: "USD", agent_total: 140000, minor_unit: true, exact: true });
  // Garbage is never quoted.
  const garbage = makeApp({ host: fakeHost({ now: () => NOW, on: (c) => (c.path.endsWith("/quote") ? new Response("<html>oops</html>") : undefined) }) });
  const g = await garbage.bizplug.call("POST", "/v1/quote", { token: await garbage.connect(), body: STAY });
  assert.deepEqual([g.status, g.json.error.code], [503, "upstream_unavailable"]);
});

test("partner_link: the guest is sent through a link only this adapter can make, to the home's page with the stay filled in", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const link = q.offer.booking.direct_booking_url as string;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(
    go.headers.get("location"),
    "https://casa-azul.example/homes/villa-azul/?wpbs-start-month=4&wpbs-start-year=2027&wpbs-selection-start=2027-04-12&wpbs-selection-end=2027-04-15&guests=6",
  );
  // Nothing else books: the host takes bookings and payment on its own website.
  const other = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual([other.status, other.json.error.code], [400, "invalid_request"]);
  // A quote ends after ten minutes.
  app.time.advance(11 * 60_000);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).status, 400);
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404, "the link ends with the connection");
});

test("a key the system stops accepting is a 401 BizPlug shows the host; a slow or broken API is a 503", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.host.revoke(KEY);
  app.time.advance(11 * 60_000);
  const units = await app.bizplug.call("GET", "/v1/units", { token });
  assert.deepEqual([units.status, units.json.error.code], [401, "unauthorized"]);

  const down = makeApp({ host: fakeHost({ now: () => NOW, on: (c) => (c.path.includes("/rates") ? new Response("down", { status: 502 }) : undefined) }) });
  const cal = await down.bizplug.call("GET", "/v1/calendar?unit=1&from=2027-04-19&to=2027-04-24", { token: await down.connect() });
  assert.deepEqual([cal.status, cal.json.error.code], [503, "upstream_unavailable"]);
});

test("a read that fails once is asked again; at most eight calls reach the API at once", async () => {
  let failures = 1;
  let inFlight = 0;
  let most = 0;
  const flaky = fakeHost({
    now: () => NOW,
    on: async (c) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (c.path.includes("/rates") && failures-- > 0) return new Response("busy", { status: 503 });
      return undefined;
    },
  });
  const app = makeApp({ host: flaky });
  const token = await app.connect();
  const cal = await app.bizplug.call("GET", "/v1/calendar?unit=1&from=2027-04-19&to=2027-04-24", { token });
  assert.equal(cal.status, 200, cal.text);
  assert.equal(app.host.to("/rates").length, 2, "the failed read was asked once more");
  const many = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "1" : "30"}&from=2027-05-${String(i + 1).padStart(2, "0")}&to=2027-05-${String(i + 1).padStart(2, "0")}`, { token })));
  assert.ok(many.every((r) => r.status === 200));
  assert.ok(most <= 8, `at most eight at once (saw ${most})`);
});

test("the reserved-dates feed: folded lines, date-times and a missing end are read; anything unreadable fails whole", () => {
  const ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20270420\r\nDTEND;VALUE=DATE:2027\r\n 0423\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART:20270501T150000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  assert.deepEqual(reservedStays(ics), [
    { start: "2027-04-20", end: "2027-04-23" },
    { start: "2027-05-01", end: "2027-05-02" },
  ]);
  assert.throws(() => reservedStays("BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;VALUE=DATE:soon\nEND:VEVENT\nEND:VCALENDAR"));
  assert.throws(() => reservedStays("BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Reserved\nEND:VEVENT\nEND:VCALENDAR"));
});

test("the booking page: the home's page with the WP Booking System date parameters and the guests", () => {
  assert.equal(
    bookingPage("https://casa-azul.example/homes/villa-azul/", { check_in: "2027-02-07", check_out: "2027-02-10", adults: 4, children: 2 }),
    "https://casa-azul.example/homes/villa-azul/?wpbs-start-month=2&wpbs-start-year=2027&wpbs-selection-start=2027-02-07&wpbs-selection-end=2027-02-10&guests=6",
  );
  assert.equal(bookingPage("http://casa-azul.example/homes/villa-azul/", { check_in: "2027-02-07", check_out: "2027-02-10", adults: 1, children: 0 }), null);
});
