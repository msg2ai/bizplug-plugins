/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for Channex
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { BASE, BOOKING_PAGE, DORM, DORM_RATE, DOUBLE, DOUBLE_BAR, DOUBLE_CHANNEL, DOUBLE_NR, KEY, MULTI_KEY, OTHER_ID, PROPERTY_ID, STAY, STAY_TOTAL, SUITE, SUITE_PERSON, SUITE_RATE, TAX_SET, fakeChannex, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test("connect: the key is checked with Channex, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Channex: Hotel Azul (2 room types)");
  const token = r.json.connection_token as string;
  assert.match(token, /^chx_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY));
  assert.equal(app.memory.size, 1, "nothing is kept but the signature that was used");
  assert.ok(app.channex.calls.every((c) => c.key === KEY), "user-api-key on every call");
  // A list answers ten entries unless more are asked for: 100 are.
  assert.ok(app.channex.to("/rate_plans").every((c) => c.query.get("pagination[limit]") === "100" && c.query.get("filter[property_id]") === PROPERTY_ID));

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.channex.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Channex: Hotel Azul (2 room types)", units: 2, billing: { state: "free" } });
  assert.equal(app.channex.calls.length, asked);

  for (const fields of [
    {},
    { api_key: "" },
    { api_key: "a-key-channex-does-not-know" },
    { api_key: "bad key\n" },
    { api_key: KEY, booking_url: "http://hotel-azul.example/book" },
    { api_key: KEY, booking_url: "https://user:pw@hotel-azul.example" },
    { api_key: KEY, booking_url: "https://{check_in}.example/" },
    { api_key: KEY, property_id: OTHER_ID },
    { api_key: KEY, property_id: "not a property id" },
    { api_key: KEY, totals: "always" },
    { api_key: KEY, totals: "nightly_rates" },
    { api_key: KEY, rate_plan_ids: `${DOUBLE_BAR},${TAX_SET}` },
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
  assert.ok(no.json.error.message.includes("2 properties") && no.json.error.message.includes(PROPERTY_ID) && no.json.error.message.includes(OTHER_ID));
  const token = await app.connect({ api_key: MULTI_KEY, property_id: PROPERTY_ID, rate_plan_ids: SUITE_RATE });
  const units = await app.bizplug.call("GET", "/v1/units", { token });
  assert.deepEqual(units.json.units.map((u: { id: string }) => u.id), [SUITE]);
});

test("connect: the rate plan of each room type is the property's own one sold per room, or the one named", async () => {
  const app = makeApp();
  // Named: the non-refundable rate instead of the best available one.
  const token = await app.connect({ rate_plan_ids: `${DOUBLE_NR}, ${SUITE_RATE}` });
  const cal = await app.bizplug.call("GET", `/v1/calendar?unit=${DOUBLE}&from=2027-04-12&to=2027-04-12`, { token });
  assert.equal(cal.json.days[0].price, 10800);

  const refused = async (rate_plan_ids: string, says: RegExp) => {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, rate_plan_ids } } });
    assert.equal(no.status, 400, rate_plan_ids);
    assert.match(no.json.error.message, says);
  };
  await refused(SUITE_PERSON, /per person/);
  await refused(DOUBLE_CHANNEL, /made by a channel/);
  await refused(DORM_RATE, /dorm/);
  await refused(`${DOUBLE_BAR},${DOUBLE_NR}`, /same room type/);

  // Two rate plans of its own that follow no other: nothing says which to offer, so the room type is left out.
  const two = makeApp({
    channex: fakeChannex({
      on: async (c) => {
        if (c.path !== "/rate_plans") return undefined;
        const plan = (id: string, room: string) => ({ type: "rate_plan", id, attributes: { id, title: "Rate", sell_mode: "per_room", currency: "EUR", tax_set_id: null, children_fee: "0.00" }, relationships: { room_type: { data: { type: "room_type", id: room } } } });
        return Response.json({ data: [plan(DOUBLE_BAR, DOUBLE), plan(DOUBLE_NR, DOUBLE)], meta: { page: 1, limit: 100, total: 2 } });
      },
    }),
  });
  const none = await two.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(none.status, 400);
  assert.match(none.json.error.message, /rate_plan_ids/);
  assert.equal((await two.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, rate_plan_ids: DOUBLE_NR } } })).status, 200);
});

