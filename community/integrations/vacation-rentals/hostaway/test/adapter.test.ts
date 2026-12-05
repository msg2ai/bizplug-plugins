/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for Hostaway
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { ACCOUNT, BASE, BOOKING_URL, KEY, STAY, STAY_TOTAL, fakeHostaway, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test("connect: the account id and key are checked with Hostaway, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { account_id: ACCOUNT, api_key: KEY, booking_url: BOOKING_URL } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Hostaway: 2 listings in EUR");
  const token = r.json.connection_token as string;
  assert.match(token, /^hwy_[A-Za-z0-9_-]+$/);
  assert.ok(token.length < 2048 && !token.includes(KEY));
  // The access token was asked for with the form Hostaway documents, and the call after it waited its one second.
  const asked = app.api.to("/v1/accessTokens");
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.fromEntries(asked[0].form!), { grant_type: "client_credentials", client_id: ACCOUNT, client_secret: KEY, scope: "general" });
  assert.deepEqual(app.slept, [1100]);
  assert.deepEqual(app.api.to("/v1/listings")[0].query.getAll("specialStatus[]"), ["active"]);

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const before = app.api.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Hostaway: 2 listings in EUR", units: 2, billing: { state: "free" } });
  assert.equal(app.api.calls.length, before);

  const good = { account_id: ACCOUNT, api_key: KEY, booking_url: BOOKING_URL };
  for (const fields of [
    {},
    { ...good, account_id: "" },
    { ...good, account_id: "abc" },
    { ...good, api_key: "" },
    { ...good, api_key: "wrong-secret" },
    { ...good, api_key: "bad key\n" },
    { ...good, booking_url: "" },
    { ...good, booking_url: "http://casa-azul.example/book" },
    { ...good, booking_url: "https://user:pw@casa-azul.example" },
    { ...good, booking_url: "https://{unit}.example/book" },
    { ...good, listing_ids: "101,abc" },
    { ...good, listing_ids: "999" },
    { ...good, listing_ids: "103" },
  ]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
    assert.ok(!no.text.includes(KEY));
  }
});

test("connect: only the chosen listings, and an account whose prices cannot be passed on safely is refused", async () => {
  const app = makeApp();
  const token = await app.connect({ listing_ids: "102" });
  assert.deepEqual((await app.bizplug.call("GET", "/v1/units", { token })).json.units.map((u: { id: string }) => u.id), ["102"]);
  const huf = makeApp({ api: fakeHostaway({ currency: "HUF" }) });
  const r = await huf.bizplug.call("POST", "/v1/connect", { body: { fields: { account_id: ACCOUNT, api_key: KEY, booking_url: BOOKING_URL } } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /currency/);
});

test("tokens: one access token per account, shared by its connections, kept sealed in the store", async () => {
  const app = makeApp();
  const a = await app.connect();
  const b = await app.connect({ listing_ids: "101" });
  app.time.advance(61_000);
  await app.bizplug.call("GET", "/v1/status", { token: a });
  await app.bizplug.call("GET", "/v1/status", { token: b });
  assert.equal(app.api.issued(), 1, "the second connection and every later call use the first token");
  // What the store holds opens nothing without the adapter's key: neither the token nor the secret is in it.
  const dump = JSON.stringify([...(app.memory as unknown as { map: Map<string, unknown> }).map?.entries?.() ?? []]);
  assert.ok(dump.includes("token:"), "the token is kept in the store");
  assert.ok(!dump.includes("hostaway-token") && !dump.includes(KEY));

  // Another instance of the same deployment finds the token in the store and asks Hostaway for none.
  const other = makeApp({ env: app.env, store: app.store, api: app.api, time: app.time });
  assert.equal((await other.bizplug.call("GET", "/v1/units", { token: a })).status, 200);
  assert.equal(app.api.issued(), 1);
});

test("tokens: a token Hostaway refuses (403) is replaced once and the call made again; a refused secret is a 401 for the business", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.api.expireTokens();
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/units", { token });
  assert.equal(r.status, 200, r.text);
  assert.equal(app.api.issued(), 2);

  app.api.revoke();
  app.time.advance(61_000);
  const no = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([no.status, no.json.error.code], [401, "unauthorized"]);
  assert.match(no.json.error.message, /connect the account again/);
  // A token refused minutes after it was made is not replaced again and again.
  const asked = app.api.to("/v1/accessTokens").length;
  app.time.advance(61_000);
  await app.bizplug.call("GET", "/v1/status", { token });
  assert.ok(app.api.to("/v1/accessTokens").length - asked <= 1);
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { account_id: ACCOUNT, api_key: KEY, booking_url: BOOKING_URL } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/units")).status, 401, "no token");
});

test("units: the active listings, as plain text; an archived one is left out", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: "101", name: "Villa Azul", max_guests: 6, bedrooms: 3, bathrooms: 2, description: "Three bedrooms above the bay." },
      { id: "102", name: "Garden studio", max_guests: 2, bedrooms: 1, bathrooms: 1 },
    ],
  });
});

test("calendar: one entry for every day asked about, prices in minor units, a taken night closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.api.booked.push({ listing: 101, from: "2027-04-13", to: "2027-04-14" });
  app.api.closedOnArrival.add("101:2027-04-16");
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-12&to=2027-04-17", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: "101", currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-13", available: false, min_nights: 2 },
    { date: "2027-04-14", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-15", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-16", available: true, price: 24000, min_nights: 2, closed_to_arrival: true },
    { date: "2027-04-17", available: true, price: 28800, min_nights: 2 },
  ]);
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-01&to=2027-06-02", { token })).status, 400, "63 days");
  const unknown = await app.bizplug.call("GET", "/v1/calendar?unit=103&from=2027-04-12&to=2027-04-17", { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
});

