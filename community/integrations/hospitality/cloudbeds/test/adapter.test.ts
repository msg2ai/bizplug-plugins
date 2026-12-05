/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for Cloudbeds
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { BASE, ENGINE, KEY, MULTI_KEY, STAY, STAY_TOTAL, fakeCloudbeds, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test("connect: the key is checked with Cloudbeds, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Cloudbeds: Hotel Azul (2 room types)");
  const token = r.json.connection_token as string;
  assert.match(token, /^clb_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  assert.equal(app.memory.size, 1, "nothing is kept but the signature that was used");
  assert.ok(app.cloudbeds.calls.every((c) => c.key === KEY && c.path.startsWith("/api/v1.3/")), "x-api-key on every call, v1.3");

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.cloudbeds.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Cloudbeds: Hotel Azul (2 room types)", units: 2, billing: { state: "free" } });
  assert.equal(app.cloudbeds.calls.length, asked);

  for (const fields of [
    {},
    { api_key: "" },
    { api_key: "cbat_wrong" },
    { api_key: "bad key\n" },
    { api_key: KEY, booking_url: "http://hotel-azul.example/book" },
    { api_key: KEY, booking_url: "https://user:pw@hotel-azul.example" },
    { api_key: KEY, booking_url: "https://{check_in}.example/" },
    { api_key: KEY, property_id: "200002" },
    { api_key: KEY, room_type_ids: "RT101,RT404" },
    { api_key: KEY, room_type_ids: "RT900" },
  ]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
});

test("connect: a key that opens several properties needs the property ID", async () => {
  const app = makeApp();
  const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: MULTI_KEY } } });
  assert.equal(no.status, 400);
  assert.match(no.json.error.message, /2 properties.*200001, 200002/);
  const token = await app.connect({ api_key: MULTI_KEY, property_id: "200001", room_type_ids: "RT102" });
  const units = await app.bizplug.call("GET", "/v1/units", { token });
  assert.deepEqual(units.json.units.map((u: { id: string }) => u.id), ["RT102"]);
});

test("connect: a currency that cannot be passed on, a refused scope, or no booking page is refused with the reason", async () => {
  const huf = makeApp({ cloudbeds: fakeCloudbeds({ currency: "HUF" }) });
  const r = await huf.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /HUF/);

  // A key without read:room: Cloudbeds says so with HTTP 200 and success:false.
  const scopes = makeApp({ cloudbeds: fakeCloudbeds({ on: (c) => (c.method === "getRoomTypes" ? Response.json({ success: false, message: "Access denied for scope read:room" }) : undefined) }) });
  const s = await scopes.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(s.status, 400);
  assert.match(s.json.error.message, /read:room/);
  assert.ok(!s.text.includes("Access denied"), "Cloudbeds' own words are not passed on");

  const noEngine = makeApp({ cloudbeds: fakeCloudbeds({ bookingUrl: null }) });
  const n = await noEngine.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(n.status, 400);
  assert.match(n.json.error.message, /booking_url/);
  assert.equal((await noEngine.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, booking_url: "https://hotel-azul.example/book" } } })).status, 200);
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/units")).status, 401, "no token");
});

test("units: one per room type, plain text, archived room types and ones without a number of guests left out", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: "RT101", name: "Sea view double", max_guests: 3, description: "A double room above the bay.", photos: ["https://h-img.cloudbeds.example/rt101.jpg"] },
      { id: "RT102", name: "Family suite", max_guests: 5 },
    ],
  });
});

test("calendar: the base rate night by night, in minor units; a full, unpriced (0/0) night is closed; restrictions passed on", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.cloudbeds.full.add("RT101 2027-04-13");
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=RT101&from=2027-04-12&to=2027-04-20", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: "RT101", currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 12000, min_nights: 2 },
    { date: "2027-04-13", available: false, min_nights: 2 },
    { date: "2027-04-14", available: true, price: 12000, min_nights: 2 },
    { date: "2027-04-15", available: true, price: 12000, min_nights: 2 },
    { date: "2027-04-16", available: true, price: 12000, min_nights: 2 },
    { date: "2027-04-17", available: true, price: 15000, min_nights: 2 },
    { date: "2027-04-18", available: true, price: 12000, min_nights: 2, closed_to_arrival: true },
    { date: "2027-04-19", available: true, price: 12000, min_nights: 2 },
    { date: "2027-04-20", available: false, min_nights: 2 },
  ]);
  // Only the base rate is read: the rate plan with a ratePlanID (cheaper) is not.
  const asked = app.cloudbeds.to("getRatePlans").at(-1)!.query;
  assert.deepEqual([asked.get("roomTypeID"), asked.get("detailedRates"), asked.get("propertyIDs"), asked.get("startDate"), asked.get("endDate")], ["RT101", "true", "200001", "2027-04-12", "2027-04-21"]);

  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=RT101&from=2027-04-01&to=2027-06-02", { token })).status, 400, "63 days");
  const unknown = await app.bizplug.call("GET", "/v1/calendar?unit=RT404&from=2027-04-12&to=2027-04-17", { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
});

