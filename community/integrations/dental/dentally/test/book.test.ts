/** Signed offers, appointments for known patients made once, a lost answer, a time taken meanwhile, the practice's own page, state, cancelling, moving, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { CANCEL, CUSTOMER, DR, PATIENT, REASON, instance } from "./helpers.ts";

const MONDAY_9 = "2027-03-29T08:00:00Z";
const EXAM = REASON.exam;

async function quoted(t: ReturnType<typeof instance>, token: string, body: Record<string, unknown>) {
  const q = await t.bizplug.call("POST", "/v1/quote", { token, body });
  assert.equal(q.json?.state, "available", q.text);
  return q.json.offer;
}
const appointment = (offer: { signature: { jws: string }; offer: { request: Record<string, unknown>; booking: { methods: string[] } } }, extra: Record<string, unknown> = {}) => ({ method: offer.offer.booking.methods[0], offer: offer.signature.jws, ...offer.offer.request, customer: CUSTOMER, ...extra });

test("quote: a signed offer for an open time with the practitioner it is for, verified by the adapter's key set; an unopen time has the nearest open ones", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: EXAM, start: MONDAY_9 });
  const o = offer.offer;
  assert.deepEqual([offer.kind, o.kind, o.contract, o.node_id, o.canonical_domain], ["signed_appt_offer", "appt_offer", "appt/1", "dentally", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.request, { service: EXAM, start: MONDAY_9 });
  assert.deepEqual(o.appointment, { service: { id: EXAM, name: "Examination" }, staff: { id: DR.patel, name: "Dr Priya Patel" }, start: MONDAY_9, end: "2027-03-29T08:20:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/London", duration_minutes: 20 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["host_confirms"] }]);
  const v = verifyJws(offer.signature.jws, (await t.bizplug.browse("/.well-known/jwks.json")).json);
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(o));
  assert.equal((await quoted(t, token, { service: EXAM, start: MONDAY_9, staff: DR.lee })).offer.appointment.staff.name, "Sam Lee");

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: EXAM, start: "2027-03-29T08:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives.map((a: { local_time: string }) => a.local_time), ["09:00", "09:20", "09:40"]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: EXAM, start: MONDAY_9, duration: 30 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: EXAM, start: MONDAY_9, staff: DR.york } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: REASON.emergency, start: MONDAY_9 } })).status, 404);
});

test("host_confirms: the patient found by email, one Pending Dentally appointment from one offer, marked with it; the practice confirms it there", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: EXAM, start: MONDAY_9 });
  const body = appointment(offer, { note: "A <b>loose</b> filling." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["requested", MONDAY_9, "2027-03-29T08:20:00Z"]);
  assert.equal(t.den.calls.find((c) => c.path === "/patients/search")!.query.get("email_address"), "ana@example.com");
  const sent = t.den.calls.find((c) => c.method === "POST" && c.path === "/appointments")!.body;
  assert.deepEqual({ ...sent, notes: undefined }, { patient_id: PATIENT.ana, practitioner_id: DR.patel, start_time: MONDAY_9, duration_minutes: 20, reason_id: EXAM, notes: undefined }, "the exact email, not ana@example.com.au");
  assert.match(sent.notes, /^A loose filling\.\n\[BizPlug [A-Za-z0-9_-]{22}\] Requested online through BizPlug; phone given: \+44 7700 900123\.$/);
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.den.state.appointments.length, 1);
  const state = async () => (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", service: EXAM, start: MONDAY_9, end: "2027-03-29T08:20:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/London", updated_at: "2027-03-25T10:00:00Z" });
  const a = t.den.state.appointments[0];
  for (const [dentally, appt] of [["Confirmed", "confirmed"], ["Arrived", "confirmed"], ["In surgery", "confirmed"], ["Completed", "completed"], ["Did not attend", "no_show"], ["Cancelled", "cancelled"]]) {
    a.state = dentally;
    assert.equal((await state()).state, appt, dentally);
  }
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "instant" } })).status, 400, "not a method of this offer");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-29T08:20:00Z" } })).status, 400, "another time than offered");
});

test("a patient Dentally does not know, a shared family email, a patient the practice books itself", async () => {
  const t = instance();
  const token = await t.connect();
  const book = async (customer: Record<string, string>, start: string) => t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: EXAM, start }), { customer }) });
  const stranger = await book({ name: "New Person", email: "new@example.com" }, MONDAY_9);
  assert.deepEqual([stranger.status, /not a patient of this practice/.test(stranger.json.error.message)], [400, true]);
  const family = await book({ name: "Jane Smith", email: "Smith@Example.com" }, "2027-03-29T08:20:00Z");
  assert.equal(family.json.state, "requested", family.text);
  assert.equal(t.den.state.appointments[0].patient.id, PATIENT.jane, "the first name decides within the family");
  assert.match((await book({ name: "Mary Smith", email: "smith@example.com" }, "2027-03-29T08:40:00Z")).json.error.message, /More than one patient/);
  assert.match((await book({ name: "Bo Blocked", email: "blocked@example.com" }, "2027-03-29T09:00:00Z")).json.error.message, /books this patient's appointments itself/);
  assert.equal(t.den.state.appointments.length, 1);
  // Refused for the patient, the same offer may be tried again once the practice has the patient.
  const offer = await quoted(t, token, { service: EXAM, start: "2027-03-30T08:00:00Z" });
  const body = appointment(offer, { customer: { name: "New Person", email: "new@example.com" } });
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 400);
  t.den.state.patients.push({ ...t.den.state.patients[0], id: "00000000-0000-4000-8000-000000000099", first_name: "New", email_address: "new@example.com" });
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json.state, "requested");
});

test("a lost answer is never a second appointment: the retry finds the one the first attempt made by its mark", async () => {
  const t = instance();
  const token = await t.connect();
  const body = appointment(await quoted(t, token, { service: EXAM, start: "2027-03-30T08:00:00Z" }));
  t.den.lose((c) => c.method === "POST" && c.path === "/appointments");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.den.state.appointments.length, 1, "Dentally made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "requested", again.text);
  assert.equal(t.den.state.appointments.length, 1, "found, not made again");
  const list = t.den.calls.filter((c) => c.method === "GET" && c.path === "/appointments").at(-1)!.query;
  assert.deepEqual([list.get("patient_id"), list.get("start_time_from"), list.get("start_time_to")], [PATIENT.ana, "2027-03-30T07:59:00Z", "2027-03-30T08:01:00Z"]);
});

test("a time taken since the offer: 409, nothing made; an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: EXAM, start: "2027-03-31T08:00:00Z" });
  t.den.state.appointments.push({ id: "taken", state: "Confirmed", start_time: "2027-03-31T07:30:00Z", finish_time: "2027-03-31T09:00:00Z", practitioner: { id: DR.patel }, patient: { id: PATIENT.john } });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.den.state.appointments.length, 1);
  const late = await quoted(t, token, { service: EXAM, start: MONDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(late) });
  assert.deepEqual([r.status, /expired/.test(r.json.error.message)], [400, true]);
});

test("partner_link: the practice's own booking page, for patients Dentally does not know yet; BizPlug sends no customer", async () => {
  const t = instance();
  const token = await t.connect({ booking_url: "https://smile.example/book" });
  const offer = await quoted(t, token, { service: EXAM, start: MONDAY_9 });
  assert.deepEqual(offer.offer.booking, { methods: ["host_confirms", "partner_link"] });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: { method: "partner_link", offer: offer.signature.jws, ...offer.offer.request } });
  assert.equal(r.json.state, "redirect", r.text);
  const go = await t.bizplug.browse(new URL(r.json.url).pathname);
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://smile.example/book"]);
  assert.equal(t.den.calls.some((c) => c.method === "POST" && c.path === "/appointments"), false);
});

test("cancel: with the practice's patient cancellation reason, once; started or final is the practice's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: EXAM, start })) })).json.id;
  const id = await made(MONDAY_9);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.den.calls.filter((c) => c.path.endsWith("/cancel"));
  assert.deepEqual([sent.length, sent[0].body], [1, { cancellation_reason_id: CANCEL.patient }]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.den.calls.filter((c) => c.path.endsWith("/cancel")).length, 1, "nothing sent again");

  const soon = await made("2027-03-25T13:30:00Z");
  t.time.advance(4 * 3600_000);
  const late = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  const third = await made("2027-03-30T08:00:00Z");
  t.den.state.appointments.at(-1).state = "Arrived";
  assert.equal((await t.bizplug.call("DELETE", `/v1/appointment/${third}`, { token })).status, 409);
});

test("reschedule: the same Dentally appointment moved in time with its own practitioner, once per offer", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: EXAM, start: "2027-04-01T08:00:00Z" })) });
  const next = await quoted(t, token, { service: EXAM, start: "2027-04-01T09:00:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(moved.json, { state: "requested", id: first.json.id, start: "2027-04-01T09:00:00Z", end: "2027-04-01T09:20:00Z", previous_id: first.json.id });
  assert.deepEqual(t.den.calls.find((c) => c.method === "PATCH")!.body, { start_time: "2027-04-01T09:00:00Z" });
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json, "the same offer again: the same move");
  assert.equal(t.den.calls.filter((c) => c.method === "PATCH").length, 1);
  const hyg = await quoted(t, token, { service: REASON.hygiene, start: "2027-04-01T09:20:00Z" });
  assert.equal((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: hyg.signature.jws, ...hyg.offer.request } })).status, 400, "another service");
  const withLee = await quoted(t, token, { service: EXAM, start: "2027-03-29T08:00:00Z", staff: DR.lee });
  assert.equal((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: withLee.signature.jws, ...withLee.offer.request } })).status, 400, "another practitioner");
});

test("BizPlug's signature on every call; ids and offers open only through their own connection", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const body = appointment(await quoted(t, token, { service: EXAM, start: MONDAY_9 }));
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.json.state, "requested");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404);
  assert.equal(t.den.state.appointments.length, 1);
});