test("calendar: BizPlug's twenty calendars at once read the account's listings once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.api.to("/v1/listings").filter((c) => c.path === "/v1/listings").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "101" : "102"}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.api.calls.filter((c) => c.path === "/v1/listings").length - before, 1);
});

test("quote: Hostaway's own total, signed, for exactly the stay asked, with a link to the business's page", async () => {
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
    canonical_domain: "hostaway.adapter.example",
    node_id: "hostaway",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: "101", adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "101", name: "Villa Azul" },
    availability: { available: true },
    price: {
      currency: "EUR",
      agent_total: STAY_TOTAL,
      minor_unit: true,
      exact: true,
      breakdown: [{ date: "2027-04-12", nightly_rate: 24000 }, { date: "2027-04-13", nightly_rate: 24000 }, { date: "2027-04-14", nightly_rate: 24000 }],
      adjustments: [{ label: "Cleaning fee", amount: 6000 }, { label: "Tourist tax", amount: 1350 }],
    },
    rules: { check_in_time: "15:00", check_out_time: "11:00" },
  });
  assert.deepEqual(booking.checkout, ["partner_link"]);
  assert.ok(booking.direct_booking_url.startsWith(`${BASE}/go/`));
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  assert.deepEqual(app.api.to("/priceDetails")[0].body, { startingDate: "2027-04-12", endingDate: "2027-04-15", numberOfGuests: 3, version: 2 });

  const go = await app.bizplug.browse(booking.direct_booking_url.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://casa-azul.example/book?listing=101&in=2027-04-12&out=2027-04-15&guests=3");
});

test("quote: a stay the calendar forbids is signed as unavailable, and a price that is not exact is not quoted", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable");
    assert.equal(q.offer.availability.available, false);
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  assert.equal(await reason({ ...STAY, adults: 6, children: 1 }), "too_many_guests");
  assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
  app.api.closedOnArrival.add("101:2027-04-12");
  assert.equal(await reason(STAY), "closed_to_arrival");
  app.api.closedOnArrival.clear();
  app.api.booked.push({ listing: 101, from: "2027-04-14", to: "2027-04-16" });
  assert.equal(await reason(STAY), "dates_unavailable");
  assert.equal(app.api.to("/priceDetails").length, 0, "a stay the calendar forbids is not priced");
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "999" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);

  // A total with a third of a cent in it: never rounded into a signed price.
  const odd = makeApp({ api: fakeHostaway({ on: (c) => (c.path.endsWith("/priceDetails") ? Response.json({ status: "success", result: { totalPrice: 793.333, components: [] } }) : undefined) }) });
  const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
  assert.equal(q.json.state, "unknown");
  assert.equal(q.json.offer, undefined);

  // Parts that do not add up to the total are left out; the total is still Hostaway's.
  const parts = makeApp({ api: fakeHostaway({ on: (c) => (c.path.endsWith("/priceDetails") ? Response.json({ status: "success", result: { totalPrice: 800, components: [{ type: "price", name: "baseRate", title: "Base rate", total: 720, isIncludedInTotalPrice: 1 }] } }) : undefined) }) });
  const p = await quoteFor(parts, await parts.connect());
  assert.deepEqual(p.offer.price, { currency: "EUR", agent_total: 80000, minor_unit: true, exact: true });

  // Hostaway refuses to price the stay: nothing is said about it.
  const refused = makeApp({ api: fakeHostaway({ on: (c) => (c.path.endsWith("/priceDetails") ? Response.json({ status: "fail", message: "Listing is not available" }, { status: 400 }) : undefined) }) });
  const r = await refused.bizplug.call("POST", "/v1/quote", { token: await refused.connect(), body: STAY });
  assert.equal(r.json.state, "unknown");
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
  assert.equal(app.api.calls.filter((c) => c.path.startsWith("/v1/reservations")).length, 0, "no reservation is ever made in Hostaway");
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

test("Hostaway's trouble is a 503, never a guess: no answer, a rate limit, an answer in another form", async () => {
  let mode = "";
  const api = fakeHostaway({
    now: () => NOW_MS,
    on: (c) => {
      if (!c.path.endsWith("/calendar")) return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return Response.json({ status: "fail", message: "rate limits" }, { status: 429, headers: { "x-ratelimit-retry-after": String(NOW_MS / 1000 + 17) } });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "shape") return Response.json({ status: "success", result: { days: "soon" } });
      if (mode === "5xx") return new Response("oops", { status: 502 });
      return undefined;
    },
  });
  const NOW_MS = Date.parse("2027-03-01T12:00:00Z");
  const app = makeApp({ api });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "shape", "5xx"]) {
    const r = await app.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-12&to=2027-04-14", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance"), "nothing of Hostaway's answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
  }
});

test("no database: another instance with the same two secrets serves a token it never saw", async () => {
  const shared = secrets();
  const a = makeApp({ env: shared });
  const token = await a.connect();
  const b = makeApp({ env: shared, api: a.api, time: a.time });
  const q = await quoteFor(b, token);
  assert.equal(q.answer.state, "quoteable");
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json.state, "redirect");
  // With other secrets, the same token is nobody's.
  assert.equal((await makeApp({ api: a.api }).bizplug.call("GET", "/v1/status", { token })).status, 401);
});
