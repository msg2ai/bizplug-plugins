/** Signed offers, appointments made once, a lost answer, a time taken meanwhile, requests, state, cancelling, moving, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { CUSTOMER, instance } from "./helpers.ts";

/** Monday 2027-03-15, 09:00 in Los Angeles, summer time (UTC-7). */
const MONDAY_9 = "2027-03-15T16:00:00Z";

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

test("quote: a signed offer for an open time with the person who gives it, valid ten minutes; an unopen time has the nearest open ones", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const o = offer.offer;
  assert.deepEqual([o.kind, o.contract, o.node_id, o.canonical_domain], ["appt_offer", "appt/1", "mindbody", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.request, { service: "101", start: MONDAY_9 });
  assert.deepEqual(o.appointment, { service: { id: "101", name: "Signature facial" }, staff: { id: "11", name: "Maya" }, start: MONDAY_9, end: "2027-03-15T17:00:00Z", date: "2027-03-15", local_time: "09:00", timezone: "America/Los_Angeles", duration_minutes: 60 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["instant"] }]);
  const jwks = (await t.bizplug.browse("/.well-known/jwks.json")).json;
  const v = verifyJws(offer.signature.jws, jwks);
  assert.ok(v.ok);
  assert.deepEqual(v.ok && v.payload, o);

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: "2027-03-15T16:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives.map((a: { local_time: string }) => a.local_time), ["09:00", "09:30", "10:00"]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: MONDAY_9, staff: "12" } })).json.reason, "not_open", "Jordan does not work Mondays");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: MONDAY_9, staff: "99" } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: MONDAY_9, duration: 90 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "104", start: MONDAY_9 } })).status, 404);
});

test("instant: an existing client found by email, one Mindbody appointment from one offer, marked with it, however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const body = appointment(offer, { note: "Sensitive skin; <b>no</b> retinol." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", MONDAY_9, "2027-03-15T17:00:00Z"]);
  assert.equal(t.mb.state.appointments.length, 1);
  const sent = t.mb.calls.find((c) => c.path === "/appointment/addappointment")!.body;
  assert.deepEqual({ ...sent, PartnerExternalId: "*" }, { ClientId: "100000001", LocationId: 1, SessionTypeId: 101, StaffId: 11, StartDateTime: "2027-03-15T09:00:00", EndDateTime: "2027-03-15T10:00:00", StaffRequested: false, ApplyPayment: false, SendEmail: true, Notes: "Sensitive skin; no retinol.", PartnerExternalId: "*" });
  assert.match(sent.PartnerExternalId, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(t.mb.calls.some((c) => c.path === "/client/addclient"), false, "Ana is a client already");

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.mb.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "host_confirms" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-15T16:30:00Z" } })).status, 400, "another time than offered");
});

test("a new customer becomes a Mindbody client; a name Mindbody cannot split is refused before anything is made", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "102", start: MONDAY_9 });
  const one = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: "Bo", email: "bo@example.com" } }) });
  assert.equal(one.status, 400);
  assert.equal(t.mb.calls.some((c) => c.method === "POST" && c.path !== "/usertoken/issue"), false);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: "Bo van der Berg", email: "bo@example.com", phone: "+1 805 555 0144" } }) });
  assert.equal(r.json.state, "confirmed", r.text);
  assert.deepEqual(t.mb.calls.find((c) => c.path === "/client/addclient")!.body, { FirstName: "Bo van der", LastName: "Berg", Email: "bo@example.com", MobilePhone: "+1 805 555 0144" });
  assert.equal(t.mb.state.appointments[0].ClientId, "100000100");
});

