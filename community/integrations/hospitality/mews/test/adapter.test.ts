/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in for Mews
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { bookingPage } from "../src/app.ts";
import { localized, offsetMinutes } from "../src/pms.ts";
import { type Call, ADULT, BASE, CHILD, CLIENT_TOKEN, ENGINE, KEY, MEETING, PORTFOLIO_KEY, RATE, ROOM, SERVICE, SERVICE_2, STAY, STAY_CITY_TAX, STAY_TOTAL, SUITE, fakeMews, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const connectFields = (fields: Record<string, unknown>) => ({ body: { fields } });

test("connect: the access token is checked with Mews, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE }));
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Mews: Hotel Azul (2 room types)");
  const token = r.json.connection_token as string;
  assert.match(token, /^mew_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY) && !token.includes(CLIENT_TOKEN));
  assert.equal(app.memory.size, 1, "nothing is kept but the signature that was used");
  // ClientToken, AccessToken and Client in the JSON body of every POST, to the documented address.
  assert.ok(app.mews.calls.every((c) => c.url.startsWith("https://api.mews.com/api/connector/v1/") && c.body.ClientToken === CLIENT_TOKEN && c.body.AccessToken === KEY && c.body.Client === "BizPlug-Mews-Adapter 0.1.0"));
  // The default rate is found by paging: it is the oldest of 234, and a rate that is private, off or a block is never taken.
  assert.equal(app.mews.to("rates/getAll").length, 3);
  assert.equal(app.mews.to("rates/getAll")[2].body.Limitation.Count, 100);

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.mews.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Mews: Hotel Azul (2 room types)", units: 2, billing: { state: "free" } });
  assert.equal(app.mews.calls.length, asked);

  for (const fields of [
    {},
    { booking_url: ENGINE },
    { access_token: "", booking_url: ENGINE },
    { access_token: "wrong-token", booking_url: ENGINE },
    { access_token: "bad token\n", booking_url: ENGINE },
    { access_token: KEY },
    { access_token: KEY, booking_url: "http://hotel-azul.example/book" },
    { access_token: KEY, booking_url: "https://user:pw@hotel-azul.example" },
    { access_token: KEY, booking_url: "https://{check_in}.example/" },
    { access_token: KEY, booking_url: ENGINE, service_id: "not-an-id" },
    { access_token: KEY, booking_url: ENGINE, service_id: SERVICE_2 },
    { access_token: KEY, booking_url: ENGINE, rate_id: "0fa7e000-0000-4000-8000-000000000002" },
    { access_token: KEY, booking_url: ENGINE, rate_id: "0fa7e000-0000-4000-8000-000000000001" },
    { access_token: KEY, booking_url: ENGINE, room_type_ids: "aaaaaaaa-0042-4000-8000-000000000042" },
    { access_token: KEY, booking_url: ENGINE, room_type_ids: MEETING },
    { access_token: KEY, booking_url: ENGINE, room_type_ids: "not-an-id" },
  ]) {
    const no = await app.bizplug.call("POST", "/v1/connect", connectFields(fields));
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
});

test("connect: a property with several bookable services needs the service, a given rate is checked, a portfolio token is refused", async () => {
  const two = makeApp({ mews: fakeMews({ twoServices: true }) });
  const no = await two.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE }));
  assert.equal(no.status, 400);
  assert.match(no.json.error.message, /2 bookable services.*Accommodation.*Annex/);
  assert.equal((await two.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE, service_id: SERVICE }))).status, 200);

  const app = makeApp();
  const given = await app.connect({ rate_id: RATE, room_type_ids: SUITE });
  assert.equal(app.mews.to("rates/getAll").length, 1, "a rate given is asked for by its id, not searched for");
  assert.deepEqual((await app.bizplug.call("GET", "/v1/units", { token: given })).json.units.map((u: { id: string }) => u.id), [SUITE]);

  const portfolio = await app.bizplug.call("POST", "/v1/connect", connectFields({ access_token: PORTFOLIO_KEY, booking_url: ENGINE }));
  assert.equal(portfolio.status, 400);
  assert.match(portfolio.json.error.message, /portfolio/);
});

