/**
 * What the adapter promises BizPlug, and what it must never do, checked against the SimplyBook.me stand-in
 * (helpers.ts). Every call here is signed the way BizPlug signs it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../../kit/src/index.ts";
import { zoneOf } from "../src/app.ts";
import { ADMIN_FIELDS, BASE, CUSTOMER, FIELDS, KEY, MONDAY_9, SECRET, fakeSystem, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed offer for `service` at `start`, and the body /v1/appointment takes for it. */
async function offerFor(app: App, token: string, service = "1", start = MONDAY_9, staff?: string) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: { service, start, ...(staff ? { staff } : {}) } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "available", r.text);
  const jws = r.json.offer.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, service, start, ...(staff ? { staff } : {}), ...(method === "partner_link" ? {} : { customer: CUSTOMER, note: "First visit." }) });
  return { offer: r.json.offer.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test("the company's time zone as getCompanyInfo writes it", () => {
  assert.equal(zoneOf("Europe London"), "Europe/London");
  assert.equal(zoneOf("America New York"), "America/New_York");
  assert.equal(zoneOf("Europe/Brussels"), "Europe/Brussels");
  assert.equal(zoneOf("Nowhere"), null);
});

test("connect: the login and key are checked with SimplyBook.me, and the token carries the connection sealed", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "SimplyBook.me: Studio Dental Gent (4 services)");
  const token = r.json.connection_token as string;
  assert.match(token, /^sbk_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY) && !token.includes(SECRET));
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "SimplyBook.me: Studio Dental Gent (4 services)", services: 4, billing: { state: "free" } });
  const login = app.system.calls.find((c) => c.method === "getToken")!;
  assert.deepEqual([login.path, login.params], ["/login", ["studiogent", KEY]]);
  for (const fields of [{}, { ...FIELDS, api_key: "" }, { ...FIELDS, api_key: "wrong-key-123" }, { ...FIELDS, company_login: "other" }, { ...FIELDS, secret_key: "" }, { ...FIELDS, company_login: "a b" }, { ...FIELDS, user_login: "x" }, { ...ADMIN_FIELDS, user_api_key: "api_user_key_wrong" }, { ...ADMIN_FIELDS, user_api_key: "password" }, { ...FIELDS, time_zone: "Mars/Base" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(fields));
  }
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: ADMIN_FIELDS } })).status, 200, "with a user's API User Key");
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/services")).status, 401, "no token");
});

test("location, services and staff: the company, its zone, what can be booked how, prices in minor units", async () => {
  const app = makeApp();
  const token = await app.connect();
  const loc = (await app.bizplug.call("GET", "/v1/location", { token })).json;
  assert.deepEqual(loc, {
    id: "studiogent",
    name: "Studio Dental Gent",
    timezone: "Europe/Brussels",
    currency: "EUR",
    address: { line1: "Veldstraat 1", city: "Gent", country: "BE" },
    phone: "+32 9 123 45 67",
    website: "https://studio.example/",
    booking_url: "https://studiogent.simplybook.me",
    methods: ["instant"],
  });
  const services = (await app.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services[0], { id: "1", name: "Check-up and cleaning", description: "Exam, scale and polish.", duration_minutes: 45, price: 6500, currency: "EUR", bookable_online: true, methods: ["instant"], staff_ids: ["7", "9"] });
  assert.deepEqual(services[1], { id: "2", name: "Implant consultation", duration_minutes: 30, price: null, bookable_online: true, methods: ["instant"], staff_ids: ["7"] }, "a price of 0.0000 is not stated");
  assert.deepEqual([services[2].methods, services[2].payment, services[2].price], [["instant"], undefined, 25000]);
  assert.deepEqual([services[3].name, services[3].bookable_online, services[3].methods], ["Weekly therapy", false, undefined], "recurring");
  assert.equal(services.length, 4, "the inactive service is left out");
  const staff = (await app.bizplug.call("GET", "/v1/staff", { token })).json.staff;
  assert.deepEqual(staff, [
    { id: "7", name: "Dr. An Peeters", service_ids: ["1", "2", "3", "4"] },
    { id: "9", name: "Dr. Bram Claes", service_ids: ["1", "3", "4"] },
  ]);
});

