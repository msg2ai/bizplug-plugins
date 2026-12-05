/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for Smoobu
 * (helpers.ts). Every call here is signed the way BizPlug signs it, and every call to Smoobu is checked for Smoobu's
 * own HMAC signature by the stand-in.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { BASE, KEY, NOW, SECRET, STAY, STAY_TOTAL, USER_ID, fakeSmoobu, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Maria Silva", email: "ana@example.com", phone: "+351 912 345 678" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const creating = (app: App) => app.smoobu.calls.filter((c) => c.method === "POST" && c.path === "/api/reservations");

test("connect: the key and secret are checked with Smoobu, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, api_secret: SECRET } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Smoobu: 2 apartments in EUR");
  const token = r.json.connection_token as string;
  assert.match(token, /^smb_[A-Za-z0-9_-]+$/);
  assert.ok(token.length < 400 && !token.includes(KEY) && !token.includes(SECRET));
  assert.equal(app.memory.size, 1, "nothing is kept but the signature that was used");

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.smoobu.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Smoobu: 2 apartments in EUR", units: 2, billing: { state: "free" } });
  assert.equal(app.smoobu.calls.length, asked);

  for (const fields of [
    {},
    { api_key: KEY },
    { api_key: "", api_secret: SECRET },
    { api_key: "wrong-key", api_secret: SECRET },
    { api_key: KEY, api_secret: "wrong-secret" },
    { api_key: "bad key\n", api_secret: SECRET },
    { api_key: KEY, api_secret: SECRET, booking_url: "http://casa-azul.example/book" },
    { api_key: KEY, api_secret: SECRET, booking_url: "https://user:pw@casa-azul.example" },
    { api_key: KEY, api_secret: SECRET, apartment_ids: "101, villa" },
    { api_key: KEY, api_secret: SECRET, apartment_ids: "101, 999" },
  ]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
});

test("connect: every call to Smoobu is HMAC-signed, and the legacy Api-Key header is never sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  await app.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-12&to=2027-04-14", { token });
  await quoteFor(app, token);
  assert.ok(app.smoobu.calls.length >= 5);
  for (const c of app.smoobu.calls) {
    assert.equal(c.headers["x-api-key"], KEY);
    assert.match(c.headers["x-signature"], /^[A-Za-z0-9+/]+=*$/);
    assert.equal(c.headers["api-key"], undefined);
    assert.ok(!JSON.stringify(c).includes(SECRET), "the secret itself never travels");
  }
  // The rates query is sent sorted and RFC 3986 encoded, as it was signed.
  assert.equal(app.smoobu.to("/api/rates")[0].rawQuery, "apartments%5B%5D=101&end_date=2027-04-14&start_date=2027-04-12");
  assert.deepEqual(app.smoobu.to("/booking/checkApartmentAvailability")[0].body, { arrivalDate: "2027-04-12", departureDate: "2027-04-15", apartments: [101], customerId: USER_ID, guests: 3 });
});

test("connect: apartments in two currencies, or in one that cannot be passed on, are refused with the reason", async () => {
  const two = makeApp({ smoobu: fakeSmoobu({ now: () => NOW, currency: { 101: "EUR", 102: "CHF" } }) });
  const r = await two.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, api_secret: SECRET } } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /EUR and CHF/);
  // Naming the apartments of one currency connects.
  const token = await two.connect({ apartment_ids: "102" });
  assert.equal((await two.bizplug.call("GET", "/v1/units", { token })).json.units.length, 1);

  const huf = makeApp({ smoobu: fakeSmoobu({ now: () => NOW, currency: "HUF" }) });
  assert.equal((await huf.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, api_secret: SECRET } } })).status, 400);
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, api_secret: SECRET } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/units")).status, 401, "no token");
});

test("units: Smoobu's apartments, with their maximum occupancy and bedrooms", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: "101", name: "Villa Azul", max_guests: 6, bedrooms: 3 },
      { id: "102", name: "Garden studio", max_guests: 2, bedrooms: 1 },
    ],
  });
});

test("calendar: Smoobu's rates for every day asked, prices in minor units, a taken night closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.smoobu.bookings.set(1, { id: 1, apartment: 101, arrival: "2027-04-13", departure: "2027-04-14", type: "reservation" });
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-12&to=2027-04-17", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: "101", currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-13", available: false, min_nights: 2 },
    { date: "2027-04-14", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-15", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-16", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-17", available: true, price: 28800, min_nights: 2 },
  ]);
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-01&to=2027-06-02", { token })).status, 400, "63 days");
  for (const unit of ["999", "villa"]) {
    const unknown = await app.bizplug.call("GET", `/v1/calendar?unit=${unit}&from=2027-04-12&to=2027-04-17`, { token });
    assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
  }

  // A day Smoobu leaves out, or prices with null, is not open.
  const gaps = makeApp({ smoobu: fakeSmoobu({ now: () => NOW, on: (c) => (c.path === "/api/rates" ? Response.json({ data: { "101": { "2027-04-12": { price: null, min_length_of_stay: null, available: 1 } } } }) : undefined) }) });
  const g = await gaps.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-12&to=2027-04-13", { token: await gaps.connect() });
  assert.deepEqual(g.json.days, [{ date: "2027-04-12", available: false }, { date: "2027-04-13", available: false }]);
});