test("connect: a currency that cannot be passed on, a property with no stay service, a refused integration are refused with the reason", async () => {
  const huf = makeApp({ mews: fakeMews({ currency: "HUF" }) });
  const r = await huf.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE }));
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /HUF/);

  const hourly = makeApp({ mews: fakeMews({ hourlyOnly: true }) });
  const h = await hourly.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE }));
  assert.equal(h.status, 400);
  assert.match(h.json.error.message, /counted in days/);

  // Mews's 403 says why in its own words: the business is told what to check, never what Mews said.
  const refused = makeApp({ mews: fakeMews({ on: (c) => (c.path === "services/getAll" ? Response.json({ Message: "Integration X is disabled for enterprise Y", RequestId: "r", Details: null }, { status: 403 }) : undefined) }) });
  const f = await refused.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE }));
  assert.equal(f.status, 400);
  assert.ok(!f.text.includes("Integration X"), "Mews's own words are not passed on");

  const noAdult = makeApp({ mews: fakeMews({ on: (c) => (c.path === "ageCategories/getAll" ? Response.json({ AgeCategories: [], Cursor: null }) : undefined) }) });
  assert.equal((await noAdult.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE }))).status, 503);
});

test("connect: thirty room type ids and the longest booking page and token still fit in a connection token", async () => {
  const app = makeApp();
  // Random UUIDs, as Mews writes them, do not deflate well: this is the worst case the connect field allows.
  const uuid = () => `${randomUUID()}`;
  const ids = Array.from({ length: 30 }, uuid);
  const token = app.kit.tokens.issue({ id: app.kit.tokens.newId(), accessToken: "A".repeat(65), serviceId: uuid(), rateId: uuid(), roomTypeIds: ids, bookingUrl: `https://hotel-azul.example/${"p".repeat(970)}` });
  assert.ok(token.length <= 2048, `${token.length} characters`);
  // Thirty ids that Mews does not know are refused for that; the thirty-first is refused before Mews is asked.
  const unknown = await app.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE, room_type_ids: ids.join(",") }));
  assert.match(unknown.json.error.message, /no active resource category/);
  const before = app.mews.calls.length;
  assert.equal((await app.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE, room_type_ids: [...ids, uuid()].join(",") }))).status, 400);
  assert.equal(app.mews.calls.length, before);
  assert.equal((await app.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE, room_type_ids: Array.from({ length: 40 }, () => ROOM).join(",") }))).status, 200, "duplicates count once");
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { ...connectFields({ access_token: KEY, booking_url: ENGINE }), signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/units")).status, 401, "no token");
});

test("units: one per place to stay, plain text, capacity with the extra beds, no meeting room and no deleted category", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: ROOM, name: "Sea view double", max_guests: 3, description: "A double room above the bay." },
      { id: SUITE, name: "Family suite", max_guests: 5 },
    ],
  });
  // A category whose name is in Spanish only is offered under it; English comes first when there is one.
  assert.equal(localized({ "es-ES": "Doble", "en-GB": "Double" }), "Double");
  assert.equal(localized({ "es-ES": "Doble", "de-DE": "Doppel" }), "Doble");
  assert.equal(localized({ "en-US": "US", "en-GB": "GB" }), "US");
  assert.equal(localized(null), "");
});

