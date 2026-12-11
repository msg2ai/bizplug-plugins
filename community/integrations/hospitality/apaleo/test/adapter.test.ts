/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for Apaleo
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { bookingHost, bookingPage, unavailableReason } from "../src/app.ts";
import { CLIENT_ID, FIELDS, NOW, SECRET, STAY, STAY_TOTAL, BASE, fakeApaleo, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const connectWith = (app: App, fields: Record<string, unknown>) => app.bizplug.call("POST", "/v1/connect", { body: { fields } });

test("connect: the client is checked with Apaleo, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await connectWith(app, FIELDS);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Apaleo: Hotel Munich (2 room types)");
  const token = r.json.connection_token as string;
  assert.match(token, /^apa_[A-Za-z0-9_-]+$/);
  assert.ok(token.length < 2048 && !token.includes(SECRET));
  // The access token was asked for as Apaleo documents it: HTTP Basic, client_credentials, no scope.
  const asked = app.api.to("/connect/token");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].origin, "https://identity.apaleo.com");
  assert.equal(asked[0].auth, `Basic ${Buffer.from(`${CLIENT_ID}:${SECRET}`).toString("base64")}`);
  assert.deepEqual(Object.fromEntries(asked[0].form!), { grant_type: "client_credentials" });
  // Every other call carries it as a bearer token, and is a read.
  assert.ok(app.api.calls.filter((c) => c.origin === "https://api.apaleo.com").every((c) => c.method === "GET" && c.auth.startsWith("Bearer eyJ.apaleo-token-")));
  const rp = app.api.to("/rateplan/v1/rate-plans")[0].query;
  assert.deepEqual([rp.get("propertyId"), rp.get("ratePlanCodes"), rp.get("channelCodes")], ["MUC", "FLEX", "Ibe"]);
  assert.equal(app.api.to("/inventory/v1/unit-groups")[0].query.get("unitGroupTypes"), "BedRoom");

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const before = app.api.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Apaleo: Hotel Munich (2 room types)", units: 2, billing: { state: "free" } });
  assert.equal(app.api.calls.length, before);

  for (const fields of [
    {},
    { ...FIELDS, client_id: "" },
    { ...FIELDS, client_id: "has:colon" },
    { ...FIELDS, client_secret: "" },
    { ...FIELDS, client_secret: "bad secret\n" },
    { ...FIELDS, client_secret: "wrong-secret" },
    { ...FIELDS, client_id: "UNKNOWN-CLIENT" },
    { ...FIELDS, rate_plan_code: "" },
    { ...FIELDS, rate_plan_code: "FLEX&x=1" },
    { ...FIELDS, rate_plan_code: "NOPE" },
    { ...FIELDS, rate_plan_code: "PROMO" },
    { ...FIELDS, rate_plan_code: "CORP" },
    { ...FIELDS, rate_plan_code: "CLOSED" },
    { ...FIELDS, rate_plan_code: "CHAN" },
    { ...FIELDS, booking_url: "" },
    { ...FIELDS, booking_url: "http://hotel-munich.example/book" },
    { ...FIELDS, booking_url: "https://user:pw@hotel-munich.example" },
    { ...FIELDS, booking_url: "https://{unit}.example/book" },
    { ...FIELDS, unit_group_ids: "MUC-DBL,not valid" },
    { ...FIELDS, unit_group_ids: "MUC-NOPE" },
    { ...FIELDS, unit_group_ids: "MUC-MEET" },
    { ...FIELDS, property_id: "NOPE" },
    { ...FIELDS, property_id: "MUC/../x" },
  ]) {
    const no = await connectWith(app, fields);
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
    assert.ok(!no.text.includes(SECRET));
  }
});

