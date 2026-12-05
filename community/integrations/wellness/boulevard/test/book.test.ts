/** Signed offers, appointments made once through Boulevard's cart checkout, a lost answer, a time taken meanwhile, the business's own page, state, cancelling, moving, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { CONSULT, CUSTOMER, FACIAL, JO, LASER, LOCATION, MIA, MICRONEEDLING, instance } from "./helpers.ts";

/** Tuesday 2027-03-16, 09:00 in Los Angeles (UTC-7). */
const TUESDAY_9 = "2027-03-16T16:00:00Z";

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

test("quote: a signed offer for an open time, the price after tax from the cart, valid ten minutes; an unopen time has the nearest open ones", async () => {
  const t = instance();
  t.blvd.state.taxBps = 950;
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: TUESDAY_9 });
  const o = offer.offer;
  assert.deepEqual([o.kind, o.contract, o.node_id, o.canonical_domain], ["appt_offer", "appt/1", "boulevard", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.appointment, { service: { id: FACIAL, name: "Signature Facial" }, start: TUESDAY_9, end: "2027-03-16T17:00:00Z", date: "2027-03-16", local_time: "09:00", timezone: "America/Los_Angeles", duration_minutes: 60 });
  assert.deepEqual(o.price, { currency: "USD", minor_unit: true, exact: true, total: 16425 }, "the cart's line total: 150.00 plus 9.5% tax");
  assert.deepEqual(o.booking, { methods: ["instant"], payment: "at_business" });
  const jwks = (await t.bizplug.browse("/.well-known/jwks.json")).json;
  const v = verifyJws(offer.signature.jws, jwks);
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(o), "the signature is over the offer as sent");
  assert.equal(t.blvd.calls.some((c) => c.op === "reserveCartBookableItems"), false, "a quote reserves nothing in Boulevard");

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: FACIAL, start: "2027-03-16T16:05:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives.map((a: { local_time: string }) => a.local_time), ["09:00", "09:15", "09:30"]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: FACIAL, start: TUESDAY_9, staff: "urn:blvd:Staff:nobody" } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: FACIAL, start: TUESDAY_9, duration: 90 } })).json.reason, "duration_not_offered");
});

test("quote with a person: their name, length and price; without one, a length that differs by person is the one of who is free then", async () => {
  const t = instance();
  const token = await t.connect();
  const jo = (await quoted(t, token, { service: LASER, start: TUESDAY_9, staff: JO })).offer;
  assert.deepEqual([jo.appointment.staff, jo.appointment.duration_minutes, jo.price.total], [{ id: JO, name: "Jo K." }, 60, 14000]);
  const anyone = (await quoted(t, token, { service: LASER, start: TUESDAY_9 })).offer;
  assert.deepEqual([anyone.appointment.duration_minutes, anyone.price], [60, null], "Mia (45) and Jo (60) are both free: the longer; no one price");
  // Jo is booked at 09:00: only Mia is free then, and her length is the one.
  await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: FACIAL, start: TUESDAY_9, staff: JO })) });
  const later = (await quoted(t, token, { service: LASER, start: TUESDAY_9 })).offer;
  assert.equal(later.appointment.duration_minutes, 45);
});

test("instant: a cart with the customer, the item, the time reserved and checked out; one Boulevard appointment however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: TUESDAY_9, staff: MIA });
  const body = appointment(offer, { note: "Sensitive skin, <b>no retinol</b> please." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", TUESDAY_9, "2027-03-16T17:00:00Z"]);
  assert.ok(r.json.id.length <= 128);
  assert.equal(t.blvd.state.appointments.length, 1);
  const a = t.blvd.state.appointments[0];
  assert.deepEqual([a.state, a.appointmentServices], ["BOOKED", [{ serviceId: FACIAL, staffId: MIA }]]);
  assert.deepEqual(a.client, { firstName: "Ana Maria", lastName: "Silva", email: "ana@example.com", phoneNumber: "+13105550199" }, "the phone in E.164");
  assert.equal(a.clientMessage, "Sensitive skin, no retinol please.");
  const created = t.blvd.calls.filter((c) => c.op === "createCart").at(-1)!;
  assert.equal(created.variables.input.locationId, LOCATION);

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.blvd.state.appointments.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "partner_link" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-16T17:00:00Z" } })).status, 400, "another time than offered");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, customer: { name: "Ana" } } })).status, 400, "an email is required");
});

test("a lost checkout answer is never a second appointment: the retry reads the cart the first attempt checked out", async () => {
  const t = instance();
  const token = await t.connect();
  const body = appointment(await quoted(t, token, { service: FACIAL, start: "2027-03-17T16:00:00Z" }));
  t.blvd.lose((c) => c.op === "checkoutCart");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.blvd.state.appointments.length, 1, "Boulevard booked it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.blvd.state.appointments.length, 1, "found, not booked again");
  assert.ok(t.blvd.calls.some((c) => c.api === "admin" && c.op === "node"), "the Admin API's cart names the appointment");
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, again.json);
});

test("a time taken since the offer: 409, nothing made, and the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CONSULT, start: "2027-03-18T16:00:00Z" });
  // Mia, the only one who gives it, is booked meanwhile.
  const facial = await quoted(t, token, { service: FACIAL, start: "2027-03-18T16:00:00Z", staff: MIA });
  await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(facial) });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.blvd.state.appointments.length, 1);
  t.blvd.state.appointments[0].cancelled = true;
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
});