test("calendar: a night is open when Mews counts a free room and the rate prices it, in minor units, across a clock change", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.mews.full.add(`${ROOM} 2027-04-13`);
  const r = await app.bizplug.call("GET", `/v1/calendar?unit=${ROOM}&from=2027-04-12&to=2027-04-20`, { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: ROOM, currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 12000 },
    { date: "2027-04-13", available: false },
    { date: "2027-04-14", available: true, price: 12000 },
    { date: "2027-04-15", available: true, price: 12000 },
    { date: "2027-04-16", available: true, price: 12000 },
    { date: "2027-04-17", available: true, price: 15000 },
    { date: "2027-04-18", available: true, price: 12000 },
    { date: "2027-04-19", available: true, price: 12000 },
    { date: "2027-04-20", available: false },
  ]);
  // The days are asked for as Mews's time units: the start of the local day, in UTC (Budapest is UTC+2 in April).
  const free = app.mews.to("services/getAvailability").at(-1)!.body;
  assert.deepEqual([free.ServiceId, free.FirstTimeUnitStartUtc, free.LastTimeUnitStartUtc], [SERVICE, "2027-04-11T22:00:00.000Z", "2027-04-19T22:00:00.000Z"]);
  assert.equal(app.mews.to("rates/getPricing").at(-1)!.body.RateId, RATE);

  // The night the clocks change (28 March 2027): the unit starts move from 23:00Z to 22:00Z, and the dates still line up.
  const dst = await app.bizplug.call("GET", `/v1/calendar?unit=${ROOM}&from=2027-03-26&to=2027-03-30`, { token });
  assert.equal(dst.status, 200, dst.text);
  assert.deepEqual(dst.json.days.map((d: { date: string; price: number }) => [d.date, d.price]), [["2027-03-26", 12000], ["2027-03-27", 15000], ["2027-03-28", 12000], ["2027-03-29", 12000], ["2027-03-30", 12000]]);

  assert.equal((await app.bizplug.call("GET", `/v1/calendar?unit=${ROOM}&from=2027-04-01&to=2027-06-02`, { token })).status, 400, "63 days");
  const unknown = await app.bizplug.call("GET", `/v1/calendar?unit=${MEETING}&from=2027-04-12&to=2027-04-17`, { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"], "a meeting room is no unit");
});

/** A stand-in that answers `path` as the plain one does, with `patch` applied to what it says. */
function patching(path: string, patch: (answer: any, call: Call) => void) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const plain = fakeMews();
  return fakeMews({
    on: async (c) => {
      if (c.path !== path) return undefined;
      const answer: any = await (await plain.fetch(c.url, { method: "POST", headers: {}, body: JSON.stringify(c.body) })).json(); // eslint-disable-line @typescript-eslint/no-explicit-any
      patch(answer, c);
      return Response.json(answer);
    },
  });
}

test("calendar: a currency other than the property's, or a night that is priced 0, is never offered", async () => {
  // The rate answers in USD for a property in EUR: no night is priced in the property's currency.
  const app = makeApp({ mews: patching("rates/getPricing", (a) => (a.Currency = "USD")) });
  const r = await app.bizplug.call("GET", `/v1/calendar?unit=${ROOM}&from=2027-04-12&to=2027-04-14`, { token: await app.connect() });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.days.every((d: { available: boolean }) => !d.available));
  // A night with no price at all (null) and one priced in minor units that cannot be exact are closed too.
  const odd = makeApp({ mews: patching("rates/getPricing", (a) => { a.CategoryPrices[0].AmountPrices[0] = null; a.CategoryPrices[0].AmountPrices[1].GrossValue = 120.005; }) });
  const o = await odd.bizplug.call("GET", `/v1/calendar?unit=${ROOM}&from=2027-04-12&to=2027-04-14`, { token: await odd.connect() });
  assert.deepEqual(o.json.days, [{ date: "2027-04-12", available: false }, { date: "2027-04-13", available: false }, { date: "2027-04-14", available: true, price: 12000 }]);
});

test("calendar: BizPlug's twenty calendars at once read the property once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.mews.to("configuration/get").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? ROOM : SUITE}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.mews.to("configuration/get").length - before, 1);
  assert.equal(app.mews.to("rates/getPricing").length, 20);
});