test("connect: the property is chosen, or is the only one the client opens", async () => {
  const app = makeApp();
  // The client opens two properties: it must say which, and the answer lists them.
  const { property_id: _p, ...noProperty } = FIELDS;
  const ask = await connectWith(app, noProperty);
  assert.equal(ask.status, 400);
  assert.match(ask.json.error.message, /MUC \(Hotel Munich\), BER \(Hotel Berlin\)/);
  // A localized name is read; the other property has its own units and rate plans.
  const ber = await connectWith(app, { ...FIELDS, property_id: "BER" });
  assert.equal(ber.status, 200, ber.text);
  assert.equal(ber.json.label, "Apaleo: Hotel Berlin (1 room type)");
  // A client that opens one property needs no property_id.
  const one = await connectWith(app, { ...noProperty, client_id: "ONLY-MUC" });
  assert.equal(one.status, 200, one.text);
  const refused = await connectWith(app, { ...FIELDS, client_id: "ONLY-MUC", property_id: "BER" });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error.message, /does not open the property BER; it opens MUC/);
});

test("connect: a client without the scopes is told which; a currency that cannot be passed on safely is refused", async () => {
  const noRates = makeApp({ api: fakeApaleo({ denied: ["/rateplan/v1/rate-plans"] }) });
  const r = await connectWith(noRates, FIELDS);
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /scopes or permissions/);
  const huf = makeApp({ api: fakeApaleo({ currency: "HUF" }) });
  const h = await connectWith(huf, FIELDS);
  assert.equal(h.status, 400);
  assert.match(h.json.error.message, /HUF/);
});

test("tokens: one access token per client, shared by its connections, kept sealed in the store", async () => {
  const app = makeApp();
  const a = await app.connect();
  const b = await app.connect({ unit_group_ids: "MUC-DBL" });
  app.time.advance(61_000);
  await app.bizplug.call("GET", "/v1/status", { token: a });
  await app.bizplug.call("GET", "/v1/status", { token: b });
  assert.equal(app.api.issued(), 1, "the second connection and every later call use the first token");
  // What the store holds opens nothing without the adapter's key: neither the token nor the secret is in it.
  const dump = JSON.stringify([...(app.memory as unknown as { map: Map<string, unknown> }).map?.entries?.() ?? []]);
  assert.ok(dump.includes("token:"), "the token is kept in the store");
  assert.ok(!dump.includes("apaleo-token") && !dump.includes(SECRET));

  // Another instance of the same deployment finds the token in the store and asks Apaleo for none.
  const other = makeApp({ env: app.env, store: app.store, api: app.api, time: app.time });
  assert.equal((await other.bizplug.call("GET", "/v1/units", { token: a })).status, 200);
  assert.equal(app.api.issued(), 1);
});

test("tokens: a token ends after an hour and is replaced; one Apaleo refuses (401) is replaced once; a refused secret is a 401 for the business", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal(app.api.issued(), 1);
  // Past its hour (less the five minutes it is replaced early): a new token, with no failed call before it.
  app.time.advance(56 * 60_000);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token })).status, 200);
  assert.equal(app.api.issued(), 2);
  // Apaleo ended it early: the first call is refused, a new token is made, the call is made again.
  app.api.expireTokens();
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/units", { token });
  assert.equal(r.status, 200, r.text);
  assert.equal(app.api.issued(), 3);

  app.api.revoke();
  app.time.advance(61_000);
  const no = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([no.status, no.json.error.code], [401, "unauthorized"]);
  assert.match(no.json.error.message, /connect the account again/);
  // A token refused minutes after it was made is not replaced again and again.
  const asked = app.api.to("/connect/token").length;
  app.time.advance(61_000);
  await app.bizplug.call("GET", "/v1/status", { token });
  assert.ok(app.api.to("/connect/token").length - asked <= 1);
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/units")).status, 401, "no token");
});

test("units: the bedroom unit groups with the chosen rate plan, as plain text; a meeting room is left out", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: "MUC-DBL", name: "Double room", max_guests: 2, description: "Two guests, city side." },
      { id: "MUC-FAM", name: "Family room", max_guests: 4 },
    ],
  });
  // The rate plan code picks the units: NONREF is sold for the double room only.
  const nonref = await app.bizplug.call("GET", "/v1/units", { token: await app.connect({ rate_plan_code: "NONREF" }) });
  assert.deepEqual(nonref.json.units.map((u: { id: string }) => u.id), ["MUC-DBL"]);
  const chosen = await app.bizplug.call("GET", "/v1/units", { token: await app.connect({ unit_group_ids: "MUC-FAM" }) });
  assert.deepEqual(chosen.json.units.map((u: { id: string }) => u.id), ["MUC-FAM"]);
});

