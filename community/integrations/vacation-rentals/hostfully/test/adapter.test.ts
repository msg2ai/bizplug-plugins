/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every
 * call here is signed the way BizPlug signs it. Most of these are about stay/1, not about Hostfully; the ones that
 * are about Hostfully check the mapping of its documented fields (src/pms.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { AGENCY, BASE, KEY, STAY, STAY_TOTAL, STUDIO, VILLA, fakePms, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
const FIELDS = { agency_uid: AGENCY, api_key: KEY };
/** A signed quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com", phone: "+351 912 345 678" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const leadsMade = (app: App) => app.pms.calls.filter((c) => c.method === "POST" && c.path === "/api/v3.3/leads");

test("connect: the agency UID and key are checked with Hostfully, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Hostfully: Casa Azul (2 properties)");
  const token = r.json.connection_token as string;
  assert.match(token, /^hos_[A-Za-z0-9_-]+$/);
  assert.ok(token.length < 400 && !token.includes(KEY) && !token.includes(AGENCY));
  assert.equal(app.memory.size, 1, "nothing is kept but the signature that was used");
  // The key goes in Hostfully's own header, on every call, and the agency in the path or query.
  assert.ok(app.pms.calls.length > 0 && app.pms.calls.every((c) => c.key === KEY));
  assert.deepEqual(app.pms.calls.map((c) => c.path).sort(), ["/api/v3.3/agencies/" + AGENCY, "/api/v3.3/properties"]);

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.pms.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Hostfully: Casa Azul (2 properties)", units: 2, billing: { state: "free" } });
  assert.equal(app.pms.calls.length, asked);

  const refused: Record<string, string>[] = [
    {},
    { api_key: KEY },
    { agency_uid: AGENCY },
    { agency_uid: AGENCY, api_key: "" },
    { agency_uid: AGENCY, api_key: "wrong-key" },
    { agency_uid: "11111111-2222-3333-4444-555555555555", api_key: KEY },
    { agency_uid: "not a uid!", api_key: KEY },
    { ...FIELDS, api_key: "bad key\n" },
    { ...FIELDS, booking_url: "http://casa-azul.example/book" },
    { ...FIELDS, booking_url: "https://user:pw@casa-azul.example" },
  ];
  for (const fields of refused) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
});

test("connect: an account whose prices cannot be passed on safely is refused with the reason", async () => {
  const app = makeApp({ pms: fakePms({ currency: "HUF" }) });
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /HUF/);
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

test("units: the active single properties, as plain text; a hotel and a switched-off property are left out", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: VILLA, name: "Villa Azul", max_guests: 6, bedrooms: 3 },
      { id: STUDIO, name: "Garden studio", max_guests: 2, bedrooms: 1 },
    ],
  });
});

test("units: the properties list is followed by cursor, at most two pages", async () => {
  const app = makeApp({ pms: fakePms({ pageSize: 1 }) });
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/units", { token });
  assert.deepEqual(r.json.units.map((u: { id: string }) => u.id), [VILLA, STUDIO]);
  const pages = app.pms.to("/properties");
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map((c) => c.query.get("_cursor")), [null, "1"]);
  assert.ok(pages.every((c) => c.query.get("agencyUid") === AGENCY && c.query.get("_limit") === "50"));
});

test("calendar: one entry for every day asked about, prices in minor units, a taken night closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.pms.leads.set("L1", { uid: "L1", property: VILLA, from: "2027-04-13", to: "2027-04-14", status: "BOOKED" });
  const r = await app.bizplug.call("GET", `/v1/calendar?unit=${VILLA}&from=2027-04-12&to=2027-04-17`, { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: VILLA, currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-13", available: false, min_nights: 2, closed_to_arrival: true },
    { date: "2027-04-14", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-15", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-16", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-17", available: true, price: 28800, min_nights: 2 },
  ]);
  const asked = app.pms.to("/property-calendar")[0];
  assert.deepEqual([asked.query.get("from"), asked.query.get("to")], ["2027-04-12", "2027-04-18"], "one day past the last, whichever way Hostfully reads `to`");
  assert.equal((await app.bizplug.call("GET", `/v1/calendar?unit=${VILLA}&from=2027-04-01&to=2027-06-02`, { token })).status, 400, "63 days");
  assert.equal((await app.bizplug.call("GET", `/v1/calendar?unit=${VILLA}&from=2027-04-31&to=2027-05-02`, { token })).status, 400, "not a date");
  const unknown = await app.bizplug.call("GET", "/v1/calendar?unit=castle&from=2027-04-12&to=2027-04-17", { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
});

test("calendar: a day with no arrival or no departure says so", async () => {
  const app = makeApp({ pms: fakePms({ closedToArrival: ["2027-04-13"], closedToDeparture: ["2027-04-14"] }) });
  const r = await app.bizplug.call("GET", `/v1/calendar?unit=${STUDIO}&from=2027-04-12&to=2027-04-14`, { token: await app.connect() });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 9550 },
    { date: "2027-04-13", available: true, price: 9550, closed_to_arrival: true },
    { date: "2027-04-14", available: true, price: 9550, closed_to_departure: true },
  ]);
});

test("calendar: a price in another currency than the agency's is never open", async () => {
  const pms = fakePms({
    on: (c) => (c.path.includes("/property-calendar/") ? Response.json({ calendar: { entries: [{ date: "2027-04-12", pricing: { currency: "USD", value: 240 }, availability: { unavailable: false } }, { date: "2027-04-13", pricing: { currency: "EUR", value: 240.005 }, availability: { unavailable: false } }] } }) : undefined),
  });
  const app = makeApp({ pms });
  const r = await app.bizplug.call("GET", `/v1/calendar?unit=${VILLA}&from=2027-04-12&to=2027-04-13`, { token: await app.connect() });
  assert.deepEqual(r.json.days.map((d: { available: boolean }) => d.available), [false, false]);
});

test("calendar: BizPlug's twenty calendars at once read the agency once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.pms.to("/agencies/").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? VILLA : STUDIO}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.pms.to("/agencies/").length - before, 1);
  assert.equal(app.pms.to("/property-calendar").length, 20);
});

test("quote: Hostfully's own total, signed, for exactly the stay asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  assert.equal(q.answer.offer.kind, "signed_verified_stay_offer");
  // Signed with the key the adapter publishes, and the envelope's offer is what was signed.
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, booking, ...rest } = q.offer;
  assert.deepEqual(rest, {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: "hostfully.adapter.example",
    node_id: "hostfully",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: VILLA, adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: VILLA, name: "Villa Azul" },
    availability: { available: true },
    price: { currency: "EUR", agent_total: STAY_TOTAL, minor_unit: true, exact: true },
  });
  assert.deepEqual(booking, { checkout: ["host_confirms"] });
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  assert.equal(app.memory.size, 2, "a quote writes nothing: only the two signatures used so far are remembered");

  // What Hostfully was asked: the agency, the property, the dates, everyone as `guests` and the children among them.
  const asked = app.pms.to("/quotes");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].body, { agencyUid: AGENCY, propertyUid: VILLA, checkInDate: "2027-04-12", checkOutDate: "2027-04-15", guests: 3, childrenCount: 1 });
});

test("quote: a stay that cannot be had is signed as unavailable, and a price that is not exact is not quoted", async () => {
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
  app.pms.leads.set("L1", { uid: "L1", property: VILLA, from: "2027-04-14", to: "2027-04-16", status: "PENDING" });
  assert.equal(await reason(STAY), "dates_unavailable");
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "castle" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, check_out: STAY.check_in } })).status, 400);

  // A total with a third of a cent in it: never rounded into a signed price.
  const odd = makeApp({ pms: fakePms({ on: (c) => (c.path === "/api/v3.3/quotes" ? Response.json({ quote: { totalAmount: 789.333, currency: "EUR" } }) : undefined) }) });
  const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
  assert.equal(q.json.state, "unknown");
  assert.equal(q.json.offer, undefined);
});

test("quote: no arrival, no departure and a maximum stay are enforced here, because BizPlug does not yet", async () => {
  const reasonOf = async (app: App, stay: Record<string, unknown>) => {
    const q = await quoteFor(app, await app.connect(), stay);
    assert.equal(q.answer.state, "unavailable");
    return q.offer.availability.reason;
  };
  assert.equal(await reasonOf(makeApp({ pms: fakePms({ closedToArrival: ["2027-04-12"] }) }), STAY), "closed_to_arrival");
  assert.equal(await reasonOf(makeApp({ pms: fakePms({ closedToDeparture: ["2027-04-15"] }) }), STAY), "closed_to_departure");
  // A closed arrival on another day than the arrival does not matter, nor does a closed departure on another day.
  const fine = makeApp({ pms: fakePms({ closedToArrival: ["2027-04-13"], closedToDeparture: ["2027-04-14"] }) });
  assert.equal((await quoteFor(fine, await fine.connect())).answer.state, "quoteable");
  const capped = makeApp({
    pms: fakePms({
      on: (c) => {
        if (!c.path.includes("/property-calendar/")) return undefined;
        const entries = [12, 13, 14, 15].map((d) => ({ date: `2027-04-${d}`, availability: { unavailable: false, availableForCheckIn: true, availableForCheckOut: true, minimumStayLength: 1, maximumStayLength: 2 }, pricing: { currency: "EUR", value: 240 } }));
        return Response.json({ calendar: { entries } });
      },
    }),
  });
  assert.equal(await reasonOf(capped, STAY), "above_maximum_stay");
});

test("quote: a calendar that does not cover the stay, a deposit in the total, or another currency is `unknown`", async () => {
  const unknownWith = async (on: (c: { path: string }) => Response | undefined) => {
    const app = makeApp({ pms: fakePms({ on }) });
    const token = await app.connect();
    const q = await app.bizplug.call("POST", "/v1/quote", { token, body: STAY });
    assert.equal(q.status, 200, q.text);
    assert.equal(q.json.state, "unknown");
    assert.equal(q.json.offer, undefined);
    return q.json.reason as string;
  };
  assert.match(await unknownWith((c) => (c.path.includes("/property-calendar/") ? Response.json({ calendar: { entries: [{ date: "2027-04-12", availability: { unavailable: false }, pricing: { currency: "EUR", value: 240 } }] } }) : undefined)), /did not cover/);
  assert.match(await unknownWith((c) => (c.path === "/api/v3.3/quotes" ? Response.json({ quote: { totalAmount: 889, currency: "EUR", includeSecurityDepositInTotal: true, securityDeposit: 100 } }) : undefined)), /security deposit/);
  assert.match(await unknownWith((c) => (c.path === "/api/v3.3/quotes" ? Response.json({ quote: { totalAmount: 789, currency: "USD" } }) : undefined)), /another currency/);
});

test("book host_confirms: one quote makes one request, however often it is sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.state, "requested");
  assert.match(first.json.id, /^[A-Za-z0-9_-]{23,128}$/);
  const [again, twice] = await Promise.all([app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") }), app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })]);
  assert.deepEqual([again.json, twice.json], [first.json, first.json]);
  const sent = leadsMade(app);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, {
    agencyUid: AGENCY,
    propertyUid: VILLA,
    checkInLocalDate: "2027-04-12",
    checkOutLocalDate: "2027-04-15",
    status: "PENDING",
    guestInformation: { firstName: "Ana", lastName: "Silva", email: "ana@example.com", phoneNumber: "+351 912 345 678", adultCount: 2, childrenCount: 1 },
    notes: "Booking request from the BizPlug plug-in. Quoted 789 EUR, not paid. Accept or decline it in Hostfully.",
  });
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json, { state: "requested", id: first.json.id });
  // The same quote cannot become anything else, and a request has nothing to confirm or release.
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("bizplug_checkout") })).status, 400);
  assert.equal((await app.bizplug.call("POST", `/v1/book/${first.json.id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_1", amount: STAY_TOTAL, currency: "EUR" } } })).status, 400);
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).status, 400);

  // Two calls for one new quote at the same moment: one makes the request, the other is told to come back for it.
  const studio = await quoteFor(app, token, { ...STAY, unit: STUDIO, children: 0 });
  const race = await Promise.all([app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") }), app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") })]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 503]);
  assert.equal(leadsMade(app).length, 2, "one for the villa, one for the studio");
  const won = race.find((r) => r.status === 200)!;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") })).json, won.json);
});

test("a request's state follows the lead: accepted is confirmed, declined is declined", async () => {
  const app = makeApp();
  const token = await app.connect();
  const made = await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("host_confirms") });
  const id = made.json.id as string;
  const lead = [...app.pms.leads.values()][0];
  const state = async () => (await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json;
  assert.deepEqual(await state(), { state: "requested", id });
  lead.status = "BOOKED";
  assert.deepEqual(await state(), { state: "confirmed", id, reservation_id: lead.uid });
  for (const status of ["DECLINED", "CANCELLED", "CLOSED"]) {
    lead.status = status;
    assert.deepEqual(await state(), { state: "declined", id }, status);
  }
  lead.status = "SOMETHING_NEW";
  assert.equal((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).status, 503, "a status nobody documented is not guessed at");
});

test("book: a stay taken since the quote answers 409, and nothing is left claimed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  app.pms.leads.set("L1", { uid: "L1", property: VILLA, from: "2027-04-13", to: "2027-04-14", status: "BOOKED" });
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  assert.equal(leadsMade(app).length, 0, "the calendar said no first: nothing was sent");
  // The quote is free again: when the night opens, the same quote books.
  app.pms.leads.delete("L1");
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
});

test("book: a 409 from Hostfully itself is the same answer", async () => {
  const app = makeApp({ pms: fakePms({ on: (c) => (c.method === "POST" && c.path === "/api/v3.3/leads" ? new Response("{}", { status: 409 }) : undefined) }) });
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("host_confirms") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
});

test("book: when Hostfully does not say whether it made the request, the quote waits and never books twice", async () => {
  let fail = true;
  const pms = fakePms({ on: (c) => (fail && c.method === "POST" && c.path === "/api/v3.3/leads" ? new Response("oops", { status: 502 }) : undefined) });
  const app: App = makeApp({ pms });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).status, 503);
  fail = false;
  const soon = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(soon.status, 503, "within two minutes the same quote is not sent again");
  assert.equal(soon.headers.get("retry-after"), "5");
  assert.equal(pms.to("/leads").length, 1);
  app.time.advance(2 * 60_000 + 1000);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
  assert.equal(pms.to("/leads").length, 2);
});

test("book: only a quote this adapter signed for this connection, still valid and for the same stay", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400);
  await refused(q.body("host_confirms"), other);
  await refused({ ...q.body("host_confirms"), check_out: "2027-04-16" });
  await refused({ ...q.body("host_confirms"), adults: 3 });
  await refused({ ...q.body("host_confirms"), offer: `${q.jws.slice(0, -3)}AAA` });
  await refused(q.body("partner_link"));
  await refused({ ...q.body("host_confirms"), guest: { name: "Ana Silva" } });
  const full = await quoteFor(app, token, { ...STAY, adults: 6, children: 1 });
  await refused(full.body("host_confirms"));
  app.time.advance(11 * 60_000);
  await refused(q.body("host_confirms"));
  assert.equal(leadsMade(app).length, 0);
});

test("a booking id opens only for the connection it was made for", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const made = await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("host_confirms") });
  const id = made.json.id as string;
  for (const call of [app.bizplug.call("GET", `/v1/book/${id}`, { token: other }), app.bizplug.call("GET", "/v1/book/lead-1001", { token }), app.bizplug.call("GET", `/v1/book/${id.slice(0, -2)}AA`, { token })])
    assert.equal((await call).status, 404);
});

test("partner_link: the guest is sent through a link only this adapter can make, to the business's own page", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "https://casa-azul.example/book?lang=en&p={property_id}&in={check_in}&out={check_out}&g={guests}" });
  const q = await quoteFor(app, token);
  assert.deepEqual(q.offer.booking.checkout, ["partner_link", "host_confirms"]);
  const link = q.offer.booking.direct_booking_url as string;
  assert.ok(link.startsWith(`${BASE}/go/`));
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), `https://casa-azul.example/book?lang=en&p=${VILLA}&in=2027-04-12&out=2027-04-15&g=3`);
  assert.equal((await app.bizplug.browse(`${link.slice(BASE.length, -4)}AAAA`)).status, 404, "a link nobody made");
  // The link ends with the connection.
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404);
});

test("disconnect ends the token; a key Hostfully stopped taking answers 401, so the business is told", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200, "another connection is untouched");

  app.pms.revoke(KEY);
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /connect the account again/);
});

test("Hostfully's trouble is a 503, never a guess: no answer, a rate limit, an answer in another form", async () => {
  let mode = "";
  const pms = fakePms({
    on: (c) => {
      if (!c.path.includes("/property-calendar/")) return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return new Response("{}", { status: 429, headers: { "retry-after": "17" } });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "shape") return Response.json({ calendar: { entries: "soon" } });
      return undefined;
    },
  });
  const app = makeApp({ pms });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "shape"]) {
    const r = await app.bizplug.call("GET", `/v1/calendar?unit=${VILLA}&from=2027-04-12&to=2027-04-14`, { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance"), "nothing of Hostfully's answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
  }
});

test("no database: another instance with the same two secrets serves a token, books a quote and reads a booking it never saw", async () => {
  const shared = secrets();
  const pms = fakePms();
  const a: App = makeApp({ env: shared, pms });
  const b = makeApp({ env: shared, pms, store: a.store, time: a.time });
  const token = await a.connect();
  const q = await quoteFor(a, token);
  const made = await b.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(made.json.state, "requested");
  assert.deepEqual((await a.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json, made.json, "the first instance answers the booking the second made");
  assert.equal((await a.bizplug.call("GET", `/v1/book/${made.json.id}`, { token })).json.state, "requested");
  // With other secrets, the same token is nobody's.
  assert.equal((await makeApp({ pms }).bizplug.call("GET", "/v1/status", { token })).status, 401);
});
