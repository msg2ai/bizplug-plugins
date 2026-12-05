/** Signed offers, appointments made once, a lost answer, a time taken meanwhile, the patient, state, cancelling, moving, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { CUSTOMER, MONDAY_8, instance } from "./helpers.ts";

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
  const offer = await quoted(t, token, { service: "1", start: MONDAY_8 });
  const o = offer.offer;
  assert.deepEqual([offer.kind, o.kind, o.contract, o.node_id, o.canonical_domain], ["signed_appt_offer", "appt_offer", "appt/1", "opendental", "adapters.example"]);
  assert.ok(Date.parse(o.valid_until) - Date.parse(o.generated_at) <= 15 * 60_000);
  assert.deepEqual(o.appointment, { service: { id: "1", name: "Check-up and cleaning" }, start: "2027-03-15T13:00:00Z", end: "2027-03-15T13:45:00Z", date: "2027-03-15", local_time: "08:00", timezone: "America/Chicago", duration_minutes: 45 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["host_confirms"] }]);
  const v = verifyJws(offer.signature.jws, (await t.bizplug.browse("/.well-known/jwks.json")).json);
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(o));

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1", start: "2027-03-15T14:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives.map((a: { local_time: string }) => a.local_time), ["09:30", "08:45", "10:15"]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1", start: MONDAY_8, staff: "4" } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "1", start: MONDAY_8, duration: 60 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "9", start: MONDAY_8 } })).status, 404);
  const withStaff = await quoted(t, token, { service: "2", start: "2027-03-15T14:00:00Z", staff: "2" });
  assert.deepEqual(withStaff.offer.appointment.staff, { id: "2", name: "Bruce Bently" });
});

test("host_confirms: a Scheduled appointment for an existing patient, in the slot's operatory; requested until the practice confirms it", async () => {
  const t = instance();
  const token = await t.connect({ confirmed_status: "Appointment Confirmed" });
  const offer = await quoted(t, token, { service: "1", start: MONDAY_8 });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { note: "A <b>crown</b> lower left." }) });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["requested", MONDAY_8, "2027-03-15T13:45:00Z"]);
  const sent = t.od.calls.find((c) => c.method === "POST" && c.path === "/appointments")!.body;
  assert.deepEqual({ ...sent, Note: undefined }, { PatNum: 11, Op: 1, AptDateTime: "2027-03-15 08:00:00", ProvNum: 1, AppointmentTypeNum: 1, IsNewPatient: "false", Note: undefined });
  assert.match(sent.Note, /^Booked online through BizPlug \(ref [A-Za-z0-9_-]+\)\. Phone: \+1 312 555 0101\. Customer's note: A crown lower left\.$/);
  assert.equal(t.od.calls.some((c) => c.method === "POST" && c.path === "/patients"), false, "Ana Silva, ana@example.com is patient 11");
  const state = async () => (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", service: "1", start: MONDAY_8, end: "2027-03-15T13:45:00Z", date: "2027-03-15", local_time: "08:00", timezone: "America/Chicago" });
  t.od.state.appointments[0].Confirmed = 21;
  assert.equal((await state()).state, "confirmed");
  t.od.state.appointments[0].AptStatus = "Complete";
  assert.equal((await state()).state, "completed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { method: "instant" }) })).status, 400, "an offer is placed one way only");
});

test("instant, for a new patient: the patient is added first; one offer makes one appointment however often it is sent", async () => {
  const t = instance();
  const token = await t.connect({ booking: "instant" });
  const offer = await quoted(t, token, { service: "1", start: MONDAY_8 });
  const body = appointment(offer, { customer: { name: "John Q Public", email: "john@example.com", phone: "+1 312 555 0199" } });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.json.state, "confirmed", r.text);
  assert.deepEqual(t.od.calls.find((c) => c.method === "POST" && c.path === "/patients")!.body, { LName: "Public", FName: "John Q", Email: "john@example.com", WirelessPhone: "+1 312 555 0199" });
  assert.equal(t.od.state.appointments[0].IsNewPatient, "true");
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json);
  assert.equal(t.od.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-15T14:45:00Z" } })).status, 400, "another time than offered");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, customer: { name: "Ana" } } })).status, 400, "an email is required");
});

test("a lost answer is never a second appointment: the retry finds the one the first attempt made by the offer's key in its note", async () => {
  const t = instance();
  const token = await t.connect();
  const body = appointment(await quoted(t, token, { service: "1", start: "2027-03-16T13:00:00Z" }));
  t.od.lose((c) => c.method === "POST" && c.path === "/appointments");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.od.state.appointments.length, 1, "Open Dental made it; the adapter did not hear");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "requested", again.text);
  assert.equal(t.od.state.appointments.length, 1, "found, not made again");
  assert.ok(t.od.calls.some((c) => c.method === "GET" && c.path === "/appointments" && c.query.PatNum === "11" && c.query.date === "2027-03-16"));
});

test("a time taken since the offer: 409 and nothing made, because Open Dental itself would book over it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1", start: "2027-03-17T13:00:00Z" });
  t.od.state.appointments.push({ AptNum: 1, PatNum: 99, AptStatus: "Scheduled", Pattern: "/XX/", Confirmed: 19, Op: 1, ProvNum: 1, AptDateTime: "2027-03-17 08:00:00", AppointmentTypeNum: 0, Note: "" });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.od.state.appointments.length, 1);
  assert.equal(t.od.calls.some((c) => c.method === "POST"), false, "no patient, no appointment");
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "1", start: MONDAY_8 });
  t.time.advance(15 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.equal(t.od.state.appointments.length, 0);
});

test("cancel: broken in Open Dental once, left on the schedule; a cancelled one stays cancelled; a past one is the practice's", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "1", start })) })).json.id;
  const id = await made(MONDAY_8);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.od.calls.filter((c) => c.path.endsWith("/Break"));
  assert.deepEqual([sent.length, sent[0].method, sent[0].body], [1, "PUT", { sendToUnscheduledList: "false" }]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.od.calls.filter((c) => c.path.endsWith("/Break")).length, 1, "nothing sent again");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${id}`, { token })).json.state, "cancelled");
  const soon = await made("2027-03-11T19:00:00Z");
  t.time.advance(4 * 3600_000);
  assert.equal((await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token })).status, 409);
});

test("reschedule: a new offer moves the same appointment once; the id stays", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "1", start: MONDAY_8 })) });
  const next = await quoted(t, token, { service: "1", start: "2027-03-15T18:00:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(moved.json, { state: "requested", id: first.json.id, start: "2027-03-15T18:00:00Z", end: "2027-03-15T18:45:00Z", previous_id: first.json.id });
  assert.deepEqual(t.od.calls.find((c) => c.method === "PUT" && !c.path.endsWith("/Break"))!.body, { AptDateTime: "2027-03-15 13:00:00", Op: 1, ProvNum: 1 });
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json, "the same offer again: the same move");
  const other = await quoted(t, token, { service: "2", start: "2027-03-16T13:00:00Z" });
  const wrong = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: other.signature.jws, ...other.offer.request } });
  assert.equal(wrong.status, 400);
});

test("BizPlug's signature on every call; an id or an offer opens only through its own connection", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const body = appointment(await quoted(t, token, { service: "1", start: MONDAY_8 }));
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.json.state, "requested");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404);
  assert.equal(t.od.state.appointments.length, 1);
});