test("quote: Mews's own total with its additional expenses, signed, for exactly the stay asked, with a link to the booking engine", async () => {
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
    canonical_domain: "mews.adapter.example",
    node_id: "mews",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: ROOM, adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: ROOM, name: "Sea view double" },
    availability: { available: true },
    // With a child the stay is not the sum of the rate's nights (the child's charge is in Mews's total only): no breakdown.
    price: { currency: "EUR", agent_total: STAY_TOTAL, minor_unit: true, exact: true, adjustments: [{ label: "City tax", amount: STAY_CITY_TAX }] },
    rules: { check_in_time: "15:00", check_out_time: "11:00" },
  });
  assert.deepEqual(booking.checkout, ["partner_link"]);
  assert.ok(booking.direct_booking_url.startsWith(`${BASE}/go/`));
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  // The stay went to Mews as the service's own check-in and check-out (15:00 and 11:00 in Budapest, UTC+2), the adult
  // and the oldest child age category, the connection's rate, and nothing else: no customer, no reservation.
  const asked = app.mews.to("reservations/price");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].body.Reservations, [
    { Identifier: "quote", StartUtc: "2027-04-12T13:00:00.000Z", EndUtc: "2027-04-15T09:00:00.000Z", RequestedCategoryId: ROOM, RateId: RATE, PersonCounts: [{ AgeCategoryId: ADULT, Count: 2 }, { AgeCategoryId: CHILD, Count: 1 }] },
  ]);
  assert.equal(asked[0].body.ServiceId, SERVICE);
  assert.equal(app.memory.size, 2, "a quote writes nothing: only the two signatures used so far are remembered");
});

test("quote: a stay without expenses is signed without adjustments, a stay with several nights of a dearer rate is Mews's number", async () => {
  const app = makeApp();
  const token = await app.connect();
  // Saturday and Sunday nights, two adults: the Saturday night costs a quarter more; city tax 2.50 x 2 x 2.
  const q = await quoteFor(app, token, { ...STAY, children: 0, check_in: "2027-04-17", check_out: "2027-04-19" });
  assert.equal(q.offer.price.agent_total, 15000 + 12000 + 1000);
  // Two adults only: the stay is the sum of the rate's two nights, so the nights are given.
  assert.deepEqual(q.offer.price.breakdown, [{ date: "2027-04-17", nightly_rate: 15000 }, { date: "2027-04-18", nightly_rate: 12000 }]);
  assert.deepEqual(q.offer.price.adjustments, [{ label: "City tax", amount: 1000 }]);
  const suite = await quoteFor(app, token, { ...STAY, unit: SUITE, adults: 4, children: 1 });
  assert.equal(suite.offer.price.agent_total, 3 * 21050 + 3 * 1000 + 250 * 4 * 3);
});

test("quote: when the nights cannot be read, the total is still Mews's own, without a breakdown", async () => {
  const app = makeApp({ mews: fakeMews({ on: (c) => (c.path === "rates/getPricing" ? new Response("down", { status: 503 }) : undefined) }) });
  const q = await quoteFor(app, await app.connect(), { ...STAY, children: 0 });
  assert.equal(q.answer.state, "quoteable");
  assert.equal(q.offer.price.agent_total, 36000 + 1500);
  assert.equal(q.offer.price.breakdown, undefined);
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
  app.mews.full.add(`${ROOM} 2027-04-14`);
  assert.equal(await reason(STAY), "dates_unavailable");
  assert.equal(app.mews.to("reservations/price").length, 0, "no total is asked for a stay that cannot be had");
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "aaaaaaaa-0042-4000-8000-000000000042" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, check_out: STAY.check_in } })).status, 400);
});

