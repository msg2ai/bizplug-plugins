/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for Beds24
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { BASE, CODE, STAY, STAY_TOTAL, fakeBeds24, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Maria Silva", email: "ana@example.com", phone: "+351 912 345 678" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const posted = (app: App) => app.pms.calls.filter((c) => c.method === "POST" && c.path === "/bookings");

test("connect: the invite code becomes a refresh token sealed in the connection token, and is used once", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { invite_code: CODE } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Beds24: 2 room types in EUR");
  const token = r.json.connection_token as string;
  assert.match(token, /^bds_[A-Za-z0-9_-]+$/);
  const refresh = [...app.pms.refreshTokens.keys()][0];
  assert.ok(token.length < 600 && !token.includes(refresh) && !token.includes(CODE));
  assert.equal(app.pms.to("/authentication/setup")[0].headers.code, CODE);

  // BizPlug asks for the status right after connecting: answered from what was just read, with the token Beds24 gave.
  const asked = app.pms.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Beds24: 2 room types in EUR", units: 2, billing: { state: "free" } });
  assert.equal(app.pms.calls.length, asked);

  // The code works once, as Beds24's do.
  const again = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { invite_code: CODE } } });
  assert.deepEqual([again.status, again.json.error.code], [400, "invalid_request"]);
  assert.match(again.json.error.message, /works once/);
  for (const fields of [{}, { invite_code: "" }, { invite_code: "bad code\n" }, { invite_code: "invite-code-2", room_ids: "villa" }, { invite_code: "invite-code-2", booking_url: "http://casa-azul.example/book" }, { invite_code: "invite-code-2", booking_url: "https://user:pw@casa-azul.example" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
  }
  assert.equal(app.pms.to("/authentication/setup").length, 2, "a form that is wrong spends no invite code");
});

test("connect: a code without the scopes, rooms that do not exist, or a currency that cannot be passed on is refused, and its refresh token ended", async () => {
  const narrow = makeApp({ pms: fakeBeds24({ scopes: ["read:bookings"] }) });
  const a = await narrow.bizplug.call("POST", "/v1/connect", { body: { fields: { invite_code: CODE } } });
  assert.equal(a.status, 400);
  assert.match(a.json.error.message, /read:properties and read:inventory/);
  assert.equal(narrow.pms.refreshTokens.size, 0, "the refresh token was deleted at Beds24 again");

  const app = makeApp();
  const b = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { invite_code: CODE, room_ids: "501, 999" } } });
  assert.equal(b.status, 400);
  assert.match(b.json.error.message, /999/);
  assert.equal(app.pms.refreshTokens.size, 0);

  const huf = makeApp({ pms: fakeBeds24({ currency: "HUF" }) });
  const c = await huf.bizplug.call("POST", "/v1/connect", { body: { fields: { invite_code: CODE } } });
  assert.equal(c.status, 400);
  assert.match(c.json.error.message, /currency/);
});

test("connect: read-only access offers no booking request; chosen rooms only", async () => {
  const app = makeApp({ pms: fakeBeds24({ scopes: ["read:properties", "read:inventory"] }) });
  const token = await app.connect({ room_ids: "501" });
  assert.deepEqual((await app.bizplug.call("GET", "/v1/units", { token })).json, { units: [{ id: "501", name: "Villa Azul", max_guests: 6 }] });
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  assert.deepEqual(q.offer.booking, { checkout: [] });
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { invite_code: CODE } }, signature: false })).status, 401);
  assert.equal(app.pms.to("/authentication/setup").length, 0, "an unsigned connect spends no invite code");
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
});

test("units: one unit per Beds24 room type, as plain text", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, { units: [{ id: "501", name: "Villa Azul", max_guests: 6 }, { id: "502", name: "Garden studio", max_guests: 2 }] });
  assert.equal(app.pms.to("/properties")[0].query.get("includeAllRooms"), "true");
});