test("calendar: Cloudbeds' 'No rate found' (success:false) is a closed window, not an error", async () => {
  const app = makeApp({ cloudbeds: fakeCloudbeds({ on: (c) => (c.method === "getRatePlans" ? Response.json({ success: false, message: "We are sorry but we could not accommodate your request. No rate found. Please verify roomTypeID or choose fewer number of guests." }) : undefined) }) });
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=RT101&from=2027-04-12&to=2027-04-14", { token: await app.connect() });
  assert.equal(r.status, 200);
  assert.ok(r.json.days.every((d: { available: boolean }) => !d.available));
});

test("calendar: BizPlug's twenty calendars at once read the property once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.cloudbeds.to("getRoomTypes").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "RT101" : "RT102"}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.cloudbeds.to("getRoomTypes").length - before, 1);
  assert.equal(app.cloudbeds.to("getRatePlans").length, 20);
});

test("quote: Cloudbeds' own grand total, signed, for exactly the stay asked, with a link to the booking engine", async () => {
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
    canonical_domain: "cloudbeds.adapter.example",
    node_id: "cloudbeds",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: "RT101", adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "RT101", name: "Sea view double" },
    availability: { available: true },
    price: {
      currency: "EUR",
      agent_total: STAY_TOTAL,
      minor_unit: true,
      exact: true,
      breakdown: [{ date: "2027-04-12", nightly_rate: 13000 }, { date: "2027-04-13", nightly_rate: 13000 }, { date: "2027-04-14", nightly_rate: 13000 }],
      adjustments: [{ label: "Cleaning fee", amount: 2500 }, { label: "City tax", amount: 1500 }, { label: "VAT", amount: 3900 }],
    },
    rules: { check_in_time: "15:00", check_out_time: "11:00" },
  });
  assert.deepEqual(booking.checkout, ["partner_link"]);
  assert.ok(booking.direct_booking_url.startsWith(`${BASE}/go/`));
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  // The guests went to Cloudbeds with the rate, and the sum of its nights went to its fees and taxes.
  assert.deepEqual([app.cloudbeds.to("getRatePlans").at(-1)!.query.get("adults"), app.cloudbeds.to("getRatePlans").at(-1)!.query.get("children")], ["2", "1"]);
  const fees = app.cloudbeds.to("getRoomsFeesAndTaxes")[0].query;
  assert.deepEqual([fees.get("roomsTotal"), fees.get("roomsCount"), fees.get("startDate"), fees.get("endDate"), fees.get("adultsPerRoom"), fees.get("childrenPerRoom")], ["390.00", "1", "2027-04-12", "2027-04-15", "2", "1"]);
  assert.equal(app.memory.size, 2, "a quote writes nothing: only the two signatures used so far are remembered");
});

test("quote: a stay that cannot be had is signed as unavailable, with the reason", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable", JSON.stringify(stay));
    assert.equal(q.offer.availability.available, false);
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  assert.equal(await reason({ ...STAY, adults: 3, children: 1 }), "too_many_guests");
  assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
  assert.equal(await reason({ ...STAY, check_in: "2027-04-18", check_out: "2027-04-20" }), "closed_to_arrival");
  assert.equal(await reason({ ...STAY, check_in: "2027-04-22", check_out: "2027-04-25" }), "closed_to_departure");
  assert.equal(await reason({ ...STAY, check_in: "2027-04-19", check_out: "2027-04-22" }), "dates_unavailable", "an unpriced night");
  app.cloudbeds.full.add("RT101 2027-04-14");
  assert.equal(await reason(STAY), "dates_unavailable");
  assert.equal(app.cloudbeds.to("getRoomsFeesAndTaxes").length, 0, "no total is asked for a stay that cannot be had");
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "RT404" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, check_out: STAY.check_in } })).status, 400);
});