test("quote: a price that is not exact, in another currency, or that Mews will not give is never signed as it is", async () => {
  const odd = (patch: (r: any) => void) => makeApp({ mews: patching("reservations/price", (a) => patch(a.ReservationPrices[0])) }); // eslint-disable-line @typescript-eslint/no-explicit-any
  const answer = async (app: App) => (await app.bizplug.call("POST", "/v1/quote", { token: await app.connect(), body: STAY })).json;

  const third = await answer(odd((p) => (p.TotalAmount.GrossValue = 405.333)));
  assert.equal(third.state, "unknown");
  assert.equal(third.offer, undefined);
  assert.equal((await answer(odd((p) => (p.AdditionalExpenses[0].Amount.Currency = "USD")))).state, "unknown");
  assert.equal((await answer(odd((p) => (p.TotalAmount.GrossValue = "not a number")))).state, "unknown");
  assert.equal((await answer(odd((p) => (p.TotalAmount.GrossValue = 0)))).state, "unknown");
  // A total that is an exact decimal written as text is read digit by digit.
  const text = await answer(odd((p) => (p.TotalAmount.GrossValue = "390.00")));
  assert.equal(text.offer.offer.price.agent_total, STAY_TOTAL);
  // A city tax discount that cancels the city tax (docs: an included city tax adds up to zero): no adjustment lines.
  const included = await answer(odd((p) => p.AdditionalExpenses.push({ Type: "CityTaxDiscount", Amount: { ...p.AdditionalExpenses[0].Amount, GrossValue: -15 } })));
  assert.equal(included.offer.offer.price.agent_total, 39000);
  assert.deepEqual(included.offer.offer.price.adjustments, [{ label: "City tax", amount: 1500 }, { label: "City tax discount", amount: -1500 }]);

  // A 400 from reservations/price: Mews will not price the stay (a rule of the rate). Not a "no", and not a price.
  const refused = makeApp({ mews: fakeMews({ on: (c) => (c.path === "reservations/price" ? Response.json({ Message: "Invalid Reservations", RequestId: "r", Details: null }, { status: 400 }) : undefined) }) });
  const r = await refused.bizplug.call("POST", "/v1/quote", { token: await refused.connect(), body: STAY });
  assert.equal(r.status, 200);
  assert.equal(r.json.state, "unknown");
  assert.ok(!r.text.includes("Invalid Reservations"));

  const noChild = makeApp({ mews: fakeMews({ childless: true }) });
  assert.equal((await noChild.bizplug.call("POST", "/v1/quote", { token: await noChild.connect(), body: STAY })).json.state, "unknown");
  assert.equal((await noChild.bizplug.call("POST", "/v1/quote", { token: await noChild.connect(), body: { ...STAY, children: 0 } })).json.state, "quoteable");
});

test("book partner_link: the guest is sent through a link only this adapter can make, to the booking engine with the stay in it", async () => {
  const app = makeApp();
  const engine = await app.connect();
  const e = await quoteFor(app, engine);
  const link = e.offer.booking.direct_booking_url as string;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token: engine, body: e.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), `${ENGINE}?mewsStart=2027-04-12&mewsEnd=2027-04-15&mewsAdultCount=2&mewsChildCount=1`);

  const own = await app.connect({ booking_url: "https://hotel-azul.example/book?room={room_type_id}&in={check_in}&out={check_out}&a={adults}&c={children}" });
  const o = await quoteFor(app, own);
  const ownGo = await app.bizplug.browse((o.offer.booking.direct_booking_url as string).slice(BASE.length));
  assert.equal(ownGo.headers.get("location"), `https://hotel-azul.example/book?room=${ROOM}&in=2027-04-12&out=2027-04-15&a=2&c=1`);
  assert.equal((await app.bizplug.browse(`${link.slice(BASE.length, -4)}AAAA`)).status, 404, "a link nobody made");

  // No other way to book, and no reservation, customer or anything else is written in Mews: only reads and a price.
  for (const method of ["host_confirms", "bizplug_checkout"]) assert.equal((await app.bizplug.call("POST", "/v1/book", { token: engine, body: e.body(method) })).status, 400);
  const written = /\/(add|update|cancel|delete|confirm|start|process|set)/i;
  assert.ok(app.mews.calls.every((c) => !written.test(c.path)), app.mews.calls.map((c) => c.path).join(", "));
  // The link ends with the connection.
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token: engine })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404);
});

test("booking page: the Mews Booking Engine gets the stay as deeplink parameters, a page of the business's own as placeholders", () => {
  const s = { unit: ROOM, check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 0 };
  assert.equal(bookingPage(`${ENGINE}?language=en-US`, s), `${ENGINE}?language=en-US&mewsStart=2027-04-12&mewsEnd=2027-04-15&mewsAdultCount=2`);
  assert.equal(bookingPage("https://hotel-azul.example/book", s), "https://hotel-azul.example/book");
  assert.equal(bookingPage("https://hotel-azul.example/b?g={guests}&r={unit}", { ...s, children: 1 }), `https://hotel-azul.example/b?g=3&r=${ROOM}`);
  assert.equal(bookingPage("https://app.mews-demo.com/distributor/x", s), "https://app.mews-demo.com/distributor/x", "only the documented host is given deeplinks");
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

test("disconnect ends the token; a token Mews stopped taking answers 401, so the business is told", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200, "another connection is untouched");

  app.mews.revoke(KEY);
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /new access token/);
});

