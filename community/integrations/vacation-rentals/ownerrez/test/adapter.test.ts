/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for OwnerRez
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { authorization } from "../src/ownerrez.ts";
import { stayProblem } from "../src/app.ts";
import { BASE, BOOKING_URL, EMAIL, STAY, STAY_TOTAL, TOKEN, fakeOwnerRez, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const good = { email: EMAIL, token: TOKEN, booking_url: BOOKING_URL };

test("connect: the email and token are checked with OwnerRez, and the connection token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: good } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "OwnerRez: 2 properties in USD");
  const token = r.json.connection_token as string;
  assert.match(token, /^orz_[A-Za-z0-9_-]+$/);
  assert.ok(token.length < 2048 && !token.includes(TOKEN) && !token.includes(EMAIL));
  // One call, as OwnerRez documents it: HTTP Basic with the email and the token, a User-Agent, only known parameters.
  const asked = app.api.to("/v2/properties");
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.fromEntries(asked[0].query), { active: "true", limit: "100" });
  assert.equal(asked[0].headers.authorization, `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`);
  assert.equal(asked[0].headers.authorization, authorization({ kind: "pat", email: EMAIL, token: TOKEN }));
  assert.match(asked[0].headers["user-agent"], /^BizPlug-OwnerRez-Adapter\//);
  assert.equal(asked[0].headers.accept, "application/json");

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const before = app.api.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "OwnerRez: 2 properties in USD", units: 2, billing: { state: "free" } });
  assert.equal(app.api.calls.length, before);

  for (const fields of [
    {},
    { ...good, email: "" },
    { ...good, email: "not-an-email" },
    { ...good, email: "host:x@casa-azul.example" },
    { ...good, token: "" },
    { ...good, token: "pt_wrong-token" },
    { ...good, token: "at_an-oauth-token" },
    { ...good, token: "pt_bad token\n" },
    { ...good, booking_url: "http://casa-azul.example/book" },
    { ...good, booking_url: "https://user:pw@casa-azul.example" },
    { ...good, booking_url: "https://{unit}.example/book" },
    { ...good, property_ids: "310045,abc" },
    { ...good, property_ids: "999" },
    { ...good, property_ids: "310047" },
    { ...good, property_ids: "310048" },
  ]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
    assert.ok(!no.text.includes(TOKEN) && !no.text.includes("invalid, expired"), "neither the token nor OwnerRez's own words");
  }
});

test("connect: only the chosen properties; a currency that cannot be passed on safely is refused", async () => {
  const app = makeApp();
  const token = await app.connect({ property_ids: "310046" });
  assert.deepEqual((await app.bizplug.call("GET", "/v1/units", { token })).json.units.map((u: { id: string }) => u.id), ["310046"]);
  const huf = makeApp({ api: fakeOwnerRez({ currency: "HUF" }) });
  const r = await huf.bizplug.call("POST", "/v1/connect", { body: { fields: good } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /currency/);
});

test("connect: without a booking page, guests go to each property's own public page; with neither, nothing is offered", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "" });
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  const go = await app.bizplug.browse((q.offer.booking.direct_booking_url as string).slice(BASE.length));
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://casa-azul.example/gulf-view-1204"]);

  const none = makeApp({ api: fakeOwnerRez({ publicUrls: false }) });
  const r = await none.bizplug.call("POST", "/v1/connect", { body: { fields: { email: EMAIL, token: TOKEN } } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /booking_url/);
  // With the business's own page, the same account connects.
  assert.equal((await none.bizplug.call("POST", "/v1/connect", { body: { fields: good } })).status, 200);
});

test("properties: pages are followed by next_page_url as OwnerRez gives it, never by offset, and only on its own address", async () => {
  const paged = makeApp({ api: fakeOwnerRez({ pageSize: 1 }) });
  const token = await paged.connect();
  assert.equal((await paged.bizplug.call("GET", "/v1/status", { token })).json.units, 2);
  const asked = paged.api.to("/v2/properties");
  assert.equal(asked.length, 3, "three active properties, one a page");
  assert.ok(asked.every((c) => !c.query.has("offset")));
  assert.deepEqual(asked.map((c) => c.query.get("cursor")), [null, "c1", "c2"]);

  // A next page on another host is not followed: the call carries the token.
  let n = 0;
  const elsewhere = makeApp({
    api: fakeOwnerRez({
      on: (c) => (c.path === "/v2/properties" && n++ === 0 ? Response.json({ items: [{ id: 5, name: "One", external_name: "One", active: true, max_guests: 2, currency_code: "USD", public_url: "https://casa-azul.example/one" }], next_page_url: "https://evil.example/v2/properties?cursor=c1" }) : undefined),
    }),
  });
  assert.equal((await elsewhere.bizplug.call("POST", "/v1/connect", { body: { fields: good } })).json.label, "OwnerRez: 1 property in USD");
  assert.ok(elsewhere.api.calls.every((c) => c.path === "/v2/properties") && elsewhere.api.calls.length === 1);
});