test("calendar: BizPlug's twenty calendars at once read the apartments once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(6 * 60_000);
  const before = app.smoobu.to("/api/apartments").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "101" : "102"}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.smoobu.to("/api/apartments").length - before, 3, "the list once, and each of the two apartments once");
  assert.equal(app.smoobu.to("/api/rates").length, 20);
});

test("quote: Smoobu's own price for the stay, signed, for exactly the stay asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  assert.equal(q.answer.offer.kind, "signed_verified_stay_offer");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, booking, ...rest } = q.offer;
  assert.deepEqual(rest, {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: "smoobu.adapter.example",
    node_id: "smoobu",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: "101", adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "101", name: "Villa Azul" },
    availability: { available: true },
    price: { currency: "EUR", agent_total: STAY_TOTAL, minor_unit: true, exact: true },
  });
  assert.deepEqual(booking, { checkout: ["host_confirms"] });
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  assert.equal(app.memory.size, 2, "a quote writes nothing: only the two signatures used so far are remembered");
});

test("quote: a stay Smoobu refuses is signed unavailable with its reason; anything unclear is unknown", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable", JSON.stringify(q.answer));
    assert.equal(q.offer.availability.available, false);
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  assert.equal(await reason({ ...STAY, adults: 6, children: 1 }), "too_many_guests");
  assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
  app.smoobu.bookings.set(1, { id: 1, apartment: 101, arrival: "2027-04-14", departure: "2027-04-16", type: "reservation" });
  assert.equal(await reason(STAY), "dates_unavailable");
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "999" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, check_out: STAY.check_in } })).status, 400);

  // Every other code Smoobu documents is a reason of its own.
  for (const [code, why] of [[402, "closed_to_arrival"], [403, "below_minimum_lead_time"], [404, "below_minimum_gap_between_bookings"]] as const) {
    const coded = makeApp({ smoobu: fakeSmoobu({ now: () => NOW, on: (c) => (c.path.startsWith("/booking/") ? Response.json({ availableApartments: [], prices: [], errorMessages: { "101": { errorCode: code, message: "..." } } }) : undefined) }) });
    const q = await coded.bizplug.call("POST", "/v1/quote", { token: await coded.connect(), body: STAY });
    assert.equal(q.json.offer.offer.availability.reason, why);
  }

  const answering = (body: unknown) => makeApp({ smoobu: fakeSmoobu({ now: () => NOW, on: (c) => (c.path.startsWith("/booking/") ? Response.json(body) : undefined) }) });
  for (const body of [
    // Not available, no reason, and every night free in the rates: Smoobu's reason is not known.
    { availableApartments: [], prices: [], errorMessages: [] },
    // A total with a third of a cent in it: never rounded into a signed price.
    { availableApartments: [101], prices: { "101": { price: 780.333, currency: "EUR" } }, errorMessages: [] },
    // A price in another currency than the apartment's.
    { availableApartments: [101], prices: { "101": { price: 780, currency: "USD" } }, errorMessages: [] },
  ]) {
    const odd = answering(body);
    const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
    assert.equal(q.json.state, "unknown", JSON.stringify(body));
    assert.equal(q.json.offer, undefined);
  }
});