test("Mews's trouble is a 503, never a guess: no answer, the request limit, a 5xx, too heavy, an answer in another form", async () => {
  let mode = "";
  const app = makeApp({
    mews: fakeMews({
      on: (c) => {
        if (c.path !== "rates/getPricing") return undefined;
        if (mode === "down") throw new Error("ECONNRESET");
        if (mode === "limit") return Response.json({ Message: "Too many requests.", RequestId: "r", Details: null }, { status: 429, headers: { "retry-after": "17" } });
        if (mode === "bare limit") return Response.json({ Message: "Too many requests.", RequestId: "r", Details: null }, { status: 429 });
        if (mode === "heavy") return Response.json({ Message: "Request timeout" }, { status: 408 });
        if (mode === "5xx") return new Response("<html>Maintenance</html>", { status: 502 });
        if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
        if (mode === "forbidden") return Response.json({ Message: "Permission removed after 12 months of no use", RequestId: "r", Details: null }, { status: 403 });
        if (mode === "shape") return Response.json({ Currency: "EUR", TimeUnitStartsUtc: "soon" });
        if (mode === "short") return Response.json({ Currency: "EUR", TimeUnitStartsUtc: ["2027-04-11T22:00:00Z"], CategoryPrices: [{ CategoryId: ROOM, AmountPrices: [] }] });
        return undefined;
      },
    }),
  });
  const token = await app.connect();
  for (mode of ["down", "limit", "bare limit", "heavy", "5xx", "html", "forbidden", "shape", "short"]) {
    const r = await app.bizplug.call("GET", `/v1/calendar?unit=${ROOM}&from=2027-04-12&to=2027-04-14`, { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance") && !r.text.includes("Permission removed"), "nothing of Mews's answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
    if (mode === "bare limit") assert.equal(r.headers.get("retry-after"), "30", "Mews may leave Retry-After out");
  }
});

test("a redirect is never followed, and the ClientToken is a setting of the operator's, never a business's", async () => {
  const seen: (string | undefined)[] = [];
  const app = makeApp({ mews: fakeMews({ on: (c) => (c.path === "services/getAll" ? new Response(null, { status: 302, headers: { location: "https://evil.example/" } }) : undefined) }) });
  const r = await app.bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE }));
  seen.push(r.headers.get("location") ?? undefined);
  assert.notEqual(r.status, 200);
  assert.equal(seen[0], undefined);
  // The adapter does not start without the operator's ClientToken, and takes none from a connect request.
  assert.throws(() => makeApp({ env: { MEWS_CLIENT_TOKEN: "" } }), /MEWS_CLIENT_TOKEN/);
  const sneaky = await makeApp().bizplug.call("POST", "/v1/connect", connectFields({ access_token: KEY, booking_url: ENGINE, client_token: "someone-elses" }));
  assert.equal(sneaky.status, 200);
  assert.throws(() => makeApp({ env: { MEWS_API_BASE: "http://api.mews.example" } }), /MEWS_API_BASE/);
});

test("offsets and names: Mews's ISO durations and localized texts are read as documented, and nothing else", () => {
  assert.equal(offsetMinutes("P0M0DT15H0M0S"), 900);
  assert.equal(offsetMinutes("P0M0DT11H46M0S"), 706);
  assert.equal(offsetMinutes("PT12H"), 720);
  assert.equal(offsetMinutes("P0M1DT2H0M0S"), undefined, "a day in an offset is not a clock time");
  assert.equal(offsetMinutes("P0M0DT15H0M30S"), undefined);
  assert.equal(offsetMinutes(null), undefined);
  assert.equal(offsetMinutes("15:00"), undefined);
});

test("no database: another instance with the same two secrets serves a token and a quote it never saw", async () => {
  const shared = secrets();
  const a = makeApp({ env: shared });
  const b = makeApp({ env: shared, mews: a.mews, store: a.store, time: a.time });
  const token = await a.connect();
  const q = await quoteFor(a, token);
  assert.equal((await b.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json.state, "redirect");
  // With other secrets, the same token is nobody's.
  assert.equal((await makeApp().bizplug.call("GET", "/v1/status", { token })).status, 401);
});