test("calendar: one entry for every day asked about, rates in minor units, a sold-out night closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.api.booked.push({ unit: "MUC-DBL", from: "2027-04-13", to: "2027-04-14" });
  app.api.closedOnArrival.add("MUC-DBL:2027-04-16");
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=MUC-DBL&from=2027-04-12&to=2027-04-17", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: "MUC-DBL", currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 12000 },
    { date: "2027-04-13", available: false },
    { date: "2027-04-14", available: true, price: 12000 },
    { date: "2027-04-15", available: true, price: 12000 },
    { date: "2027-04-16", available: true, price: 12000, closed_to_arrival: true },
    { date: "2027-04-17", available: true, price: 14400 },
  ]);
  // The documented forms of the two calls: availability's `to` is included, the rates' `to` is an end.
  assert.deepEqual(["2027-04-12", "2027-04-17"], [app.api.to("/availability/v1/unit-groups")[0].query.get("from"), app.api.to("/availability/v1/unit-groups")[0].query.get("to")]);
  const rates = app.api.calls.find((c) => c.path === "/rateplan/v1/rate-plans/MUC-FLEX-DBL/rates")!;
  assert.deepEqual([rates.query.get("from"), rates.query.get("to")], ["2027-04-12", "2027-04-18"]);
  const fam = await app.bizplug.call("GET", "/v1/calendar?unit=MUC-FAM&from=2027-04-12&to=2027-04-13", { token });
  assert.deepEqual(fam.json.days[0], { date: "2027-04-12", available: true, price: 18000, min_nights: 2 });
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=MUC-DBL&from=2027-04-01&to=2027-06-02", { token })).status, 400, "63 days");
  const unknown = await app.bizplug.call("GET", "/v1/calendar?unit=MUC-MEET&from=2027-04-12&to=2027-04-17", { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
});

test("calendar: BizPlug's twenty calendars at once read the property's room types once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.api.to("/inventory/v1/unit-groups").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "MUC-DBL" : "MUC-FAM"}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.api.to("/inventory/v1/unit-groups").length - before, 1);
});

test("quote: Apaleo's own total, signed, for exactly the stay asked, with a link to the business's page", async () => {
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
    canonical_domain: "apaleo.adapter.example",
    node_id: "apaleo",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 2, unit: "MUC-DBL", adults: 2, children: 0 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "MUC-DBL", name: "Double room" },
    availability: { available: true },
    price: {
      currency: "EUR",
      agent_total: STAY_TOTAL,
      minor_unit: true,
      exact: true,
      breakdown: [{ date: "2027-04-12", nightly_rate: 13500 }, { date: "2027-04-13", nightly_rate: 13500 }, { date: "2027-04-14", nightly_rate: 13500 }],
    },
    rules: { check_in_time: "15:00", check_out_time: "11:00" },
  });
  assert.deepEqual(booking.checkout, ["partner_link"]);
  assert.ok(booking.direct_booking_url.startsWith(`${BASE}/go/`));
  assert.ok(typeof offer_id === "string" && !offer_id.includes(SECRET));
  // The offers call is made as Apaleo documents it, for this unit group, with the unbookable ones and why.
  const asked = app.api.to("/booking/v1/offers");
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.fromEntries(asked[0].query), { propertyId: "MUC", arrival: "2027-04-12", departure: "2027-04-15", adults: "2", unitGroupIds: "MUC-DBL", channelCode: "Ibe", includeUnavailable: "true" });

  const go = await app.bizplug.browse(booking.direct_booking_url.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://hotel-munich.example/book?hotel=MUC&room=MUC-DBL&in=2027-04-12&out=2027-04-15&guests=2");
});

