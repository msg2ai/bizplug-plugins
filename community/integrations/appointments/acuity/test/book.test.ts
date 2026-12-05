/** Signed offers, appointments made once, a lost answer, a time taken meanwhile, the business's own page, state, cancelling, moving, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { CUSTOMER, instance } from "./helpers.ts";

const MONDAY_9 = "2027-03-29T07:00:00Z";

async function quoted(t: ReturnType<typeof instance>, token: string, body: Record<string, unknown>) {
  const q = await t.bizplug.call("POST", "/v1/quote", { token, body });
  assert.equal(q.json?.state, "available", q.text);
  return q.json.offer;
}
const appointment = (offer: { signature: { jws: string }; offer: { request: Record<string, unknown>; booking: { methods: string[] } } }, extra: Record<string, unknown> = {}) => ({
  method: offer.offer.booking.methods[0],
  offer: offer.signature.jws,
  ...offer.offer.request,
  customer: CUSTOMER,
  ...extra,
});

test("quote: a signed offer for an open time that the adapter's key set verifies; an unopen time has the nearest open ones", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  assert.equal(offer.kind, "signed_appt_offer");
  const o = offer.offer;
  assert.deepEqual([o.kind, o.contract, o.node_id, o.canonical_domain], ["appt_offer", "appt/1", "acuity", "adapters.example"]);
  assert.ok(Date.parse(o.valid_until) - Date.parse(o.generated_at) <= 15 * 60_000);
  assert.deepEqual(o.request, { service: "101", start: MONDAY_9 });
  assert.deepEqual(o.appointment, { service: { id: "101", name: "Check-up and cleaning" }, start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels", duration_minutes: 45 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["instant"] }]);
  const jwks = (await t.bizplug.browse("/.well-known/jwks.json")).json;
  const v = verifyJws(offer.signature.jws, jwks);
  assert.ok(v.ok);
  assert.deepEqual(v.ok && v.payload, o);

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: "2027-03-29T07:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives, [{ start: MONDAY_9, date: "2027-03-29", local_time: "09:00" }, { start: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:45" }, { start: "2027-03-29T08:30:00Z", date: "2027-03-29", local_time: "10:30" }]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "103", start: MONDAY_9 } })).json.reason, "not_bookable_online");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: MONDAY_9, duration: 60 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "102", start: MONDAY_9, staff: "2" } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "9999", start: MONDAY_9 } })).status, 404);
});

test("instant: one Acuity appointment from one offer, made as a client, however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const body = appointment(offer, { note: "First visit." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", MONDAY_9, "2027-03-29T07:45:00Z"]);
  assert.ok(r.json.id.length <= 128);
  assert.equal(t.acuity.state.appointments.length, 1);
  const sent = t.acuity.calls.find((c) => c.method === "POST" && c.path === "/appointments")!;
  assert.deepEqual(sent.query, {}, "never admin=true: Acuity applies the business's own rules");
  assert.deepEqual(sent.body, { datetime: "2027-03-29T09:00:00+0200", appointmentTypeID: 101, firstName: "Ana", lastName: "Silva", email: "ana@example.com", phone: "+32 470 12 34 56", timezone: "Europe/Brussels" }, "no notes: only an admin may set them");
  assert.equal(t.acuity.state.appointments[0].calendarID, 1, "Acuity picks the calendar");

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.acuity.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "partner_link" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-29T07:45:00Z" } })).status, 400, "another time than offered");
});

test("a customer and a person: the calendar chosen is the one booked; a one-word name is refused before Acuity", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: "2027-03-29T11:30:00Z", staff: "2" });
  assert.deepEqual(offer.offer.appointment.staff, { id: "2", name: "Dr. Jan Claes" });
  const one = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { ...CUSTOMER, name: "Ana" } }) });
  assert.equal(one.status, 400);
  assert.match(one.json.error.message, /first and a last name/);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: "Ana Maria de Smet", email: "ana@example.com" } }) });
  assert.equal(r.json.state, "confirmed", r.text);
  const a = t.acuity.state.appointments[0];
  assert.deepEqual([a.calendarID, a.firstName, a.lastName, a.timezone], [2, "Ana Maria de", "Smet", "Europe/Brussels"]);
});

test("a lost answer is never a second appointment: the retry finds what the first attempt made", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: "2027-03-30T07:00:00Z" });
  const body = appointment(offer);
  t.acuity.lose((c) => c.method === "POST" && c.path === "/appointments");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.acuity.state.appointments.length, 1, "Acuity made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.acuity.state.appointments.length, 1, "found, not made again");
  assert.deepEqual(t.acuity.calls.filter((c) => c.method === "GET" && c.path === "/appointments").map((c) => c.query), [{ max: "100", email: "ana@example.com", appointmentTypeID: "101", minDate: "2027-03-29", maxDate: "2027-03-31" }]);
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, again.json);
});

test("a time taken since the offer: 409, nothing made, and the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: "2027-03-31T07:00:00Z", staff: "1" });
  t.acuity.state.appointments.push({ id: 1, calendarID: 1, datetime: "2027-03-31T09:00:00+0200", duration: "45", date: "2027-03-31", appointmentTypeID: 101 });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.acuity.state.appointments.length, 1);
  t.acuity.state.appointments.pop();
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  t.time.advance(15 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.acuity.state.appointments.length, 0);
});

test("partner_link: a priced type goes to the business's own scheduling page at that type; BizPlug sends no customer", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "102", start: MONDAY_9 });
  assert.deepEqual(offer.offer.price, { currency: "EUR", minor_unit: true, exact: true, total: 8500 });
  assert.deepEqual(offer.offer.booking, { methods: ["partner_link"] });
  const body = { method: "partner_link", offer: offer.signature.jws, ...offer.offer.request };
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "instant", customer: CUSTOMER } })).status, 400);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.json.state, "redirect", r.text);
  assert.match(r.json.url, /^https:\/\/adapters\.example\/go\//);
  const go = await t.bizplug.browse(new URL(r.json.url).pathname);
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://studio-dental.as.me/?appointmentType=102"]);
  assert.equal(t.acuity.calls.some((c) => c.method !== "GET"), false, "nothing made by the adapter");
});

test("cancel: the customer cancels once as a client; a cancelled one stays cancelled; too close or started is the business's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "101", start })) })).json.id;
  const id = await made(MONDAY_9);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.acuity.calls.filter((c) => c.path.endsWith("/cancel"));
  assert.deepEqual([sent.length, sent[0].method, sent[0].query, sent[0].body], [1, "PUT", {}, { cancelNote: "Cancelled by the customer through BizPlug." }]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.acuity.calls.filter((c) => c.path.endsWith("/cancel")).length, 1, "nothing sent again");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${id}`, { token })).json.state, "cancelled");

  const soon = await made("2027-03-25T12:30:00Z");
  t.time.advance(61 * 60_000);
  const close = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([close.status, close.json.error.code], [409, "unavailable"], "Acuity: cancel_too_close");
  t.time.advance(4 * 3600_000);
  assert.equal((await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token })).status, 409, "over");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${soon}`, { token })).json.state, "completed");
});

test("state: confirmed, then the business marks a no-show", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "101", start: MONDAY_9 })) });
  const state = async () => (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "confirmed", service: "101", start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels" });
  Object.assign(t.acuity.state.appointments[0], { canceled: true, noShowMarked: true });
  assert.equal((await state()).state, "no_show");
});

test("reschedule: a new offer moves the same appointment once (Acuity keeps its id)", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "101", start: "2027-04-01T07:00:00Z" })) });
  const next = await quoted(t, token, { service: "101", start: "2027-04-01T08:30:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual([moved.json.state, moved.json.start, moved.json.id, moved.json.previous_id], ["confirmed", "2027-04-01T08:30:00Z", first.json.id, first.json.id]);
  const sent = t.acuity.calls.find((c) => c.path.endsWith("/reschedule"))!;
  assert.deepEqual([sent.method, sent.body], ["PUT", { datetime: "2027-04-01T10:30:00+0200", calendarID: null }]);
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json, "the same offer again: the same move");
  assert.equal(t.acuity.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${first.json.id}`, { token })).json.local_time, "10:30");

  const paid = await quoted(t, token, { service: "102", start: "2027-04-01T09:30:00Z" });
  assert.equal((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: paid.signature.jws, ...paid.offer.request } })).status, 400, "a partner_link offer moves nothing");
  t.acuity.state.appointments[0].canClientReschedule = false;
  const other = await quoted(t, token, { service: "101", start: "2027-04-02T07:00:00Z" });
  const no = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: other.signature.jws, ...other.offer.request } });
  assert.deepEqual([no.status, no.json.error.code], [409, "unavailable"]);
});

test("BizPlug's signature on every call: none, a stranger's, the same one twice, another connection's appointment or offer", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: MONDAY_9 }, signature: "test" })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const sig = t.bizplug.signature("POST", "/v1/appointment", JSON.stringify(body));
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig });
  assert.equal(r.json.state, "confirmed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig })).status, 401, "a signature is used once");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404, "an id opens only through its own connection");
  assert.equal(t.acuity.state.appointments.length, 1);
});