test("connect: a currency that cannot be passed on, or a property the key does not open, is refused with the reason", async () => {
  const huf = makeApp({ channex: fakeChannex({ currency: "HUF" }) });
  const r = await huf.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /HUF/);

  // A key that may not read room types: Channex answers 403 with its own words.
  const forbidden = makeApp({ channex: fakeChannex({ on: (c) => (c.path === "/room_types" ? Response.json({ errors: { code: "forbidden", title: "Access forbidden for this user" } }, { status: 403 }) : undefined) }) });
  const f = await forbidden.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(f.status, 400);
  assert.match(f.json.error.message, /access to the property/);
  assert.ok(!f.text.includes("Access forbidden"), "Channex's own words are not passed on");

  // Totals need a page where the guest books: Channex gives none.
  const app = makeApp();
  const n = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, totals: "nightly_rates" } } });
  assert.equal(n.status, 400);
  assert.match(n.json.error.message, /booking_url/);
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, totals: "nightly_rates", booking_url: BOOKING_PAGE } } })).status, 200);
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

test("units: one per room type, plain text, a dorm left out", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: DOUBLE, name: "Sea view double", max_guests: 3, description: "A double room above the bay.", photos: ["https://img.channex.example/double.jpg"] },
      { id: SUITE, name: "Family suite", max_guests: 5 },
    ],
  });
  assert.ok(!JSON.stringify(r.json).includes(DORM));
});

test("calendar: the rate plan night by night, in minor units; a full night and a night priced 0 are closed; restrictions passed on", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.channex.full.add(`${DOUBLE} 2027-04-13`);
  const r = await app.bizplug.call("GET", `/v1/calendar?unit=${DOUBLE}&from=2027-04-12&to=2027-04-20`, { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: DOUBLE, currency: "EUR", minor_unit: true });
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
  // One call for the property and exactly the days asked: `lte` is included.
  const asked = app.channex.to("/restrictions").at(-1)!.query;
  assert.deepEqual([asked.get("filter[property_id]"), asked.get("filter[date][gte]"), asked.get("filter[date][lte]")], [PROPERTY_ID, "2027-04-12", "2027-04-20"]);
  assert.equal(asked.get("filter[restrictions]"), "rate,availability,stop_sell,closed_to_arrival,closed_to_departure,min_stay_arrival,min_stay_through,max_stay");

  assert.equal((await app.bizplug.call("GET", `/v1/calendar?unit=${DOUBLE}&from=2027-04-01&to=2027-06-02`, { token })).status, 400, "63 days");
  for (const unit of ["RT404", DORM]) {
    const unknown = await app.bizplug.call("GET", `/v1/calendar?unit=${unit}&from=2027-04-12&to=2027-04-17`, { token });
    assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
  }
});

test("calendar: nights Channex has no state for, or a property the key no longer reaches (an empty answer), are closed, not an error", async () => {
  for (const data of [{ [DOUBLE_BAR]: {} }, {}]) {
    const app = makeApp({ channex: fakeChannex({ on: (c) => (c.path === "/restrictions" ? Response.json({ data }) : undefined) }) });
    const r = await app.bizplug.call("GET", `/v1/calendar?unit=${DOUBLE}&from=2027-04-12&to=2027-04-14`, { token: await app.connect() });
    assert.equal(r.status, 200);
    assert.equal(r.json.days.length, 3);
    assert.ok(r.json.days.every((d: { available: boolean }) => !d.available));
  }
});

test("calendar: BizPlug's twenty calendars at once read the property once, and its nights once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.channex.to("/room_types").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? DOUBLE : SUITE}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.channex.to("/room_types").length - before, 1);
  assert.equal(app.channex.to("/restrictions").length, 1, "one call answers for every rate plan of the property");
  // Not kept for long: a calendar asked later is read again.
  app.time.advance(11_000);
  await app.bizplug.call("GET", `/v1/calendar?unit=${DOUBLE}&from=2027-04-12&to=2027-04-25`, { token });
  assert.equal(app.channex.to("/restrictions").length, 2);
});