test("quote: the rate plan is the chosen code's, not the cheapest or the first one", async () => {
  // Apaleo offers the double room at two rate plans; each connection quotes the one whose code it chose.
  const both = fakeApaleo({ on: (c) => (c.path === "/booking/v1/offers" ? Response.json({ offers: [offer({ plan: "MUC-NONREF-DBL", total: 300, nights: [100, 100, 100] }), offer({})] }) : undefined) });
  const app = makeApp({ api: both });
  assert.equal((await quoteFor(app, await app.connect())).offer.price.agent_total, 40500);
  assert.equal((await quoteFor(app, await app.connect({ rate_plan_code: "NONREF" }))).offer.price.agent_total, 30000);
  // The calendar reads the rates of the same rate plan.
  await app.bizplug.call("GET", "/v1/calendar?unit=MUC-DBL&from=2027-04-12&to=2027-04-13", { token: await app.connect({ rate_plan_code: "NONREF" }) });
  assert.ok(app.api.calls.some((c) => c.path === "/rateplan/v1/rate-plans/MUC-NONREF-DBL/rates"));
});

test("quote: a stay Apaleo says cannot be booked is signed as unavailable, with Apaleo's reason", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable");
    assert.equal(q.offer.availability.available, false);
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  const before = app.api.to("/booking/v1/offers").length;
  assert.equal(await reason({ ...STAY, adults: 3 }), "too_many_guests");
  assert.equal(app.api.to("/booking/v1/offers").length, before, "more guests than the room sleeps is not asked of Apaleo");
  assert.equal(await reason({ ...STAY, unit: "MUC-FAM", check_out: "2027-04-13" }), "restrictions_not_met");
  app.api.closedOnArrival.add("MUC-DBL:2027-04-12");
  assert.equal(await reason(STAY), "restrictions_not_met");
  app.api.closedOnArrival.clear();
  app.api.booked.push({ unit: "MUC-DBL", from: "2027-04-14", to: "2027-04-16" });
  assert.equal(await reason(STAY), "dates_unavailable");
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "MUC-NOPE" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);
  assert.equal(unavailableReason(["ServiceFullyBooked"]), null);
});

test("quote: what Apaleo adds on top of its total, children and a price that is not exact are never signed", async () => {
  const unknown = async (app: App, stay: Record<string, unknown> = STAY) => {
    const q = await app.bizplug.call("POST", "/v1/quote", { token: await app.connect(), body: stay });
    assert.equal(q.status, 200, q.text);
    assert.equal(q.json.state, "unknown");
    assert.equal(q.json.offer, undefined);
    return q.json.reason as string;
  };
  // City tax, fees and mandatory services are added when Apaleo makes the booking, on top of totalGrossAmount.
  assert.match(await unknown(makeApp({ api: fakeApaleo({ cityTax: true }) })), /city tax, fees or services/);
  assert.match(await unknown(makeApp({ api: fakeApaleo({ fees: true }) })), /city tax, fees or services/);
  assert.match(await unknown(makeApp({ api: fakeApaleo({ services: true }) })), /city tax, fees or services/);
  // Apaleo prices a child by age; the request has none.
  const kids = makeApp();
  assert.match(await unknown(kids, { ...STAY, adults: 1, children: 1 }), /children by age/);
  assert.equal(kids.api.to("/booking/v1/offers").length, 0);
  // A total with a third of a cent in it, or in another currency: never rounded or converted into a signed price.
  const odd = makeApp({ api: fakeApaleo({ on: (c) => (c.path === "/booking/v1/offers" ? Response.json({ offers: [offer({ total: 405.333 })] }) : undefined) }) });
  assert.match(await unknown(odd), /cannot be passed on exactly/);
  const dollars = makeApp({ api: fakeApaleo({ on: (c) => (c.path === "/booking/v1/offers" ? Response.json({ offers: [offer({ currency: "USD" })] }) : undefined) }) });
  assert.match(await unknown(dollars), /cannot be passed on exactly/);
  // No offer for this room type and rate plan (204, or another room's), or one that cannot be booked for a reason that is no statement about the stay.
  const none = makeApp({ api: fakeApaleo({ on: (c) => (c.path === "/booking/v1/offers" ? new Response(null, { status: 204 }) : undefined) }) });
  assert.match(await unknown(none), /no offer/);
  const other = makeApp({ api: fakeApaleo({ on: (c) => (c.path === "/booking/v1/offers" ? Response.json({ offers: [offer({ unit: "MUC-FAM" })] }) : undefined) }) });
  assert.match(await unknown(other), /no offer/);
  const setup = makeApp({ api: fakeApaleo({ on: (c) => (c.path === "/booking/v1/offers" ? Response.json({ offers: [offer({ problems: ["RatePlanChannelNotSet"] })] }) : undefined) }) });
  assert.match(await unknown(setup), /cannot be booked as set up/);
  // Nights that do not add up to the total are left out; the total is still Apaleo's.
  const parts = makeApp({ api: fakeApaleo({ on: (c) => (c.path === "/booking/v1/offers" ? Response.json({ offers: [offer({ nights: [100, 100, 100] })] }) : undefined) }) });
  const p = await quoteFor(parts, await parts.connect());
  assert.deepEqual(p.offer.price, { currency: "EUR", agent_total: STAY_TOTAL, minor_unit: true, exact: true });
});