test("calendar: one entry per day, price1 in minor units, a booked or blacked-out night closed, arrival rules passed on", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.pms.bookings.set(1, { id: 1, roomId: 501, arrival: "2027-04-13", departure: "2027-04-14", status: "confirmed" });
  app.pms.overrides.set("501:2027-04-15", "blackout");
  app.pms.overrides.set("501:2027-04-16", "noCheckIn");
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=501&from=2027-04-12&to=2027-04-17", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: "501", currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-13", available: false, min_nights: 2 },
    { date: "2027-04-14", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-15", available: false, min_nights: 2 },
    { date: "2027-04-16", available: true, price: 24000, min_nights: 2, closed_to_arrival: true },
    { date: "2027-04-17", available: true, price: 28800, min_nights: 2 },
  ]);
  const asked = app.pms.to("/inventory/rooms/calendar")[0].query;
  assert.deepEqual([asked.get("roomId"), asked.get("startDate"), asked.get("endDate"), asked.get("includePrices"), asked.get("includeNumAvail")], ["501", "2027-04-12", "2027-04-17", "true", "true"]);
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=501&from=2027-04-01&to=2027-06-02", { token })).status, 400, "63 days");
  const unknown = await app.bizplug.call("GET", "/v1/calendar?unit=999&from=2027-04-12&to=2027-04-17", { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
});

test("calendar: Beds24's runs of days are read day by day; twenty calendars at once read the account once", async () => {
  const runs = fakeBeds24({
    on: (c) =>
      c.path === "/inventory/rooms/calendar"
        ? Response.json({ success: true, type: "calendar", count: 1, pages: { nextPageExists: false }, data: [{ roomId: 501, propertyId: 301, calendar: [{ from: "2027-04-10", to: "2027-04-13", numAvail: 1, minStay: 2, price1: 240 }, { from: "2027-04-14", to: "2027-04-20", numAvail: 0, price1: 240 }] }] })
        : undefined,
  });
  const app = makeApp({ pms: runs });
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=501&from=2027-04-12&to=2027-04-15", { token });
  assert.deepEqual(r.json.days.map((d: { available: boolean }) => d.available), [true, true, false, false]);

  app.time.advance(6 * 60_000);
  const before = runs.to("/properties").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "501" : "502"}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(runs.to("/properties").length - before, 1);
});

test("quote: Beds24's own offer price, signed, for exactly the stay asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, ...rest } = q.offer;
  assert.deepEqual(rest, {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: "beds24.adapter.example",
    node_id: "beds24",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: "501", adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "501", name: "Villa Azul" },
    availability: { available: true },
    price: { currency: "EUR", agent_total: STAY_TOTAL, minor_unit: true, exact: true },
    rules: { check_in_time: "15:00", check_out_time: "11:00" },
    booking: { checkout: ["host_confirms"] },
  });
  assert.ok(typeof offer_id === "string");
  const asked = app.pms.to("/inventory/rooms/offers")[0].query;
  assert.deepEqual([asked.get("arrival"), asked.get("departure"), asked.get("numAdults"), asked.get("numChildren")], ["2027-04-12", "2027-04-15", "2", "1"]);
});

