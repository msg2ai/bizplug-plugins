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

test("quote: a signed offer for an open time, valid ten minutes, that the adapter's key set verifies; an unopen time has the nearest open ones", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1201", start: MONDAY_9 });
  assert.equal(offer.kind, "signed_appt_offer");
  const o = offer.offer;
  assert.deepEqual([o.kind, o.contract, o.node_id, o.canonical_domain], ["appt_offer", "appt/1", "calcom", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.request, { service: "1201", start: MONDAY_9 });
  assert.deepEqual(o.appointment, { service: { id: "1201", name: "Check-up and cleaning" }, start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels", duration_minutes: 45 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["instant"] }]);
  const jwks = (await t.bizplug.browse("/.well-known/jwks.json")).json;
  const v = verifyJws(offer.signature.jws, jwks);
  assert.ok(v.ok);
  assert.deepEqual(v.ok && v.payload, o, "the signature is over the offer as sent");

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1201", start: "2027-03-29T07:10:00Z" } });
  assert.equal(no.json.state, "unavailable");
  assert.equal(no.json.reason, "not_open");
  assert.deepEqual(no.json.alternatives, [{ start: MONDAY_9, date: "2027-03-29", local_time: "09:00" }, { start: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:45" }, { start: "2027-03-29T08:30:00Z", date: "2027-03-29", local_time: "10:30" }]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1206", start: MONDAY_9 } })).json.reason, "not_bookable_online");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1202", start: MONDAY_9, duration: 45 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1201", start: MONDAY_9, staff: "7" } })).json.reason, "unknown_staff");
});

test("instant: one Cal.com booking from one offer, marked with it, however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1201", start: MONDAY_9 });
  const body = appointment(offer, { note: "First visit; a <b>crown</b> lower left." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", MONDAY_9, "2027-03-29T07:45:00Z"]);
  assert.ok(r.json.id.length <= 128);
  assert.equal(t.cal.state.bookings.length, 1);
  const b = t.cal.state.bookings[0];
  assert.equal(b.status, "accepted");
  assert.deepEqual(b.attendees[0], { name: "Ana Silva", email: "ana@example.com", displayEmail: "ana@example.com", timeZone: "Europe/Brussels", language: "nl", absent: false, phoneNumber: "+32 470 12 34 56" });
  assert.equal(b.bookingFieldsResponses.notes, "First visit; a crown lower left.");
  assert.match(b.metadata.bizplug_offer, /^[A-Za-z0-9_-]{22}$/);
  const sent = t.cal.calls.find((c) => c.method === "POST" && c.path === "/bookings")!;
  assert.equal(sent.version, "2026-02-25");
  assert.equal(sent.body.start, MONDAY_9);

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.cal.state.bookings.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "host_confirms" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-29T07:45:00Z" } })).status, 400, "another time than offered");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, customer: { name: "Ana" } } })).status, 400, "an email is required");
});

test("host_confirms: a pending Cal.com booking the business confirms or declines there; the state follows", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1202", start: MONDAY_9, duration: 60 });
  assert.deepEqual(offer.offer.booking, { methods: ["host_confirms"] });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([r.json.state, r.json.end], ["requested", "2027-03-29T08:00:00Z"]);
  const b = t.cal.state.bookings[0];
  assert.deepEqual([b.status, b.duration], ["pending", 60]);
  const state = async () => (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", service: "1202", start: MONDAY_9, end: "2027-03-29T08:00:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels", updated_at: "2027-03-25T10:00:00Z" });
  b.status = "accepted";
  assert.equal((await state()).state, "confirmed");
  b.status = "rejected";
  assert.equal((await state()).state, "declined");
});

test("a lost answer is never a second booking: the retry finds what the first attempt made by its mark", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1201", start: "2027-03-30T07:00:00Z" });
  const body = appointment(offer);
  t.cal.lose((c) => c.method === "POST" && c.path === "/bookings");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.cal.state.bookings.length, 1, "Cal.com made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.cal.state.bookings.length, 1, "found, not made again");
  assert.deepEqual(t.cal.calls.filter((c) => c.method === "GET" && c.path === "/bookings").map((c) => [c.version, c.query.attendeeEmail, c.query.eventTypeId]), [["2026-05-01", "ana@example.com", "1201"]]);
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, again.json);
});