test("availability: open local times only, read from the company's times, across the night the clocks change", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/availability?service=2&from=2027-03-26&to=2027-03-29", { token });
  assert.equal(r.status, 200, r.text);
  const slots = r.json.slots as { start: string; date: string; local_time: string; methods: string[] }[];
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["Europe/Brussels", 30, false]);
  assert.deepEqual(slots[0], { start: "2027-03-26T08:00:00Z", end: "2027-03-26T08:30:00Z", date: "2027-03-26", local_time: "09:00", methods: ["instant"] });
  assert.deepEqual(slots.find((s) => s.date === "2027-03-29"), { start: MONDAY_9, end: "2027-03-29T07:30:00Z", date: "2027-03-29", local_time: "09:00", methods: ["instant"] });
  assert.ok(!slots.some((s) => s.date === "2027-03-27" || s.date === "2027-03-28"), "closed at the weekend");
  assert.equal(slots.length, 28, "two days of fourteen half hours");

  const ny = await app.bizplug.call("GET", "/v1/availability?service=2&from=2027-03-29&timezone=America/New_York", { token });
  assert.deepEqual([ny.json.slots[0].date, ny.json.slots[0].local_time, ny.json.slots[0].start], ["2027-03-29", "03:00", MONDAY_9], "a customer's own zone");
  const matrix = app.system.calls.filter((c) => c.method === "getStartTimeMatrix").at(-1)!;
  assert.deepEqual(matrix.params, ["2027-03-29", "2027-03-30", 2, null, 1], "the company dates that cover the New York day");

  const withStaff = await app.bizplug.call("GET", "/v1/availability?service=1&from=2027-03-29&staff=9", { token });
  assert.equal(withStaff.status, 200, withStaff.text);
  assert.equal(app.system.calls.filter((c) => c.method === "getStartTimeMatrix").at(-1)!.params[3], 9);
  const ask = (q: string) => app.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=99&from=2027-03-29")).status, 404);
  assert.equal((await ask("service=5&from=2027-03-29")).status, 404, "inactive");
  for (const q of ["service=4&from=2027-03-29", "service=2&from=2027-03-29&staff=9", "service=2&from=2027-03-29&duration=60", "service=2&from=2027-03-20"]) assert.equal((await ask(q)).status, 400, q);
});

test("quote: a signed offer for exactly the time asked, or the reason and the nearest open times", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { offer, jws } = await offerFor(app, token);
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(jws, { keys: jwks.keys }).ok, "signed with the key the adapter publishes");
  assert.deepEqual(payloadOf(jws), offer);
  assert.deepEqual([offer.kind, offer.contract, offer.node_id, offer.canonical_domain], ["appt_offer", "appt/1", "simplybook", new URL(BASE).hostname]);
  assert.deepEqual(offer.request, { service: "1", start: MONDAY_9 });
  assert.deepEqual(offer.appointment, { service: { id: "1", name: "Check-up and cleaning" }, start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels", duration_minutes: 45 });
  assert.deepEqual(offer.price, { currency: "EUR", minor_unit: true, exact: true, total: 6500 });
  assert.deepEqual(offer.booking, { methods: ["instant"] });
  assert.ok(Date.parse(offer.valid_until) - Date.parse(offer.generated_at) <= 15 * 60_000);

  const withStaff = await offerFor(app, token, "1", MONDAY_9, "9");
  assert.deepEqual(withStaff.offer.appointment.staff, { id: "9", name: "Dr. Bram Claes" });

  const quote = async (body: Record<string, unknown>) => (await app.bizplug.call("POST", "/v1/quote", { token, body })).json;
  const closed = await quote({ service: "1", start: "2027-03-29T05:00:00Z" });
  assert.deepEqual([closed.state, closed.reason, closed.alternatives.map((a: { local_time: string }) => a.local_time)], ["unavailable", "not_open", ["09:00", "09:30", "10:00"]]);
  assert.equal((await quote({ service: "4", start: MONDAY_9 })).reason, "not_bookable_online");
  assert.equal((await quote({ service: "1", start: MONDAY_9, duration: 90 })).reason, "duration_not_offered");
  assert.equal((await quote({ service: "2", start: MONDAY_9, staff: "9" })).reason, "unknown_staff");
  assert.equal((await quote({ service: "1", start: MONDAY_9, staff: "123" })).reason, "unknown_staff");
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { service: "99", start: MONDAY_9 } })).status, 404);
});