test("quote: a stay that cannot be had is signed as unavailable with the reason; a price that is not exact is not quoted", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable", JSON.stringify(stay));
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  assert.equal(await reason({ ...STAY, adults: 6, children: 1 }), "too_many_guests");
  assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
  app.pms.overrides.set("501:2027-04-12", "noCheckIn");
  assert.equal(await reason(STAY), "closed_to_arrival");
  app.pms.overrides.clear();
  app.pms.overrides.set("501:2027-04-15", "noCheckOut");
  assert.equal(await reason(STAY), "closed_to_departure");
  app.pms.overrides.clear();
  app.pms.bookings.set(1, { id: 1, roomId: 501, arrival: "2027-04-14", departure: "2027-04-16", status: "request" });
  assert.equal(await reason(STAY), "dates_unavailable");

  const odd = makeApp({ pms: fakeBeds24({ on: (c) => (c.path === "/inventory/rooms/offers" ? Response.json({ success: true, data: [{ roomId: 501, offers: [{ offerId: 1, price: 789.333, unitsAvailable: 1 }] }] }) : undefined) }) });
  const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
  assert.equal(q.json.state, "unknown");
  assert.equal(q.json.offer, undefined);

  const two = makeApp({ pms: fakeBeds24({ on: (c) => (c.path === "/inventory/rooms/offers" ? Response.json({ success: true, data: [{ roomId: 501, offers: [{ offerId: 2, price: 700, unitsAvailable: 1 }, { offerId: 3, price: 800, unitsAvailable: 1 }] }] }) : undefined) }) });
  assert.equal((await two.bizplug.call("POST", "/v1/quote", { token: await two.connect(), body: STAY })).json.state, "unknown", "no guess between two offers");
});

test("book host_confirms: one quote makes one booking request in Beds24, with the quoted price, however often it is sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.state, "requested");
  const [again, twice] = await Promise.all([app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") }), app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })]);
  assert.deepEqual([again.json, twice.json], [first.json, first.json]);
  assert.equal(posted(app).length, 1);
  assert.deepEqual(posted(app)[0].body, [
    {
      roomId: 501,
      arrival: "2027-04-12",
      departure: "2027-04-15",
      numAdult: 2,
      numChild: 1,
      firstName: "Ana Maria",
      lastName: "Silva",
      email: "ana@example.com",
      phone: "+351 912 345 678",
      price: 789,
      notes: "Booking request from a BizPlug plug-in. Quoted 789 EUR. Nothing was paid: confirm or cancel it in Beds24.",
      status: "request",
      actions: { checkAvailability: true },
    },
  ]);
  const id = first.json.id as string;
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json, { state: "requested", id });
  app.pms.bookings.get(7001)!.status = "confirmed";
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json, { state: "confirmed", id, reservation_id: "7001" });
  app.pms.bookings.get(7001)!.status = "cancelled";
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json, { state: "declined", id });
  // A request is not a hold: nothing to confirm or release here.
  assert.equal((await app.bizplug.call("POST", `/v1/book/${id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_1", amount: STAY_TOTAL, currency: "EUR" } } })).status, 400);
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${id}`, { token })).status, 400);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("bizplug_checkout") })).status, 400, "no hold is offered");
});

test("book: a stay taken since the quote answers 409, and the quote stays free", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  app.pms.bookings.set(1, { id: 1, roomId: 501, arrival: "2027-04-13", departure: "2027-04-14", status: "confirmed" });
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  app.pms.bookings.delete(1);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
});

test("book: when Beds24 does not say whether it made the booking, the quote waits and never books twice", async () => {
  let fail = true;
  const pms = fakeBeds24({ now: () => app.time.now(), on: (c) => (fail && c.method === "POST" && c.path === "/bookings" ? new Response("oops", { status: 502 }) : undefined) });
  const app: App = makeApp({ pms });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).status, 503);
  fail = false;
  const soon = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(soon.status, 503, "within two minutes the same quote is not sent again");
  assert.equal(posted(app).length, 1);
  app.time.advance(2 * 60_000 + 1000);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
});

test("book: only a quote this adapter signed for this connection, still valid and for the same stay; ids open for their connection only", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400);
  await refused(q.body("host_confirms"), other);
  await refused({ ...q.body("host_confirms"), check_out: "2027-04-16" });
  await refused({ ...q.body("host_confirms"), offer: `${q.jws.slice(0, -3)}AAA` });
  await refused(q.body("partner_link"));
  await refused({ ...q.body("host_confirms"), guest: { name: "Ana Silva" } });
  app.time.advance(11 * 60_000);
  await refused(q.body("host_confirms"));
  assert.equal(posted(app).length, 0);

  const fresh = await quoteFor(app, token);
  const made = await app.bizplug.call("POST", "/v1/book", { token, body: fresh.body("host_confirms") });
  assert.equal((await app.bizplug.call("GET", `/v1/book/${made.json.id}`, { token: other })).status, 404);
});