test("quote, with totals: the sum of Channex's own nightly rates, signed, for exactly the stay asked, with a link to the business's page", async () => {
  const app = makeApp();
  const token = await app.connectWithTotals();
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
    canonical_domain: "channex.adapter.example",
    node_id: "channex",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: DOUBLE, adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: DOUBLE, name: "Sea view double" },
    availability: { available: true },
    price: {
      currency: "EUR",
      agent_total: STAY_TOTAL,
      minor_unit: true,
      exact: true,
      breakdown: [{ date: "2027-04-12", nightly_rate: 12000 }, { date: "2027-04-13", nightly_rate: 12000 }, { date: "2027-04-14", nightly_rate: 12000 }],
    },
  });
  assert.deepEqual(booking.checkout, ["partner_link"]);
  assert.ok(booking.direct_booking_url.startsWith(`${BASE}/go/`));
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  // The nights of the stay and the day of leaving were read, and no tax set: this rate plan has none.
  const asked = app.channex.to("/restrictions").at(-1)!.query;
  assert.deepEqual([asked.get("filter[date][gte]"), asked.get("filter[date][lte]")], ["2027-04-12", "2027-04-15"]);
  assert.equal(app.channex.to("/tax_sets").length, 0);
  assert.equal(app.memory.size, 2, "a quote writes nothing: only the two signatures used so far are remembered");

  // A Saturday night costs more, and a rate plan whose taxes are all in its rate is totalled too.
  const suite = await quoteFor(app, token, { unit: SUITE, check_in: "2027-04-16", check_out: "2027-04-18", adults: 4, children: 0 });
  assert.equal(suite.offer.price.agent_total, 21050 + 26313);
  assert.equal(app.channex.to("/tax_sets").length, 1);
});

test("quote: a stay that cannot be had is signed as unavailable, with the reason, whether or not totals are quoted", async () => {
  for (const totals of [false, true]) {
    const app = makeApp();
    const token = totals ? await app.connectWithTotals() : await app.connect();
    const reason = async (stay: Record<string, unknown>) => {
      const q = await quoteFor(app, token, stay);
      assert.equal(q.answer.state, "unavailable", JSON.stringify(stay));
      assert.equal(q.offer.availability.available, false);
      assert.equal(q.offer.price, undefined);
      return q.offer.availability.reason;
    };
    assert.equal(await reason({ ...STAY, adults: 3, children: 0 }), "too_many_guests", "more adults than adult bed spaces");
    assert.equal(await reason({ ...STAY, adults: 2, children: 2 }), "too_many_guests");
    assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
    assert.equal(await reason({ ...STAY, check_in: "2027-04-18", check_out: "2027-04-20" }), "closed_to_arrival");
    assert.equal(await reason({ ...STAY, check_in: "2027-04-22", check_out: "2027-04-25" }), "closed_to_departure");
    assert.equal(await reason({ ...STAY, check_in: "2027-04-19", check_out: "2027-04-22" }), "dates_unavailable", "a night priced 0");
    assert.equal(await reason({ ...STAY, check_in: "2027-05-03", check_out: "2027-05-18" }), "above_maximum_stay");
    app.channex.full.add(`${DOUBLE} 2027-04-14`);
    assert.equal(await reason(STAY), "dates_unavailable");
    const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "RT404" } });
    assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);
    assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, check_out: STAY.check_in } })).status, 400);
  }
});

test("quote: no total is signed unless the business asked for totals and Channex shows nothing on top of the rate", async () => {
  const unknown = async (app: App, token: string, stay: Record<string, unknown>, says: RegExp) => {
    const q = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
    assert.equal(q.status, 200, q.text);
    assert.equal(q.json.state, "unknown", JSON.stringify(stay));
    assert.equal(q.json.offer, undefined);
    assert.match(q.json.reason, says);
  };
  // As a business connects by default: a stay that can be had gets no total, and no tax set is read.
  const plain = makeApp();
  await unknown(plain, await plain.connect(), STAY, /does not quote totals/);
  assert.equal(plain.channex.to("/tax_sets").length, 0);

  // With totals: a fee for a child is not in the nightly rate.
  const app = makeApp();
  const token = await app.connectWithTotals();
  await unknown(app, token, { unit: SUITE, check_in: "2027-04-12", check_out: "2027-04-14", adults: 2, children: 1 }, /fee for a child/);

  // A tax or a fee on top of the rate is never worked out here.
  const taxed = makeApp({ channex: fakeChannex({ exclusiveTax: true }) });
  await unknown(taxed, await taxed.connectWithTotals(), { unit: SUITE, check_in: "2027-04-12", check_out: "2027-04-14", adults: 2, children: 0 }, /on top of/);

  // A rate with a third of a cent in it: never rounded.
  const odd = makeApp({ channex: fakeChannex({ on: (c) => (c.path === "/restrictions" ? Response.json({ data: { [DOUBLE_BAR]: Object.fromEntries(["2027-04-12", "2027-04-13", "2027-04-14", "2027-04-15"].map((d) => [d, { rate: "120.333", availability: 2, stop_sell: false, closed_to_arrival: false, closed_to_departure: false, min_stay_arrival: 1, min_stay_through: 1, max_stay: 0 }])) } }) : undefined) }) });
  await unknown(odd, await odd.connectWithTotals(), STAY, /cannot be passed on exactly/);

  // Channex did not answer for the day of leaving, or for the rate plan at all: not known, never "unavailable".
  const short = makeApp({ channex: fakeChannex({ on: (c) => (c.path === "/restrictions" ? Response.json({ data: { [DOUBLE_BAR]: Object.fromEntries(["2027-04-12", "2027-04-13", "2027-04-14"].map((d) => [d, { rate: "120.00", availability: 2, stop_sell: false, closed_to_arrival: false, closed_to_departure: false, min_stay_arrival: 1, min_stay_through: 1, max_stay: 0 }])) } }) : undefined) }) });
  await unknown(short, await short.connectWithTotals(), STAY, /may leave/);
  const empty = makeApp({ channex: fakeChannex({ on: (c) => (c.path === "/restrictions" ? Response.json({ data: {} }) : undefined) }) });
  await unknown(empty, await empty.connectWithTotals(), STAY, /no rates/);
});