test("quote: a total that is not exact, or parts that do not add up, are never signed as they are", async () => {
  // A grand total with a third of a cent in it: no quote.
  const odd = makeApp({ cloudbeds: fakeCloudbeds({ on: (c) => (c.method === "getRoomsFeesAndTaxes" ? Response.json({ success: true, data: { fees: [], taxes: [], grandTotal: 469.333 } }) : undefined) }) });
  const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
  assert.equal(q.json.state, "unknown");
  assert.equal(q.json.offer, undefined);

  // Taxes included in the rate: the grand total is the rooms total, the tax lines say what is in it. The total is
  // signed; lines that would count the tax twice are left out.
  const inclusive = makeApp({ cloudbeds: fakeCloudbeds({ on: (c) => (c.method === "getRoomsFeesAndTaxes" ? Response.json({ success: true, data: { fees: [], taxes: [{ feeName: "VAT", feeValue: "10", totalTaxes: 35.45 }], roomsTotalWithoutTaxes: 354.55, grandTotal: Number(c.query.get("roomsTotal")) } }) : undefined) }) });
  const i = await quoteFor(inclusive, await inclusive.connect());
  assert.equal(i.offer.price.agent_total, 39000);
  assert.equal(i.offer.price.breakdown.length, 3);
  assert.equal(i.offer.price.adjustments, undefined);
});

test("book partner_link: the guest is sent through a link only this adapter can make, to the business's page or the booking engine", async () => {
  const app = makeApp();
  const engine = await app.connect();
  const e = await quoteFor(app, engine);
  const link = e.offer.booking.direct_booking_url as string;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token: engine, body: e.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), ENGINE);

  const own = await app.connect({ booking_url: "https://hotel-azul.example/book?room={room_type_id}&in={check_in}&out={check_out}&a={adults}&c={children}" });
  const o = await quoteFor(app, own);
  const ownGo = await app.bizplug.browse((o.offer.booking.direct_booking_url as string).slice(BASE.length));
  assert.equal(ownGo.headers.get("location"), "https://hotel-azul.example/book?room=RT101&in=2027-04-12&out=2027-04-15&a=2&c=1");
  assert.equal((await app.bizplug.browse(`${link.slice(BASE.length, -4)}AAAA`)).status, 404, "a link nobody made");

  // No other way to book, and no reservation is made in Cloudbeds.
  for (const method of ["host_confirms", "bizplug_checkout"]) assert.equal((await app.bizplug.call("POST", "/v1/book", { token: engine, body: e.body(method) })).status, 400);
  assert.ok(app.cloudbeds.calls.every((c) => c.method.startsWith("get")));
  // The link ends with the connection.
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token: engine })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404);
});

test("book: only a quote this adapter signed for this connection, still valid and for the same stay", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400);
  await refused(q.body("partner_link"), other);
  await refused({ ...q.body("partner_link"), check_out: "2027-04-16" });
  await refused({ ...q.body("partner_link"), adults: 1 });
  await refused({ ...q.body("partner_link"), offer: `${q.jws.slice(0, -3)}AAA` });
  const full = await quoteFor(app, token, { ...STAY, adults: 3, children: 1 });
  await refused(full.body("partner_link"));
  app.time.advance(11 * 60_000);
  await refused(q.body("partner_link"));
});

test("disconnect ends the token; a key Cloudbeds stopped taking answers 401, so the business is told", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200, "another connection is untouched");

  app.cloudbeds.revoke(KEY);
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /new key/);
});

test("Cloudbeds' trouble is a 503, never a guess: no answer, a rate limit, success:false, an answer in another form", async () => {
  let mode = "";
  const app = makeApp({
    cloudbeds: fakeCloudbeds({
      on: (c) => {
        if (c.method !== "getRatePlans") return undefined;
        if (mode === "down") throw new Error("ECONNRESET");
        if (mode === "limit") return new Response("{}", { status: 429, headers: { "retry-after": "17" } });
        if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
        if (mode === "refused") return Response.json({ success: false, message: "The property(ies) you are accessing have an invalid status. See details: canceled: 200001" });
        if (mode === "shape") return Response.json({ success: true, data: "soon" });
        return undefined;
      },
    }),
  });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "refused", "shape"]) {
    const r = await app.bizplug.call("GET", "/v1/calendar?unit=RT101&from=2027-04-12&to=2027-04-14", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance") && !r.text.includes("invalid status"), "nothing of Cloudbeds' answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
  }
});

test("no database: another instance with the same two secrets serves a token and a quote it never saw", async () => {
  const shared = secrets();
  const a = makeApp({ env: shared });
  const b = makeApp({ env: shared, cloudbeds: a.cloudbeds, store: a.store, time: a.time });
  const token = await a.connect();
  const q = await quoteFor(a, token);
  assert.equal((await b.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json.state, "redirect");
  // With other secrets, the same token is nobody's.
  assert.equal((await makeApp().bizplug.call("GET", "/v1/status", { token })).status, 401);
});