test("a token OwnerRez no longer takes is a 401 for the business, in the adapter's own words", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.api.revoke();
  app.time.advance(61_000);
  const no = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([no.status, no.json.error.code], [401, "unauthorized"]);
  assert.match(no.json.error.message, /connect the account again/);
  assert.ok(!no.text.includes("invalid, expired"));
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: good }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/units")).status, 401, "no token");
});

test("units: the active properties under the name guests see; a snoozed and an inactive one are left out", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: "310045", name: "Gulf View 1204", max_guests: 8, bedrooms: 3, bathrooms: 2, url: "https://casa-azul.example/gulf-view-1204" },
      { id: "310046", name: "Dune cottage", max_guests: 4, bedrooms: 2, bathrooms: 1, url: "https://casa-azul.example/dune-cottage" },
    ],
  });
});

test("calendar: one entry for every day asked about, prices in minor units; only an available night is open", async () => {
  const app = makeApp({ api: fakeOwnerRez({ window: "2027-04-18" }) });
  const token = await app.connect();
  app.api.booked.push({ property: 310045, from: "2027-04-13", to: "2027-04-14" });
  app.api.blocked.add("310045:2027-04-14");
  app.api.arrivalDisallowed.add("310045:2027-04-16");
  app.api.stayDisallowed.add("310045:2027-04-18");
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=310045&from=2027-04-12&to=2027-04-19", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: "310045", currency: "USD", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 18900, min_nights: 2 },
    { date: "2027-04-13", available: false, min_nights: 2 },
    { date: "2027-04-14", available: false, min_nights: 2 },
    { date: "2027-04-15", available: true, price: 18900, min_nights: 2 },
    { date: "2027-04-16", available: true, price: 18900, min_nights: 2, closed_to_arrival: true },
    { date: "2027-04-17", available: true, price: 22680, min_nights: 2 },
    // Available, but its rule forbids any stay.
    { date: "2027-04-18", available: false, min_nights: 2 },
    // Past the booking window: OwnerRez left the night out.
    { date: "2027-04-19", available: false },
  ]);
  assert.deepEqual(Object.fromEntries(app.api.to("/v2/calendar/310045")[0].query), { from: "2027-04-12", to: "2027-04-19" });
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=310045&from=2027-04-01&to=2027-06-02", { token })).status, 400, "63 days");
  for (const unit of ["310047", "310048", "999"]) {
    const unknown = await app.bizplug.call("GET", `/v1/calendar?unit=${unit}&from=2027-04-12&to=2027-04-17`, { token });
    assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"], unit);
  }
});

test("calendar: BizPlug's twenty calendars at once read the account's properties once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.api.to("/v2/properties").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "310045" : "310046"}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.api.to("/v2/properties").length - before, 1);
});

test("quote: OwnerRez's own charges for exactly the stay asked, signed, with a link to the business's page", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, booking, ...rest } = q.offer;
  assert.deepEqual(rest, {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: "ownerrez.adapter.example",
    node_id: "ownerrez",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: "310045", adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "310045", name: "Gulf View 1204" },
    availability: { available: true },
    price: {
      currency: "USD",
      agent_total: STAY_TOTAL,
      minor_unit: true,
      exact: true,
      breakdown: [{ date: "2027-04-12", nightly_rate: 18900 }, { date: "2027-04-13", nightly_rate: 18900 }, { date: "2027-04-14", nightly_rate: 18900 }],
      adjustments: [{ label: "Cleaning fee", amount: 15000 }, { label: "Lodging tax", amount: 8604 }],
    },
    rules: { check_in_time: "16:00", check_out_time: "10:00" },
  });
  assert.deepEqual(booking.checkout, ["partner_link"]);
  assert.ok(booking.direct_booking_url.startsWith(`${BASE}/go/`));
  assert.ok(typeof offer_id === "string" && !offer_id.includes(TOKEN));
  // A test quote: priced by OwnerRez, never saved, so no guest and no quote is made in the account.
  assert.deepEqual(app.api.to("/v2/quotes")[0].body, { property_id: 310045, arrival: "2027-04-12", departure: "2027-04-15", adults: 2, children: 1, test: true });
  assert.equal(app.api.calls.filter((c) => c.path.startsWith("/v2/guests") || c.path.startsWith("/v2/bookings")).length, 0);

  const go = await app.bizplug.browse(booking.direct_booking_url.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://casa-azul.example/book?property=310045&arrival=2027-04-12&departure=2027-04-15&guests=3");

  // A charge of zero has no amount in OwnerRez's answer: it is read as zero and not shown.
  const cottage = await quoteFor(app, token, { ...STAY, unit: "310046" });
  assert.equal(cottage.answer.state, "quoteable");
  assert.deepEqual(cottage.offer.price.adjustments.map((a: { label: string }) => a.label), ["Cleaning fee", "Lodging tax"]);
});