test("instant: one offer makes one booking however often it is sent; its state; cancelling needs a user's key", async () => {
  const app = makeApp();
  const token = await app.connect(ADMIN_FIELDS);
  const { body } = await offerFor(app, token);
  const made = await app.bizplug.call("POST", "/v1/appointment", { token, body: body("instant") });
  assert.equal(made.status, 200, made.text);
  assert.deepEqual([made.json.state, made.json.start, made.json.end], ["confirmed", MONDAY_9, "2027-03-29T07:45:00Z"]);
  const booked = app.system.calls.find((c) => c.method === "book")!;
  assert.deepEqual(booked.params, [1, 7, "2027-03-29", "09:00:00", { name: CUSTOMER.name, email: CUSTOMER.email, phone: CUSTOMER.phone }, {}, 1], "the company's own date and time, a free performer");
  app.time.advance(20 * 60_000);
  assert.deepEqual((await app.bizplug.call("POST", "/v1/appointment", { token, body: body("instant") })).json, made.json, "also after the offer expired");
  assert.equal(app.system.bookings.size, 1);
  assert.equal((await app.bizplug.call("POST", "/v1/appointment", { token, body: body("host_confirms") })).status, 400, "a method the offer does not allow");

  const state = await app.bizplug.call("GET", `/v1/appointment/${made.json.id}`, { token });
  assert.deepEqual(state.json, { id: made.json.id, state: "confirmed", service: "1", start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels" });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/appointment/${made.json.id}`, { token })).json, { state: "cancelled" });
  assert.equal(app.system.calls.filter((c) => c.method === "cancelBooking" && c.path === "/admin/").length, 1, "the admin service cancels");
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/appointment/${made.json.id}`, { token })).json, { state: "cancelled" }, "the same again");
  assert.equal((await app.bizplug.call("GET", `/v1/appointment/${made.json.id}`, { token })).json.state, "cancelled");
});

test("without a user's API User Key a customer cannot cancel here (409); a chosen performer is booked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const made = await app.bizplug.call("POST", "/v1/appointment", { token, body: (await offerFor(app, token, "1", MONDAY_9, "9")).body("instant") });
  assert.equal(made.status, 200, made.text);
  assert.equal(app.system.calls.find((c) => c.method === "book")!.params[1], 9);
  assert.equal(app.system.calls.filter((c) => c.method === "getAvailableUnits").length, 0);
  const no = await app.bizplug.call("DELETE", `/v1/appointment/${made.json.id}`, { token });
  assert.deepEqual([no.status, no.json.error.code], [409, "unavailable"]);
  assert.equal([...app.system.bookings.values()][0].confirmed, true);
});

test("Approve booking: requested; paid service and required questions go to the company's booking site", async () => {
  const time = { now: () => Date.parse("2027-03-25T10:00:00Z") };
  const app = makeApp({ system: fakeSystem({ now: time.now, approve: true, payments: true }) });
  const token = await app.connect();
  const asked = await app.bizplug.call("POST", "/v1/appointment", { token, body: (await offerFor(app, token, "2")).body("host_confirms") });
  assert.equal(asked.json.state, "requested", asked.text);
  const services = (await app.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services.map((s: { methods?: string[] }) => s.methods), [["partner_link"], ["host_confirms"], ["partner_link"], undefined], "Accept payments: every priced service is paid on the booking site");
  assert.equal((await app.bizplug.call("GET", `/v1/appointment/${asked.json.id}`, { token })).json.state, "requested");

  const paid = await offerFor(app, token, "3", "2027-03-29T12:00:00Z");
  assert.deepEqual([paid.offer.price.total, paid.offer.booking], [25000, { methods: ["partner_link"], payment: "on_booking_page" }]);
  const link = await app.bizplug.call("POST", "/v1/appointment", { token, body: paid.body("partner_link") });
  assert.equal(link.json.state, "redirect", link.text);
  assert.ok(link.json.url.startsWith(`${BASE}/go/`));
  const go = await app.bizplug.browse(link.json.url.slice(BASE.length));
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://studiogent.simplybook.me/v2/#book/service/3/count/1/"]);
  assert.equal(app.system.bookings.size, 1, "nothing made for partner_link");

  const questions = makeApp({ system: fakeSystem({ fields: true }) });
  const t = await questions.connect();
  const q = await offerFor(questions, t, "1");
  assert.deepEqual(q.offer.booking, { methods: ["partner_link"] }, "a required question BizPlug cannot answer");
});

test("a time taken since the offer answers 409 and nothing is left claimed; a lost answer never makes two", async () => {
  const app = makeApp();
  const token = await app.connect();
  const first = await offerFor(app, token, "2");
  const second = await offerFor(app, token, "2");
  assert.equal((await app.bizplug.call("POST", "/v1/appointment", { token, body: first.body("instant") })).status, 200);
  const late = await app.bizplug.call("POST", "/v1/appointment", { token, body: second.body("instant") });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);

  const other = await offerFor(app, token, "2", "2027-03-29T09:00:00Z");
  app.system.lose();
  const lost = await app.bizplug.call("POST", "/v1/appointment", { token, body: other.body("instant") });
  assert.equal(lost.status, 503, "not known whether it was made");
  app.time.advance(3 * 60_000);
  const retry = await app.bizplug.call("POST", "/v1/appointment", { token, body: other.body("instant") });
  assert.equal(retry.status, 503, "the time is no longer open: it may be the lost booking, so nothing is booked again");
  assert.equal(app.system.bookings.size, 2, "never a second booking");
});

test("reschedule: a new offer moves the booking once; an offer for the booking site or another performer cannot", async () => {
  const app = makeApp();
  const token = await app.connect();
  const made = (await app.bizplug.call("POST", "/v1/appointment", { token, body: (await offerFor(app, token)).body("instant") })).json;
  const later = "2027-03-30T12:00:00Z";
  const { jws } = await offerFor(app, token, "1", later);
  const move = () => app.bizplug.call("POST", `/v1/appointment/${made.id}/reschedule`, { token, body: { offer: jws, service: "1", start: later } });
  const moved = await move();
  assert.deepEqual(moved.json, { state: "confirmed", id: made.id, start: later, end: "2027-03-30T12:45:00Z", previous_id: made.id }, moved.text);
  assert.deepEqual(app.system.calls.find((c) => c.method === "rescheduleBook")!.params.slice(2), ["2027-03-30", "14:00:00", "2027-03-30", "14:45:00", {}, 0]);
  assert.deepEqual((await move()).json, moved.json, "the same offer again");
  assert.equal((await app.bizplug.call("GET", `/v1/appointment/${made.id}`, { token })).json.local_time, "14:00");
  const paidApp = makeApp({ system: fakeSystem({ payments: true }) });
  const pt = await paidApp.connect();
  const own = (await paidApp.bizplug.call("POST", "/v1/appointment", { token: pt, body: (await offerFor(paidApp, pt, "2")).body("instant") })).json;
  const page = await offerFor(paidApp, pt, "3", "2027-03-30T08:00:00Z");
  const no = await paidApp.bizplug.call("POST", `/v1/appointment/${own.id}/reschedule`, { token: pt, body: { offer: page.jws, service: "3", start: "2027-03-30T08:00:00Z" } });
  assert.deepEqual([no.status, /booking site|business's page/.test(no.json.error.message)], [400, true], "an offer for the booking site");
  const other = await offerFor(app, token, "1", "2027-03-31T12:00:00Z", "9");
  assert.equal((await app.bizplug.call("POST", `/v1/appointment/${made.id}/reschedule`, { token, body: { offer: other.jws, service: "1", start: "2027-03-31T12:00:00Z", staff: "9" } })).status, 400);
});

test("an appointment id and an offer open only for the connection they were made for", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const { body } = await offerFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/appointment", { token: other, body: body("instant") })).status, 400);
  const made = (await app.bizplug.call("POST", "/v1/appointment", { token, body: body("instant") })).json;
  assert.equal((await app.bizplug.call("GET", `/v1/appointment/${made.id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("DELETE", `/v1/appointment/${made.id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/appointment/434", { token })).status, 404, "SimplyBook.me's own id is not an appointment id");
});

test("an expired token is renewed; a key SimplyBook.me stopped taking answers 401; its trouble is a 503", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  app.system.expireTokens();
  assert.equal((await app.bizplug.call("GET", "/v1/services", { token })).status, 200, "Access denied: a new token, once");
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  app.system.revoke(KEY);
  app.system.expireTokens();
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);

  let mode = "";
  const system = fakeSystem({
    on: (c) => {
      if (c.method !== "getStartTimeMatrix") return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return new Response("{}", { status: 429 });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "500") return new Response("{}", { status: 500 });
      return mode === "shape" ? Response.json({ jsonrpc: "2.0", id: 1, result: { "2027-03-29": "soon" } }) : undefined;
    },
  });
  const flaky = makeApp({ system });
  const t = await flaky.connect();
  for (mode of ["down", "limit", "html", "500", "shape"]) {
    const no = await flaky.bizplug.call("GET", "/v1/availability?service=1&from=2027-03-29", { token: t });
    assert.deepEqual([no.status, no.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!no.text.includes("ECONNRESET") && !no.text.includes("Maintenance"), "nothing of the system's answer is passed on");
  }
});

test("no database: another instance with the same two secrets serves the token and an appointment it never saw", async () => {
  const shared = secrets();
  const a = makeApp({ env: shared });
  const b = makeApp({ env: shared, system: a.system, store: a.store, time: a.time });
  const token = await a.connect();
  const { body } = await offerFor(a, token);
  const made = (await b.bizplug.call("POST", "/v1/appointment", { token, body: body("instant") })).json;
  assert.deepEqual((await a.bizplug.call("POST", "/v1/appointment", { token, body: body("instant") })).json, made);
  assert.equal((await a.bizplug.call("GET", `/v1/appointment/${made.id}`, { token })).json.state, "confirmed");
  assert.equal((await makeApp({ system: a.system }).bizplug.call("GET", "/v1/status", { token })).status, 401, "other secrets: nobody's");
});
