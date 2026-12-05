/** Signed offers, appointments made once, a lost answer, a time taken meanwhile, state, cancelling, moving, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { ANNA, CENTER, CONSULT, CUSTOMER, FACIAL, LASER, NOT_ONLINE, instance } from "./helpers.ts";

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
  const offer = await quoted(t, token, { service: FACIAL, start: MONDAY_9, staff: ANNA });
  const o = offer.offer;
  assert.deepEqual([o.kind, o.contract, o.node_id, o.canonical_domain], ["appt_offer", "appt/1", "zenoti", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.appointment, { service: { id: FACIAL, name: "Signature facial" }, staff: { id: ANNA, name: "Anna" }, start: MONDAY_9, end: "2027-03-29T08:00:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Berlin", duration_minutes: 60 });
  assert.deepEqual([o.price, o.booking], [{ currency: "EUR", minor_unit: true, exact: true, total: 9500 }, { methods: ["instant"] }]);
  const v = verifyJws(offer.signature.jws, (await t.bizplug.browse("/.well-known/jwks.json")).json);
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(o), "the signature is over the offer as sent");

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: FACIAL, start: "2027-03-29T07:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives.map((a: { local_time: string }) => a.local_time), ["09:00", "09:30", "10:00"]);
  const reason = async (body: Record<string, unknown>) => (await t.bizplug.call("POST", "/v1/quote", { token, body })).json.reason;
  assert.equal(await reason({ service: LASER, start: MONDAY_9 }), "not_bookable_online");
  assert.equal(await reason({ service: FACIAL, start: MONDAY_9, duration: 90 }), "duration_not_offered");
  assert.equal(await reason({ service: FACIAL, start: MONDAY_9, staff: NOT_ONLINE }), "unknown_staff");
  assert.equal((await quoted(t, token, { service: CONSULT, start: MONDAY_9 })).offer.price, null, "no exact price: none signed");
});

test("instant: a guest made with the customer's email, a booking, the time reserved and confirmed; one appointment however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: MONDAY_9, staff: ANNA });
  const body = appointment(offer, { note: "First visit; <b>sensitive</b> skin." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", MONDAY_9, "2027-03-29T08:00:00Z"]);
  assert.ok(r.json.id.length <= 128);
  assert.equal(t.zen.state.guests.length, 1);
  const g = t.zen.state.guests[0];
  assert.deepEqual([g.personal_info.first_name, g.personal_info.last_name, g.personal_info.email, g.preferences.receive_transactional_email, g.preferences.receive_marketing_email], ["Ana", "Silva", "ana@example.com", true, false]);
  const made = t.zen.calls.filter((c) => c.method === "POST" && c.path === "/v1/bookings").at(-1)!;
  assert.deepEqual(made.body, { center_id: CENTER, date: "2027-03-29", is_only_catalog_employees: true, guests: [{ id: g.id, items: [{ item: { id: FACIAL }, therapist: { id: ANNA, gender: "3" } }] }] });
  const reserve = t.zen.calls.find((c) => c.path.endsWith("/slots/reserve"))!;
  assert.deepEqual(reserve.body, { slot_time: "2027-03-29T09:00:00" }, "the center's local time");
  const confirm = t.zen.calls.find((c) => c.path.endsWith("/slots/confirm"))!;
  assert.equal(confirm.body.notes, "First visit; sensitive skin. | Phone: +31 6 1234 5678 | Booked through BizPlug.");
  assert.equal(t.zen.state.appointments.length, 1);
  assert.equal(t.zen.state.appointments[0].therapist_id, ANNA);

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.zen.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "host_confirms" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-29T07:30:00Z" } })).status, 400, "another time than offered");

  const again = await quoted(t, token, { service: FACIAL, start: "2027-03-30T07:00:00Z" });
  await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(again, { customer: { ...CUSTOMER, email: "ANA@example.com" } }) });
  assert.equal(t.zen.state.guests.length, 1, "a guest Zenoti knows by the email is booked as that guest");
});

test("state: Zenoti's appointment, read in the business's time; cancelled, a no-show and closed as appt/1 says", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: FACIAL, start: MONDAY_9 })) });
  const state = async () => (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "confirmed", service: FACIAL, start: MONDAY_9, end: "2027-03-29T08:00:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Berlin" });
  const a = t.zen.state.appointments[0];
  a.status = -2;
  assert.equal((await state()).state, "no_show");
  a.status = 1;
  assert.equal((await state()).state, "completed");
  a.status = -1;
  assert.equal((await state()).state, "cancelled");
  assert.equal((await t.bizplug.call("GET", "/v1/appointment/not-one-of-ours-at-all-000000", { token })).status, 404);
});

test("a lost answer is never a second appointment: the retry finds the guest's appointment at that time", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: "2027-03-30T07:00:00Z" });
  const body = appointment(offer);
  t.zen.lose((c) => c.path.endsWith("/slots/confirm"));
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.zen.state.appointments.length, 1, "Zenoti made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.zen.state.appointments.length, 1, "found, not made again");
  assert.deepEqual(t.zen.calls.filter((c) => c.path === "/v1/appointments").map((c) => c.query), [{ center_id: CENTER, start_date: "2027-03-30", end_date: "2027-03-30", include_no_show_cancel: "true" }]);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${again.json.id}`, { token })).json.state, "confirmed");
});

test("a time taken since the offer: 409, nothing made, and the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: "2027-03-31T07:00:00Z", staff: ANNA });
  t.zen.state.appointments.push({ appointment_id: "x", invoice_id: "y", invoice_item_id: "z", guest_id: "g", service_id: FACIAL, therapist_id: ANNA, start: Date.parse("2027-03-31T07:00:00Z"), end: Date.parse("2027-03-31T08:00:00Z"), status: 0, created: 0 });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.zen.state.appointments.length, 1);
  t.zen.state.appointments.pop();
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: MONDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.zen.state.appointments.length, 0);
});

test("cancel: the invoice is cancelled once; within the center's cancellation-fee window, or once started, it is the business's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: FACIAL, start })) })).json.id;
  const id = await made(MONDAY_9);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.zen.calls.filter((c) => c.method === "PUT" && c.path.endsWith("/cancel"));
  assert.deepEqual([sent.length, sent[0].path, sent[0].query], [1, `/v1/invoices/${t.zen.state.appointments[0].invoice_id}/cancel`, { comments: "Cancelled by the customer through BizPlug." }]);
  assert.equal(t.zen.state.appointments[0].status, -1);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.zen.calls.filter((c) => c.method === "PUT").length, 1, "nothing sent again");

  const soon = await made("2027-03-26T08:00:00Z");
  const fee = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([fee.status, fee.json.error.code], [409, "unavailable"], "within 24 hours: Zenoti may charge a cancellation fee");
  t.time.advance(2 * 86_400_000);
  assert.equal((await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token })).status, 409, "passed");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${soon}`, { token })).json.state, "completed");
});

test("reschedule: a new offer moves the appointment on its invoice; the same offer again moves it once", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: FACIAL, start: "2027-04-01T07:00:00Z" })) });
  const next = await quoted(t, token, { service: FACIAL, start: "2027-04-01T09:30:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(moved.json, { state: "confirmed", id: first.json.id, start: "2027-04-01T09:30:00Z", end: "2027-04-01T10:30:00Z", previous_id: first.json.id }, "Zenoti keeps the appointment");
  const a = t.zen.state.appointments[0];
  const made = t.zen.calls.filter((c) => c.method === "POST" && c.path === "/v1/bookings").at(-1)!;
  assert.deepEqual(made.body.guests, [{ id: a.guest_id, invoice_id: a.invoice_id, items: [{ item: { id: FACIAL }, invoice_item_id: a.invoice_item_id }] }]);
  assert.equal(t.zen.state.appointments.length, 1);
  assert.equal(a.start, Date.parse("2027-04-01T09:30:00Z"));
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${first.json.id}`, { token })).json.local_time, "11:30");

  const other = await quoted(t, token, { service: CONSULT, start: "2027-04-01T12:00:00Z" });
  const wrong = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: other.signature.jws, ...other.offer.request } });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, "The offer is for another service than this appointment's."]);
});

test("BizPlug's signature on every call: none, a stranger's, the same one twice, another connection's appointment or offer", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: MONDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const sig = t.bizplug.signature("POST", "/v1/appointment", JSON.stringify(body));
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig });
  assert.equal(r.json.state, "confirmed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig })).status, 401, "a signature is used once");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404, "an id opens only through its own connection");
  assert.equal(t.zen.state.appointments.length, 1);
});