test("a time taken since the offer: 409, nothing made, and the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1201", start: "2027-03-31T07:00:00Z" });
  t.cal.state.bookings.push({ id: 1, uid: "someone-else", status: "accepted", start: "2027-03-31T07:00:00.000Z", end: "2027-03-31T07:45:00.000Z", eventTypeId: 1201, attendees: [] });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.cal.state.bookings.length, 1);
  t.cal.state.bookings.pop();
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1201", start: MONDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.cal.state.bookings.length, 0);
});

test("partner_link: a paid service is booked and paid on the business's own Cal.com page; BizPlug sends no customer", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1203", start: MONDAY_9 });
  assert.deepEqual(offer.offer.price, { currency: "EUR", minor_unit: true, exact: true, total: 25000 });
  assert.deepEqual(offer.offer.booking, { methods: ["partner_link"], payment: "on_booking_page" });
  const body = { method: "partner_link", offer: offer.signature.jws, ...offer.offer.request };
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "instant", customer: CUSTOMER } })).status, 400);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.json.state, "redirect", r.text);
  assert.match(r.json.url, /^https:\/\/adapters\.example\/go\//);
  const go = await t.bizplug.browse(new URL(r.json.url).pathname);
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://cal.com/studio-dental/whitening?month=2027-03&date=2027-03-29&slot=2027-03-29T07%3A00%3A00Z"]);
  assert.equal(t.cal.state.bookings.length, 0, "nothing made by the adapter");
  assert.equal(t.cal.calls.some((c) => c.method === "POST"), false);
});

test("cancel: the customer cancels once; a cancelled one stays cancelled; one that has started is the business's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "1201", start })) })).json.id;
  const id = await made(MONDAY_9);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.cal.calls.filter((c) => c.path.endsWith("/cancel"));
  assert.deepEqual([sent.length, sent[0].version, sent[0].body], [1, "2026-02-25", { cancellationReason: "Cancelled by the customer through BizPlug." }]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.cal.calls.filter((c) => c.path.endsWith("/cancel")).length, 1, "nothing sent again");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${id}`, { token })).json.state, "cancelled");

  const soon = await made("2027-03-25T12:30:00Z");
  t.time.advance(4 * 3600_000);
  const late = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${soon}`, { token })).json.state, "completed", "accepted and over");
});

test("reschedule: a new offer moves the appointment once; the old id answers where it went", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "1201", start: "2027-04-01T07:00:00Z" })) });
  const next = await quoted(t, token, { service: "1201", start: "2027-04-01T08:30:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual([moved.json.state, moved.json.start, moved.json.previous_id], ["confirmed", "2027-04-01T08:30:00Z", first.json.id]);
  assert.notEqual(moved.json.id, first.json.id, "Cal.com gives the moved booking a new uid");
  const old = (await t.bizplug.call("GET", `/v1/appointment/${first.json.id}`, { token })).json;
  assert.deepEqual([old.state, old.rescheduled_to], ["rescheduled", moved.json.id]);
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json, "the same offer again: the same move");
  assert.equal(t.cal.state.bookings.length, 2);
  assert.equal((await t.bizplug.call("DELETE", `/v1/appointment/${first.json.id}`, { token })).status, 409, "the old one was moved: cancel the new one");

  const other = await quoted(t, token, { service: "1204", start: "2027-04-01T11:50:00Z" });
  const wrong = await t.bizplug.call("POST", `/v1/appointment/${moved.json.id}/reschedule`, { token, body: { offer: other.signature.jws, ...other.offer.request } });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "The offer is for another service than this appointment's."]);
});

test("BizPlug's signature on every call: none, a stranger's, the same one twice, another connection's appointment or offer", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: "1201", start: MONDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1201", start: MONDAY_9 }, signature: "test" })).status, 401, "the development signature is refused outside development mode");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const sig = t.bizplug.signature("POST", "/v1/appointment", JSON.stringify(body));
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig });
  assert.equal(r.json.state, "confirmed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig })).status, 401, "a signature is used once");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404, "an id opens only through its own connection");
  assert.equal(t.cal.state.bookings.length, 1);
});
