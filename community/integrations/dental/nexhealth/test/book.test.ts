/** Signed offers, appointments for the practice's own patients made once, a lost answer, a time taken meanwhile, the practice's page, state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { CUSTOMER, MONDAY_9, instance } from "./helpers.ts";

async function quoted(t: ReturnType<typeof instance>, token: string, body: Record<string, unknown>) {
  const q = await t.bizplug.call("POST", "/v1/quote", { token, body });
  assert.equal(q.json?.state, "available", q.text);
  return q.json.offer;
}
const appointment = (offer: { signature: { jws: string }; offer: { request: Record<string, unknown> } }, extra: Record<string, unknown> = {}) => ({
  method: "host_confirms",
  offer: offer.signature.jws,
  ...offer.offer.request,
  customer: CUSTOMER,
  ...extra,
});

test("quote: a signed offer for an open time that the adapter's key set verifies; an unopen time has the nearest open ones", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const o = offer.offer;
  assert.deepEqual([offer.kind, o.kind, o.contract, o.node_id, o.canonical_domain], ["signed_appt_offer", "appt_offer", "appt/1", "nexhealth", "adapters.example"]);
  assert.ok(Date.parse(o.valid_until) - Date.parse(o.generated_at) <= 15 * 60_000);
  assert.deepEqual(o.appointment, { service: { id: "101", name: "Cleaning" }, start: MONDAY_9, end: "2027-03-15T14:00:00Z", date: "2027-03-15", local_time: "09:00", timezone: "America/New_York", duration_minutes: 60 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["host_confirms", "partner_link"] }]);
  const v = verifyJws(offer.signature.jws, (await t.bizplug.browse("/.well-known/jwks.json")).json);
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(o));

  const no = (await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: "2027-03-15T13:30:00Z" } })).json;
  assert.deepEqual([no.state, no.reason, no.alternatives.map((a: { local_time: string }) => a.local_time)], ["unavailable", "not_open", ["09:00", "10:00", "08:00"]]);
  const reason = async (body: Record<string, unknown>) => (await t.bizplug.call("POST", "/v1/quote", { token, body })).json.reason;
  assert.equal(await reason({ service: "103", start: MONDAY_9 }), "not_bookable_online");
  assert.equal(await reason({ service: "101", start: MONDAY_9, duration: 90 }), "duration_not_offered");
  assert.equal(await reason({ service: "102", start: MONDAY_9, staff: "502" }), "unknown_staff");
  const withLee = await quoted(t, token, { service: "101", start: MONDAY_9, staff: "502" });
  assert.deepEqual(withLee.offer.appointment.staff, { id: "502", name: "Jo Lee, RDH" });
});

test("host_confirms: the practice's own patient, found by email and name; one NexHealth appointment from one offer, marked with it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9, staff: "501" });
  const body = appointment(offer, { note: "A crown lower left; <b>sensitive</b> to cold, please." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["requested", MONDAY_9, "2027-03-15T14:00:00Z"]);
  const search = t.nex.calls.find((c) => c.path === "/patients")!;
  assert.deepEqual([search.query.get("email"), search.query.get("location_strict"), search.query.get("inactive"), search.query.get("non_patient")], ["ana@example.com", "true", "false", "false"]);
  const sent = t.nex.calls.find((c) => c.method === "POST" && c.path === "/appointments")!;
  assert.deepEqual([sent.query.get("location_id"), sent.query.get("notify_patient")], ["4512", "true"]);
  const appt = sent.body.appt;
  assert.deepEqual([appt.patient_id, appt.provider_id, appt.operatory_id, appt.start_time, appt.end_time, appt.appointment_type_id], [9001, 501, 7, MONDAY_9, "2027-03-15T14:00:00Z", 101]);
  assert.ok(appt.note.length <= 128 && appt.note.startsWith("BizPlug: A crown lower left; sensitive"));
  assert.match(appt.referrer, /^https:\/\/adapters\.example\/\?bizplug_offer=[A-Za-z0-9_-]+$/);

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.nex.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "partner_link" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-15T14:00:00Z" } })).status, 400, "another time than offered");
});

test("someone the practice does not have, or cannot tell apart, is not booked here: nothing made, the offer still good for the page", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const stranger = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: "New Person", email: "new@example.com" } }) });
  assert.deepEqual([stranger.status, stranger.json.error.code], [400, "invalid_request"]);
  assert.match(stranger.json.error.message, /already has/);
  const sameEmailOtherName = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: "Bob Silva", email: "ana@example.com" } }) });
  assert.equal(sameEmailOtherName.status, 400);
  const twins = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: "Sam Doe", email: "doe.family@example.com" } }) });
  assert.equal(twins.status, 400, "two records with that name and email");
  assert.equal(t.nex.state.appointments.length, 0);
  const page = await t.bizplug.call("POST", "/v1/appointment", { token, body: { method: "partner_link", offer: offer.signature.jws, ...offer.offer.request } });
  assert.equal(page.json.state, "redirect", page.text);
  const go = await t.bizplug.browse(new URL(page.json.url).pathname);
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://brightsmiles.example/book"]);
  assert.equal(t.nex.state.appointments.length, 0, "nothing made for partner_link");
});

test("a name written differently still finds the patient: case, accents and spacing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "104", start: MONDAY_9 });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: " ANA  Sílva ", email: "Ana@Example.com" } }) });
  assert.equal(r.json.state, "requested", r.text);
});

test("a lost answer is never a second appointment: the retry finds what the first attempt made by its mark", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: "2027-03-16T13:00:00Z" });
  const body = appointment(offer);
  t.nex.lose((c) => c.method === "POST" && c.path === "/appointments");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.nex.state.appointments.length, 1, "NexHealth made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "requested", again.text);
  assert.equal(t.nex.state.appointments.length, 1, "found, not made again");
  const look = t.nex.calls.filter((c) => c.method === "GET" && c.path === "/appointments");
  assert.deepEqual(look.map((c) => c.query.getAll("patient_ids[]")), [["9001"]]);
});

test("a time taken since the offer: 409 and nothing made; the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "102", start: "2027-03-17T13:00:00Z" });
  t.nex.state.appointments.push({ id: 1, patient_id: 9002, provider_id: 501, start_time: "2027-03-17T13:00:00.000Z", end_time: "2027-03-17T14:00:00.000Z", cancelled: false, confirmed: true });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.nex.state.appointments.length, 1);
  t.nex.state.appointments.pop();
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "requested");
});

test("a refusal of a time still open is a 400 that makes nothing; an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: "2027-03-18T13:00:00Z", staff: "501" });
  t.nex.fail(400, (c) => c.method === "POST" && c.path === "/appointments");
  // The stand-in answered 400 though the slot is open: not "taken", so 400 and the claim given back.
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).status, 400);
  const late = await quoted(t, token, { service: "101", start: "2027-03-18T14:00:00Z" });
  t.time.advance(15 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(late) });
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.nex.state.appointments.length, 0);
});

test("state follows NexHealth's flags; cancel once; one that has started is the practice's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "101", start })) })).json.id as string;
  const id = await made(MONDAY_9);
  const state = async (x = id) => (await t.bizplug.call("GET", `/v1/appointment/${x}`, { token })).json;
  assert.deepEqual(await state(), { id, state: "requested", service: "101", start: MONDAY_9, end: "2027-03-15T14:00:00Z", date: "2027-03-15", local_time: "09:00", timezone: "America/New_York" });
  const a = t.nex.state.appointments[0];
  a.confirmed = true;
  assert.equal((await state()).state, "confirmed");
  assert.deepEqual((await t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token })).json, { state: "cancelled" });
  const sent = t.nex.calls.filter((c) => c.method === "PATCH");
  assert.deepEqual([sent.length, sent[0].path, sent[0].query.get("subdomain"), sent[0].body], [1, `/appointments/${a.id}`, "bright-smiles", { appt: { cancelled: true } }]);
  assert.deepEqual((await t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token })).json, { state: "cancelled" });
  assert.equal(t.nex.calls.filter((c) => c.method === "PATCH").length, 1, "nothing sent again");
  assert.equal((await state()).state, "cancelled");

  const soon = await made("2027-03-11T18:00:00Z");
  t.time.advance(4 * 3600_000);
  const late = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  assert.equal((await state(soon)).state, "completed");
  t.nex.state.appointments[1].patient_missed = true;
  assert.equal((await state(soon)).state, "no_show");
});

test("BizPlug's signature on every call; ids and offers open only through their own connection", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: "101", start: MONDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404);
  assert.equal((await t.bizplug.call("GET", "/v1/appointment/70001", { token })).status, 404, "NexHealth's own id is not an appointment id");
  assert.equal(t.nex.state.appointments.length, 1);
});