test("Boulevard refusing the time at reserve or at checkout is 409, nothing made; another refusal is 400", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: "2027-03-19T16:00:00Z" });
  t.blvd.refuse("CART_TIME_NOT_AVAILABLE", (c) => c.op === "reserveCartBookableItems");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).status, 409);
  t.blvd.refuse("CART_TIME_NOT_AVAILABLE", (c) => c.op === "checkoutCart");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).status, 409);
  t.blvd.refuse("CART_MISSING_ITEM_PAYMENT_METHOD", (c) => c.op === "checkoutCart");
  const card = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([card.status, card.json.error.message], [400, "Boulevard refused the booking (CART_MISSING_ITEM_PAYMENT_METHOD)."]);
  assert.equal(t.blvd.state.appointments.length, 0);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed", "nothing was made: the offer still books");
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: TUESDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.blvd.state.appointments.length, 0);
});

test("partner_link: a card required, or a required booking question, sends the customer to the business's own page; BizPlug sends no customer", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: MICRONEEDLING, start: TUESDAY_9 });
  assert.deepEqual(offer.offer.booking, { methods: ["partner_link"], payment: "on_booking_page" });
  const body = { method: "partner_link", offer: offer.signature.jws, ...offer.offer.request };
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.json.state, "redirect", r.text);
  assert.match(r.json.url, /^https:\/\/adapters\.example\/go\//);
  const go = await t.bizplug.browse(new URL(r.json.url).pathname);
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://glow.example/book"]);
  assert.equal(t.blvd.state.appointments.length, 0);
  assert.equal(t.blvd.calls.some((c) => c.op === "checkoutCart"), false);

  const t2 = instance();
  t2.blvd.state.paymentInfoRequired = true;
  const token2 = await t2.connect();
  assert.deepEqual((await quoted(t2, token2, { service: FACIAL, start: TUESDAY_9 })).offer.booking.methods, ["partner_link"]);
  const t3 = instance();
  const token3 = await t3.connect({ booking_url: "" });
  assert.equal((await t3.bizplug.call("POST", "/v1/quote", { token: token3, body: { service: MICRONEEDLING, start: TUESDAY_9 } })).json.reason, "not_bookable_online", "no page to send the customer to");
});

test("state: Boulevard's appointment states as appt/1's; cancel once for the customer; one that has started is the business's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: FACIAL, start })) })).json.id;
  const id = await made(TUESDAY_9);
  const state = async (x = id) => (await t.bizplug.call("GET", `/v1/appointment/${x}`, { token })).json;
  assert.deepEqual(await state(), { id, state: "confirmed", service: FACIAL, start: TUESDAY_9, end: "2027-03-16T17:00:00Z", date: "2027-03-16", local_time: "09:00", timezone: "America/Los_Angeles" });
  const a = t.blvd.state.appointments[0];
  a.state = "CONFIRMED";
  assert.equal((await state()).state, "confirmed");
  a.state = "FINAL";
  assert.equal((await state()).state, "completed");
  Object.assign(a, { state: "CANCELLED", cancelled: true, cancellation: { reason: "NO_SHOW" } });
  assert.equal((await state()).state, "no_show");
  Object.assign(a, { state: "BOOKED", cancelled: false, cancellation: null });

  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.blvd.calls.filter((c) => c.op === "cancelAppointment");
  assert.deepEqual([sent.length, sent[0].api, sent[0].variables.input], [1, "admin", { id: a.id, reason: "CLIENT_CANCEL", notes: "Cancelled by the customer through BizPlug.", notifyClient: true }]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.blvd.calls.filter((c) => c.op === "cancelAppointment").length, 1, "nothing sent again");
  assert.equal((await state()).state, "cancelled");

  const soon = await made("2027-03-11T19:00:00Z");
  t.time.advance(2 * 3600_000);
  const late = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
});

test("reschedule: a new offer moves the appointment through the Admin API's reschedule times; once; with the same person", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: FACIAL, start: "2027-03-18T16:00:00Z", staff: JO })) });
  const next = await quoted(t, token, { service: FACIAL, start: "2027-03-18T18:00:00Z" });
  const body = { offer: next.signature.jws, ...next.offer.request };
  const moved = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(moved.json, { state: "confirmed", id: first.json.id, start: "2027-03-18T18:00:00Z", end: "2027-03-18T19:00:00Z", previous_id: first.json.id }, "Boulevard moves the same appointment");
  const sent = t.blvd.calls.find((c) => c.op === "appointmentReschedule")!;
  assert.deepEqual([sent.api, sent.variables.input.sendNotification], ["admin", true]);
  assert.deepEqual((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body })).json, moved.json, "the same offer again: the same move");
  assert.equal(t.blvd.calls.filter((c) => c.op === "appointmentReschedule").length, 1);

  const withMia = await quoted(t, token, { service: FACIAL, start: "2027-03-18T20:00:00Z", staff: MIA });
  const wrong = await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: withMia.signature.jws, ...withMia.offer.request } });
  assert.equal(wrong.status, 400, "moving keeps the person");
  const other = await quoted(t, token, { service: CONSULT, start: "2027-03-18T20:00:00Z" });
  assert.equal((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: other.signature.jws, ...other.offer.request } })).status, 400, "another service");
  t.blvd.state.locations[0].allowOnlineRescheduling = false;
  t.time.advance(61_000);
  const off = await quoted(t, token, { service: FACIAL, start: "2027-03-18T21:00:00Z" });
  assert.equal((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: { offer: off.signature.jws, ...off.offer.request } })).status, 409, "the business does not let appointments be moved online");
});

test("BizPlug's signature on every call: none, a stranger's, the same one twice, another connection's appointment or offer", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: FACIAL, start: TUESDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const sig = t.bizplug.signature("POST", "/v1/appointment", JSON.stringify(body));
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig });
  assert.equal(r.json.state, "confirmed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig })).status, 401, "a signature is used once");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404, "an id opens only through its own connection");
  assert.equal(t.blvd.state.appointments.length, 1);
});