/** An offer as Apaleo's OpenAPI file describes it, for the double room's FLEX rate plan, three nights, unless changed. */
function offer(o: { total?: number; currency?: string; unit?: string; plan?: string; problems?: string[]; nights?: number[] }) {
  const money = (amount: number) => ({ amount, currency: o.currency ?? "EUR" });
  const nights = o.nights ?? [135, 135, 135];
  return {
    unitGroup: { id: o.unit ?? "MUC-DBL", code: "DBL", name: "Double room", description: "", maxPersons: 2, type: "BedRoom" },
    ratePlan: { id: o.plan ?? "MUC-FLEX-DBL", code: "FLEX", name: "Flexible", isSubjectToCityTax: true },
    totalGrossAmount: money(o.total ?? 405),
    timeSlices: nights.map((a, i) => ({ from: `2027-04-${12 + i}T15:00:00+02:00`, to: `2027-04-${13 + i}T11:00:00+02:00`, availableUnits: 2, totalGrossAmount: money(a) })),
    ...(o.problems ? { validationMessages: o.problems.map((code) => ({ code, message: "x" })) } : {}),
  };
}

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
  // Nothing is ever written in Apaleo: no booking, no reservation, no guest, not one call but a GET (and the token call).
  assert.ok(app.api.calls.every((c) => c.method === "GET" || c.path === "/connect/token"));
  assert.equal(app.api.calls.filter((c) => c.path.startsWith("/booking/v1/bookings")).length, 0);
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

test("booking pages: placeholders are filled in and encoded, and only an https host that is written out is taken", () => {
  const s = { unit: "MUC-DBL", property_id: "MUC", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
  assert.equal(bookingPage("https://x.example/b?u={unit}&p={property_id}&g={guests}&c={children}&q={other}", s), "https://x.example/b?u=MUC-DBL&p=MUC&g=3&c=1&q={other}");
  assert.equal(bookingHost("https://hotel.example/book"), "hotel.example");
  for (const bad of ["http://hotel.example", "https://{unit}.example", "https://hotel.example:8443/", "https://u@hotel.example", "https://localhost", "https://hotel.example\\@evil.example"]) assert.equal(bookingHost(bad), null, bad);
});

test("Apaleo's trouble is a 503, never a guess: no answer, a rate limit, an answer in another form", async () => {
  let mode = "";
  const api = fakeApaleo({
    now: () => NOW,
    on: (c) => {
      if (!c.path.startsWith("/availability/")) return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return new Response("Too many requests", { status: 429, headers: { "retry-after": "17" } });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "shape") return Response.json({ timeSlices: "soon" });
      if (mode === "5xx") return new Response("oops", { status: 502 });
      if (mode === "scope") return new Response(null, { status: 403 });
      return undefined;
    },
  });
  const app = makeApp({ api });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "shape", "5xx", "scope"]) {
    const r = await app.bizplug.call("GET", "/v1/calendar?unit=MUC-DBL&from=2027-04-12&to=2027-04-14", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance"), "nothing of Apaleo's answer is passed on");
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