test("partner_link: the guest goes through a link only this adapter can make, to the business's page with the stay filled in", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "https://casa-azul.example/book?room={room_id}&in={check_in}&out={check_out}&guests={guests}" });
  const q = await quoteFor(app, token);
  assert.deepEqual(q.offer.booking.checkout, ["partner_link", "host_confirms"]);
  const link = q.offer.booking.direct_booking_url as string;
  assert.ok(link.startsWith(`${BASE}/go/`));
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://casa-azul.example/book?room=501&in=2027-04-12&out=2027-04-15&guests=3");
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404, "the link ends with the connection");
});

test("access tokens: one per refresh token, kept sealed and reused; renewed once when Beds24 refuses it", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal(app.pms.to("/authentication/token").length, 0, "the token from the invite code is used first");
  for (let i = 0; i < 3; i++) await app.bizplug.call("GET", "/v1/calendar?unit=501&from=2027-04-12&to=2027-04-14", { token });
  assert.equal(app.pms.to("/authentication/token").length, 0);

  app.pms.expireTokens();
  const answers = await Promise.all(Array.from({ length: 5 }, () => app.bizplug.call("GET", "/v1/calendar?unit=501&from=2027-04-12&to=2027-04-14", { token })));
  assert.ok(answers.every((a) => a.status === 200));
  assert.equal(app.pms.to("/authentication/token").filter((c) => c.method === "GET").length, 1, "one renewal for five calls");
  assert.equal(app.pms.to("/authentication/token")[0].headers.refreshToken, [...app.pms.refreshTokens.keys()][0]);

  // A day later the kept token has ended: renewed before it is used.
  app.time.advance(24 * 3600_000);
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=501&from=2027-04-12&to=2027-04-14", { token })).status, 200);
  assert.equal(app.pms.to("/authentication/token").filter((c) => c.method === "GET").length, 2);
});

test("disconnect ends the refresh token at Beds24; a refresh token Beds24 forgot answers 401, so the business is told", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.equal(app.pms.refreshTokens.size, 2);
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal(app.pms.refreshTokens.size, 1, "DELETE /authentication/token");
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200);

  app.pms.forget();
  app.pms.expireTokens();
  app.time.advance(6 * 60_000);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /new invite code/);
});

test("Beds24's trouble is a 503, never a guess: no answer, the credit limit, an answer in another form", async () => {
  let mode = "";
  const pms = fakeBeds24({
    on: (c) => {
      if (c.path !== "/inventory/rooms/calendar") return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return new Response(JSON.stringify({ success: false, type: "error", code: 429, error: "Usage limit exceeded in last 5 minutes" }), { status: 429, headers: { "x-fivemincreditlimit-resetsin": "17" } });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "shape") return Response.json({ success: true, data: "soon" });
      if (mode === "fail") return Response.json({ success: false, type: "error", code: 500, error: "Something" });
      return undefined;
    },
  });
  const app = makeApp({ pms });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "shape", "fail"]) {
    const r = await app.bizplug.call("GET", "/v1/calendar?unit=501&from=2027-04-12&to=2027-04-14", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance"));
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
  }
});

test("no database: another instance with the same two secrets serves a token and answers a booking it never saw", async () => {
  const shared = secrets();
  const pms = fakeBeds24({ now: () => a.time.now() });
  const a: App = makeApp({ env: shared, pms });
  const b = makeApp({ env: shared, pms, store: a.store, time: a.time });
  const token = await a.connect();
  const q = await quoteFor(a, token);
  const made = await b.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(made.json.state, "requested");
  assert.deepEqual((await a.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json, made.json);
  assert.equal((await makeApp({ pms }).bizplug.call("GET", "/v1/status", { token })).status, 401, "other secrets: nobody's token");
});