test("quote: a stay the calendar forbids is signed as unavailable, and a price that is not exact is not quoted", async () => {
  const app = makeApp({ api: fakeOwnerRez({ window: "2027-05-31" }) });
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable");
    assert.equal(q.offer.availability.available, false);
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  assert.equal(await reason({ ...STAY, adults: 8, children: 1 }), "too_many_guests");
  assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
  app.api.arrivalDisallowed.add("310045:2027-04-12");
  assert.equal(await reason(STAY), "closed_to_arrival");
  app.api.arrivalDisallowed.clear();
  app.api.departureDisallowed.add("310045:2027-04-15");
  assert.equal(await reason(STAY), "closed_to_departure");
  app.api.departureDisallowed.clear();
  app.api.stayDisallowed.add("310045:2027-04-13");
  assert.equal(await reason(STAY), "dates_unavailable");
  app.api.stayDisallowed.clear();
  app.api.blocked.add("310045:2027-04-13");
  assert.equal(await reason(STAY), "dates_unavailable");
  app.api.blocked.clear();
  app.api.booked.push({ property: 310045, from: "2027-04-14", to: "2027-04-16" });
  assert.equal(await reason(STAY), "dates_unavailable");
  assert.equal(app.api.to("/v2/quotes").length, 0, "a stay the calendar forbids is not priced");
  // The night after a stay may be taken: the next guest arrives the day this one leaves.
  assert.equal((await quoteFor(app, token, { ...STAY, check_in: "2027-04-10", check_out: "2027-04-14" })).answer.state, "quoteable");

  // Past the booking window OwnerRez has no night: nothing is said about the stay.
  const far = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, check_in: "2027-05-30", check_out: "2027-06-03" } });
  assert.deepEqual([far.json.state, far.json.offer], ["unknown", undefined]);
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "999" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);

  const answering = (charges: unknown) => makeApp({ api: fakeOwnerRez({ on: (c) => (c.path === "/v2/quotes" ? Response.json({ charges }) : undefined) }) });
  // A line with a third of a cent in it: never rounded into a signed price.
  for (const charges of [[{ type: "rent", description: "Rent", amount: 566.667 }], [{ type: "rent", description: "Rent", amount: "567.00" }, { type: "tax", description: "Tax", amount: "n/a" }], [{ type: "surcharge", description: "Cleaning fee", amount: 150 }], []]) {
    const odd = answering(charges);
    const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
    assert.deepEqual([q.json.state, q.json.offer], ["unknown", undefined], JSON.stringify(charges));
  }
  // A discount is a negative line: the total is still the sum of OwnerRez's lines, and the nightly rates, which no
  // longer add up to the rent, are left out.
  const discounted = answering([{ type: "rent", description: "Rent", amount: 500 }, { type: "surcharge", description: "Returning guest", amount: -50 }, { type: "tax", amount: 54 }]);
  const d = await quoteFor(discounted, await discounted.connect());
  assert.deepEqual(d.offer.price, { currency: "USD", agent_total: 50400, minor_unit: true, exact: true, adjustments: [{ label: "Returning guest", amount: -5000 }, { label: "Tax", amount: 5400 }] });

  // OwnerRez refuses to price the stay (a rule the calendar does not show): nothing is said about it, and its words
  // are not passed on.
  const refused = makeApp({ api: fakeOwnerRez({ on: (c) => (c.path === "/v2/quotes" ? Response.json({ code: "validation_failed", messages: ["Guest Ana Silva has a gap rule."], status: "bad_request", status_code: 400 }, { status: 400 }) : undefined) }) });
  const r = await refused.bizplug.call("POST", "/v1/quote", { token: await refused.connect(), body: STAY });
  assert.equal(r.json.state, "unknown");
  assert.ok(!r.text.includes("Ana Silva"));

  // A quote that answers for another stay is not passed on.
  const other = makeApp({ api: fakeOwnerRez({ on: (c) => (c.path === "/v2/quotes" ? Response.json({ property_id: 310045, arrival: "2027-04-12", departure: "2027-04-16", charges: [{ type: "rent", amount: 756 }] }) : undefined) }) });
  assert.equal((await other.bizplug.call("POST", "/v1/quote", { token: await other.connect(), body: STAY })).status, 503);
});