test("book host_confirms: one quote makes one unpaid Smoobu reservation, however often it is sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.state, "requested");
  assert.match(first.json.id, /^[A-Za-z0-9_-]{20,128}$/);
  const [again, twice] = await Promise.all([app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") }), app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })]);
  assert.deepEqual([again.json, twice.json], [first.json, first.json]);
  assert.equal(creating(app).length, 1);
  assert.deepEqual(creating(app)[0].body, {
    arrivalDate: "2027-04-12",
    departureDate: "2027-04-15",
    apartmentId: 101,
    firstName: "Ana Maria",
    lastName: "Silva",
    email: "ana@example.com",
    phone: "+351 912 345 678",
    adults: 2,
    children: 1,
    price: 780,
    priceStatus: 0,
    notice: "Booking request from the BizPlug plug-in. Quoted 780 EUR, not paid. Keep this booking to accept the request, or cancel it to decline.",
  });
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json, { state: "requested", id: first.json.id });
  // The host cancels it in Smoobu: the request was declined.
  app.smoobu.cancel(906);
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json, { state: "declined", id: first.json.id });
  // There is no hold: nothing to confirm or release, and no bizplug_checkout.
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("bizplug_checkout") })).status, 400);
  assert.equal((await app.bizplug.call("POST", `/v1/book/${first.json.id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_1", amount: STAY_TOTAL, currency: "EUR" } } })).status, 400);
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).status, 400);

  // Two calls for one new quote at the same moment: one makes the reservation, the other is told to come back for it.
  const studio = await quoteFor(app, token, { ...STAY, unit: "102", children: 0 });
  const race = await Promise.all([app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") }), app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") })]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 503]);
  assert.equal(creating(app).length, 2, "one for the villa, one for the studio");
  const won = race.find((r) => r.status === 200)!;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") })).json, won.json);
});

test("book: a stay taken since the quote answers 409, nothing is created, and nothing is left claimed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  app.smoobu.bookings.set(1, { id: 1, apartment: 101, arrival: "2027-04-13", departure: "2027-04-14", type: "reservation" });
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  assert.equal(creating(app).length, 0);
  app.smoobu.bookings.delete(1);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
});

test("book: when Smoobu does not say whether it made the reservation, the quote waits and never books twice", async () => {
  let fail = true;
  const smoobu = fakeSmoobu({ now: () => app.time.now(), on: (c) => (fail && c.method === "POST" && c.path === "/api/reservations" ? new Response("oops", { status: 502 }) : undefined) });
  const app: App = makeApp({ smoobu });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).status, 503);
  fail = false;
  const soon = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(soon.status, 503, "within two minutes the same quote is not sent again");
  assert.equal(soon.headers.get("retry-after"), "5");
  assert.equal(creating(app).length, 1);
  app.time.advance(2 * 60_000 + 1000);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
  assert.equal(creating(app).length, 2);
});

test("book: Smoobu refusing the reservation (400) gives the quote back at once", async () => {
  let refuse = true;
  const smoobu = fakeSmoobu({ now: () => app.time.now(), on: (c) => (refuse && c.path === "/api/reservations" ? Response.json({ status: 400, title: "Bad Request", detail: "Failed validation" }, { status: 400 }) : undefined) });
  const app: App = makeApp({ smoobu });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
  assert.ok(!r.text.includes("Failed validation"));
  refuse = false;
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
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
  assert.equal(creating(app).length, 0);
});

test("a booking id opens only for the connection it was made for", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const made = await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("host_confirms") });
  const id = made.json.id as string;
  for (const call of [app.bizplug.call("GET", `/v1/book/${id}`, { token: other }), app.bizplug.call("GET", `/v1/book/906`, { token }), app.bizplug.call("GET", `/v1/book/${id.slice(0, -2)}AA`, { token })])
    assert.equal((await call).status, 404);
});

test("partner_link: the guest is sent through a link only this adapter can make, to the business's own page", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "https://casa-azul.example/book/{apartment_id}?from={check_in}&to={check_out}&guests={guests}" });
  const q = await quoteFor(app, token);
  assert.deepEqual(q.offer.booking.checkout, ["partner_link", "host_confirms"]);
  const link = q.offer.booking.direct_booking_url as string;
  assert.ok(link.startsWith(`${BASE}/go/`));
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://casa-azul.example/book/101?from=2027-04-12&to=2027-04-15&guests=3");
  assert.equal((await app.bizplug.browse(`${link.slice(BASE.length, -4)}AAAA`)).status, 404, "a link nobody made");
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404, "the link ends with the connection");

  // A page without placeholders is opened as it is.
  const plainPage = await app.connect({ booking_url: "https://casa-azul.example/book" });
  const p = await quoteFor(app, plainPage);
  const plainGo = await app.bizplug.browse((p.offer.booking.direct_booking_url as string).slice(BASE.length));
  assert.equal(plainGo.headers.get("location"), "https://casa-azul.example/book");
});

test("disconnect ends the token; a key Smoobu stopped taking answers 401, so the business is told", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200, "another connection is untouched");

  app.smoobu.revoke(KEY);
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /connect the account again/);
});

test("Smoobu's trouble is a 503, never a guess: no answer, a rate limit, an answer in another form", async () => {
  let mode = "";
  const smoobu = fakeSmoobu({
    now: () => app.time.now(),
    on: (c) => {
      if (c.path !== "/api/rates") return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return new Response("{}", { status: 429, headers: { "x-ratelimit-retry-after": String(Math.floor(app.time.now() / 1000) + 17) } });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "shape") return Response.json({ data: { "101": "soon" } });
      if (mode === "500") return Response.json({ status: 500, title: "Internal Server Error", detail: "Apartment not found for this user" }, { status: 500 });
      return undefined;
    },
  });
  const app: App = makeApp({ smoobu });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "shape", "500"]) {
    const r = await app.bizplug.call("GET", "/v1/calendar?unit=101&from=2027-04-12&to=2027-04-14", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance") && !r.text.includes("Apartment not found"), "nothing of Smoobu's answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
  }
});

test("no database: another instance with the same two secrets serves a token, books a quote and reads a booking it never saw", async () => {
  const shared = secrets();
  const smoobu = fakeSmoobu({ now: () => a.time.now() });
  const a: App = makeApp({ env: shared, smoobu });
  const b = makeApp({ env: shared, smoobu, store: a.store, time: a.time });
  const token = await a.connect();
  const q = await quoteFor(a, token);
  const made = await b.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(made.json.state, "requested");
  assert.deepEqual((await a.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json, made.json, "the first instance answers the booking the second made");
  assert.equal((await a.bizplug.call("GET", `/v1/book/${made.json.id}`, { token })).json.state, "requested");
  assert.equal((await makeApp({ smoobu }).bizplug.call("GET", "/v1/status", { token })).status, 401, "with other secrets, the same token is nobody's");
});