test("book partner_link: the guest is sent through a link only this adapter can make, to the business's page with the stay", async () => {
  const app = makeApp();
  const token = await app.connectWithTotals();
  const q = await quoteFor(app, token);
  const link = q.offer.booking.direct_booking_url as string;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), `https://hotel-azul.example/book?room=${DOUBLE}&rate=${DOUBLE_BAR}&in=2027-04-12&out=2027-04-15&a=2&c=1`);
  assert.equal((await app.bizplug.browse(`${link.slice(BASE.length, -4)}AAAA`)).status, 404, "a link nobody made");

  // No other way to book, and no booking is made in Channex.
  for (const method of ["host_confirms", "bizplug_checkout"]) assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body(method) })).status, 400);
  assert.equal(app.channex.to("/bookings").length, 0);
  // The link ends with the connection.
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404);
});

test("book: only a quote this adapter signed for this connection, still valid and for the same stay", async () => {
  const app = makeApp();
  const token = await app.connectWithTotals();
  const other = await app.connectWithTotals();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400);
  await refused(q.body("partner_link"), other);
  await refused({ ...q.body("partner_link"), check_out: "2027-04-16" });
  await refused({ ...q.body("partner_link"), adults: 1 });
  await refused({ ...q.body("partner_link"), offer: `${q.jws.slice(0, -3)}AAA` });
  const full = await quoteFor(app, token, { ...STAY, adults: 3, children: 0 });
  await refused(full.body("partner_link"));
  app.time.advance(11 * 60_000);
  await refused(q.body("partner_link"));
});

test("disconnect ends the token; a key Channex stopped taking answers 401, so the business is told", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200, "another connection is untouched");

  app.channex.revoke(KEY);
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /new key/);
});

test("Channex's trouble is a 503, never a guess: no answer, a rate limit, a refusal, an answer in another form", async () => {
  let mode = "";
  const app = makeApp({
    channex: fakeChannex({
      on: (c) => {
        if (c.path !== "/restrictions") return undefined;
        if (mode === "down") throw new Error("ECONNRESET");
        if (mode === "limit") return Response.json({ errors: { title: "Too Many Requests", code: "http_too_many_requests" } }, { status: 429, headers: { "retry-after": "17" } });
        if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
        if (mode === "refused") return Response.json({ errors: { code: "bad_request", title: "Bad Request", details: { date: ["is invalid for this property"] } } }, { status: 422 });
        if (mode === "shape") return Response.json({ data: "soon" });
        if (mode === "error") return Response.json({ errors: { code: "internal_error", title: "Internal Server Error" } }, { status: 500 });
        return undefined;
      },
    }),
  });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "refused", "shape", "error"]) {
    // The same days each time: a reading that failed is not kept.
    const r = await app.bizplug.call("GET", `/v1/calendar?unit=${DOUBLE}&from=2027-04-12&to=2027-04-14`, { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance") && !r.text.includes("is invalid for this property"), "nothing of Channex's answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
    const q = await app.bizplug.call("POST", "/v1/quote", { token, body: STAY });
    assert.deepEqual([q.status, q.json.error.code], [503, "upstream_unavailable"], `quote, ${mode}`);
  }
});

test("no database: another instance with the same two secrets serves a token and a quote it never saw", async () => {
  const shared = secrets();
  const a = makeApp({ env: shared });
  const b = makeApp({ env: shared, channex: a.channex, store: a.store, time: a.time });
  const token = await a.connectWithTotals();
  const q = await quoteFor(a, token);
  assert.equal((await b.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json.state, "redirect");
  // With other secrets, the same token is nobody's.
  assert.equal((await makeApp().bizplug.call("GET", "/v1/status", { token })).status, 401);
});