test("stayProblem: the rules of the first night and of the day of departure", () => {
  const night = (date: string, extra: Record<string, unknown> = {}) => [date, { date, status: "available", arrivalDisallowed: false, departureDisallowed: false, stayDisallowed: false, ...extra }] as const;
  const nights = (...n: ReturnType<typeof night>[]) => new Map(n) as Parameters<typeof stayProblem>[0];
  assert.equal(stayProblem(nights(night("2027-04-12"), night("2027-04-13")), "2027-04-12", "2027-04-14"), null);
  assert.equal(stayProblem(nights(night("2027-04-12")), "2027-04-12", "2027-04-14"), undefined);
  assert.equal(stayProblem(nights(night("2027-04-12", { status: "gap" }), night("2027-04-13")), "2027-04-12", "2027-04-14"), "dates_unavailable");
  assert.equal(stayProblem(nights(night("2027-04-12", { status: "unavailable" }), night("2027-04-13")), "2027-04-12", "2027-04-14"), "dates_unavailable");
  assert.equal(stayProblem(nights(night("2027-04-12", { maxNights: 1 }), night("2027-04-13")), "2027-04-12", "2027-04-14"), "above_maximum_stay");
  // The day of departure is booked by the next guest: its own rules still say whether a stay may leave on it.
  assert.equal(stayProblem(nights(night("2027-04-12"), night("2027-04-13"), night("2027-04-14", { status: "booked", departureDisallowed: true })), "2027-04-12", "2027-04-14"), "closed_to_departure");
});

test("book: partner_link only, and only for a quote this adapter signed for this connection and the same stay", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const link = q.offer.booking.direct_booking_url as string;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400);
  await refused(q.body("host_confirms"));
  await refused(q.body("bizplug_checkout"));
  await refused(q.body("partner_link"), other);
  await refused({ ...q.body("partner_link"), check_out: "2027-04-16" });
  await refused({ ...q.body("partner_link"), offer: `${q.jws.slice(0, -3)}AAA` });
  app.time.advance(11 * 60_000);
  await refused(q.body("partner_link"));
  assert.ok(app.api.calls.every((c) => c.method === "GET" || c.path === "/v2/quotes"), "no guest and no booking is ever made in OwnerRez");
  assert.ok(app.api.to("/v2/quotes").every((c) => (c.body as { test?: unknown }).test === true), "every quote is a test quote");
  assert.equal((await app.bizplug.call("GET", "/v1/book/anything-at-all-here-123", { token })).status, 404);
});

test("partner_link: the link ends with the connection, and a link nobody made leads nowhere", async () => {
  const app = makeApp();
  const token = await app.connect();
  const link = (await quoteFor(app, token)).offer.booking.direct_booking_url as string;
  assert.equal((await app.bizplug.browse(`${link.slice(BASE.length, -4)}AAAA`)).status, 404);
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
});

test("OwnerRez's trouble is a 503, never a guess: no answer, a rate limit, an answer in another form, another currency", async () => {
  let mode = "";
  const api = fakeOwnerRez({
    on: (c) => {
      if (!c.path.startsWith("/v2/calendar/")) return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return Response.json({ code: "rate_limited", messages: ["Rate limit exceeded."], status: "too_many_requests", status_code: 429 }, { status: 429, headers: { "retry-after": "17" } });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "shape") return Response.json({ property_id: 310045, currency_code: "USD", days: "soon" });
      if (mode === "other-property") return Response.json({ property_id: 1, currency_code: "USD", days: [] });
      if (mode === "currency") return Response.json({ property_id: 310045, currency_code: "CAD", days: [] });
      if (mode === "forbidden") return Response.json({ code: "permission_denied", messages: ["Secret words."], status: "forbidden", status_code: 403 }, { status: 403 });
      if (mode === "5xx") return new Response("oops", { status: 502 });
      return undefined;
    },
  });
  const app = makeApp({ api });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "shape", "other-property", "currency", "forbidden", "5xx"]) {
    const r = await app.bizplug.call("GET", "/v1/calendar?unit=310045&from=2027-04-12&to=2027-04-14", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance") && !r.text.includes("Secret words"), "nothing of OwnerRez's answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
  }
  mode = "currency";
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: STAY })).json.state, "unknown");
});

test("no database: another instance with the same two secrets serves a token it never saw, and the store holds nothing of the account", async () => {
  const shared = secrets();
  const a = makeApp({ env: shared });
  const token = await a.connect();
  const b = makeApp({ env: shared, api: a.api, time: a.time });
  const q = await quoteFor(b, token);
  assert.equal(q.answer.state, "quoteable");
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json.state, "redirect");
  const dump = JSON.stringify([...((a.memory as unknown as { map?: Map<string, unknown> }).map?.entries?.() ?? [])]) + JSON.stringify([...((b.memory as unknown as { map?: Map<string, unknown> }).map?.entries?.() ?? [])]);
  assert.ok(!dump.includes(TOKEN) && !dump.includes(EMAIL));
  // With other secrets, the same token is nobody's.
  assert.equal((await makeApp({ api: a.api }).bizplug.call("GET", "/v1/status", { token })).status, 401);
});
