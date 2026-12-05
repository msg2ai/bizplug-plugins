/** Signed offers, appointments made once, a lost answer, a time taken meanwhile, state, cancelling, moving, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { AN, BRAM, CHECKUP, CONSULT, CUSTOMER, instance, YOGA } from "./helpers.ts";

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

test("quote: a signed offer for an open time with its exact price; a chosen staff member is named; unopen times have the nearest open ones", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  assert.equal(offer.kind, "signed_appt_offer");
  const o = offer.offer;
  assert.deepEqual([o.kind, o.contract, o.node_id, o.canonical_domain], ["appt_offer", "appt/1", "zoho-bookings", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.request, { service: CHECKUP, start: MONDAY_9 });
  assert.deepEqual(o.appointment, { service: { id: CHECKUP, name: "Check-up and cleaning" }, start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels", duration_minutes: 45 });
  assert.deepEqual([o.price, o.booking], [{ currency: "EUR", minor_unit: true, exact: true, total: 6500 }, { methods: ["instant"] }]);
  const jwks = (await t.bizplug.browse("/.well-known/jwks.json")).json;
  const v = verifyJws(offer.signature.jws, jwks);
  assert.ok(v.ok);
  assert.deepEqual(v.ok && v.payload, o, "the signature is over the offer as sent");
  assert.ok(!JSON.stringify(o).includes(AN), "who will give it is sealed in the offer id, not shown");

  const withBram = await quoted(t, token, { service: CHECKUP, start: MONDAY_9, staff: BRAM });
  assert.deepEqual(withBram.offer.appointment.staff, { id: BRAM, name: "Bram Claes" });
  assert.equal((await quoted(t, token, { service: CONSULT, start: MONDAY_9 })).offer.price, null, "a price of 0 is no price, not free");

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CHECKUP, start: "2027-03-29T07:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives, [{ start: MONDAY_9, date: "2027-03-29", local_time: "09:00" }, { start: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:45" }, { start: "2027-03-29T08:30:00Z", date: "2027-03-29", local_time: "10:30" }]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: YOGA, start: MONDAY_9 } })).json.reason, "not_bookable_online");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CHECKUP, start: MONDAY_9, duration: 60 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CONSULT, start: MONDAY_9, staff: BRAM } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CHECKUP, start: "2027-03-29T10:00:00Z", staff: AN } })).json.reason, "not_open", "12:00 is Bram's time only");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "999", start: MONDAY_9 } })).status, 404);
});

test("instant: one Zoho appointment from one offer, with the staff member sealed in it and the offer's mark, however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  const body = appointment(offer, { note: "First visit; a <b>crown</b> lower left." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", MONDAY_9, "2027-03-29T07:45:00Z"]);
  assert.ok(r.json.id.length <= 128);
  assert.equal(t.zoho.state.appointments.length, 1);
  const sent = t.zoho.calls.find((c) => c.method === "POST" && c.path === "appointment")!;
  assert.deepEqual({ ...sent.form, notes: undefined }, { service_id: CHECKUP, staff_id: AN, from_time: "29-Mar-2027 09:00:00", timezone: "Europe/Brussels", customer_details: JSON.stringify({ name: "Ana Silva", email: "ana@example.com", phone_number: "+32 470 12 34 56" }), notes: undefined });
  assert.match(sent.form.notes, /^First visit; a crown lower left\.\n\nBizPlug offer [A-Za-z0-9_-]{22}$/);

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.zoho.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "host_confirms" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-29T07:45:00Z" } })).status, 400, "another time than offered");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, customer: { name: "Ana" } } })).status, 400, "an email is required");

  const state = await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token });
  assert.deepEqual(state.json, { id: r.json.id, state: "confirmed", service: CHECKUP, start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels" });
  const a = t.zoho.state.appointments[0];
  a.status = "noshow";
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json.state, "no_show");
  a.status = "pending";
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json.state, "requested");
  a.status = "something_new";
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).status, 503, "a status Zoho does not document is not guessed at");
});

test("the chosen staff member is the one booked", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9, staff: BRAM });
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
  assert.equal(t.zoho.state.appointments[0].staff_id, BRAM);
});

test("a lost answer is never a second appointment: the retry finds what the first attempt made by its mark", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: "2027-03-30T07:00:00Z" });
  const body = appointment(offer);
  t.zoho.lose((c) => c.method === "POST" && c.path === "appointment");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.zoho.state.appointments.length, 1, "Zoho made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.zoho.state.appointments.length, 1, "found, not made again");
  const looked = t.zoho.calls.filter((c) => c.path === "fetchappointment");
  assert.deepEqual(looked.map((c) => [c.form.customer_email, c.form.service_id, c.form.staff_id, c.form.from_time]), [["ana@example.com", CHECKUP, AN, "30-Mar-2027 08:59:00"]]);
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, again.json);
});

test("a time taken since the offer: 409, nothing made, and the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CONSULT, start: "2027-03-31T07:00:00Z" });
  t.zoho.state.appointments.push({ booking_id: "#SD-99999", status: "upcoming", staff_id: AN, service_id: CONSULT, _start: Date.parse("2027-03-31T07:00:00Z"), _end: Date.parse("2027-03-31T07:30:00Z"), customer_email: "x@example.com" });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.zoho.state.appointments.length, 1);
  t.zoho.state.appointments.pop();
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.zoho.state.appointments.length, 0);
});

test("cancel: the customer cancels once; a cancelled one stays cancelled; one that has started is the business's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: CHECKUP, start })) })).json.id;
  const id = await made(MONDAY_9);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.zoho.calls.filter((c) => c.path === "updateappointment");
  assert.deepEqual([sent.length, sent[0].form.action, sent[0].form.booking_id], [1, "cancel", "#SD-00001"]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.zoho.calls.filter((c) => c.path === "updateappointment").length, 1, "nothing sent again");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${id}`, { token })).json.state, "cancelled");

  const soon = await made("2027-03-25T12:30:00Z");
  t.time.advance(4 * 3600_000);
  const late = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${soon}`, { token })).json.state, "completed", "upcoming and over");
});

test("reschedule: a new offer moves the same Zoho appointment once, to the staff member who is free then", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: CHECKUP, start: "2027-04-01T07:00:00Z" })) });
  const next = await quoted(t, token, { service: CHECKUP, start: "2027-04-01T10:00:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual([moved.json.state, moved.json.start, moved.json.id, moved.json.previous_id], ["confirmed", "2027-04-01T10:00:00Z", first.json.id, first.json.id]);
  const sent = t.zoho.calls.filter((c) => c.path === "rescheduleappointment");
  assert.deepEqual(sent[0].form, { booking_id: "#SD-00001", start_time: "01-Apr-2027 12:00:00", staff_id: BRAM }, "12:00 is Bram's");
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json, "the same offer again: the same move");
  assert.equal(t.zoho.calls.filter((c) => c.path === "rescheduleappointment").length, 1);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${first.json.id}`, { token })).json.local_time, "12:00");

  const other = await quoted(t, token, { service: CONSULT, start: "2027-04-02T07:00:00Z" });
  const wrong = await t.bizplug.call("POST", `/v1/appointment/${moved.json.id}/reschedule`, { token, body: { offer: other.signature.jws, ...other.offer.request } });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "The offer is for another service than this appointment's."]);
});

test("BizPlug's signature on every call: none, a stranger's, the same one twice, another connection's appointment or offer", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("GET", `/v1/services`, { token, signature: "test" })).status, 401, "the development signature is refused outside development mode");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const sig = t.bizplug.signature("POST", "/v1/appointment", JSON.stringify(body));
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig });
  assert.equal(r.json.state, "confirmed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig })).status, 401, "a signature is used once");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404, "an id opens only through its own connection");
  assert.equal(t.zoho.state.appointments.length, 1);
});