test("host_confirms: an appointment request the business reviews in Mindbody; the state follows", async () => {
  const t = instance();
  const token = await t.connect({ confirmation: "request" });
  const offer = await quoted(t, token, { service: "103", start: "2027-03-16T17:00:00Z" });
  assert.deepEqual(offer.offer.booking, { methods: ["host_confirms"] });
  assert.equal(offer.offer.appointment.staff, undefined, "a masked name is not signed into the offer");
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([r.json.state, r.json.end], ["requested", "2027-03-16T18:30:00Z"]);
  const a = t.mb.state.appointments[0];
  assert.deepEqual([a.Status, a.StaffId, t.mb.calls.find((c) => c.path === "/appointment/addappointment")!.body.IsRequest], ["Requested", 12, true]);
  const state = async () => (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", service: "103", start: "2027-03-16T17:00:00Z", end: "2027-03-16T18:30:00Z", date: "2027-03-16", local_time: "10:00", timezone: "America/Los_Angeles" });
  for (const [status, expected] of [["Booked", "confirmed"], ["Confirmed", "confirmed"], ["Arrived", "confirmed"], ["Completed", "completed"], ["NoShow", "no_show"], ["LateCancelled", "cancelled"]]) {
    a.Status = status;
    assert.equal((await state()).state, expected, status);
  }
});

test("a lost answer is never a second appointment: the retry finds what the first attempt made by its PartnerExternalId", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: "2027-03-16T16:00:00Z" });
  const body = appointment(offer);
  t.mb.lose((c) => c.path === "/appointment/addappointment");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.mb.state.appointments.length, 1, "Mindbody made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.mb.state.appointments.length, 1, "found, not made again");
  const look = t.mb.calls.filter((c) => c.path === "/appointment/staffappointments").at(-1)!;
  assert.deepEqual([look.query["request.clientId"], look.query["request.startDate"], look.query["request.endDate"]], ["100000001", "2027-03-16T00:00:00", "2027-03-16T23:59:59"]);
});

test("a time taken since the offer: 409 and nothing made, also when Mindbody would let staff double-book; the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "102", start: MONDAY_9 });
  t.mb.state.appointments.push({ Id: 1, Status: "Booked", StaffId: 11, SessionTypeId: 101, ClientId: "x", StartDateTime: "2027-03-15T09:00:00", EndDateTime: "2027-03-15T10:00:00" });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.mb.calls.some((c) => c.path === "/appointment/addappointment"), false, "checked before sending");
  t.mb.state.appointments.pop();
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.mb.state.appointments.length, 0);
});

test("cancel: the customer cancels once; a cancelled one stays cancelled; one that has started is the business's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "101", start })) })).json.id;
  const id = await made(MONDAY_9);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.mb.calls.filter((c) => c.path === "/appointment/updateappointment");
  assert.deepEqual(sent.map((c) => c.body), [{ AppointmentId: 3000, Execute: "cancel", SendEmail: true }]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.mb.calls.filter((c) => c.path === "/appointment/updateappointment").length, 1, "nothing sent again");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${id}`, { token })).json.state, "cancelled");

  const soon = await made("2027-03-11T18:00:00Z");
  t.time.advance(2 * 3600_000);
  const late = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  t.mb.state.appointments.length = 0;
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${soon}`, { token })).json.state, "cancelled", "no longer listed by Mindbody");
});

test("reschedule: a new offer moves the same Mindbody appointment once, with its own time left out of the check", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "101", start: MONDAY_9 })) });
  const next = await quoted(t, token, { service: "101", start: "2027-03-15T18:00:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(moved.json, { state: "confirmed", id: first.json.id, start: "2027-03-15T18:00:00Z", end: "2027-03-15T19:00:00Z", previous_id: first.json.id });
  const sent = t.mb.calls.filter((c) => c.path === "/appointment/updateappointment").at(-1)!.body;
  assert.deepEqual(sent, { AppointmentId: 3000, StartDateTime: "2027-03-15T11:00:00", EndDateTime: "2027-03-15T12:00:00", StaffId: 11, SessionTypeId: 101, SendEmail: true });
  assert.equal(t.mb.calls.filter((c) => c.path === "/appointment/bookableitems").at(-1)!.query["request.appointmentId"], "3000");
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json, "the same offer again: the same move");
  assert.equal(t.mb.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${first.json.id}`, { token })).json.local_time, "11:00");

  const other = await quoted(t, token, { service: "102", start: "2027-03-16T16:00:00Z" });
  const wrong = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: other.signature.jws, ...other.offer.request } });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "The offer is for another service than this appointment's."]);
});

test("BizPlug's signature on every call: none, a stranger's, the same one twice, another connection's appointment or offer", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const sig = t.bizplug.signature("POST", "/v1/appointment", JSON.stringify(body));
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig });
  assert.equal(r.json.state, "confirmed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig })).status, 401, "a signature is used once");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404, "an id opens only through its own connection");
  assert.equal(t.mb.state.appointments.length, 1);
});
