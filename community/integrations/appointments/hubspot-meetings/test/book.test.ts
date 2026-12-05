/** Signed offers, appointments made once, a lost answer, a time taken meanwhile, the business's own page, state, cancelling, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { splitName } from "../src/app.ts";
import { CUSTOMER, instance } from "./helpers.ts";

const MONDAY_9 = "2027-03-15T13:00:00Z";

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
  const offer = await quoted(t, token, { service: "3101", start: MONDAY_9 });
  const o = offer.offer;
  assert.deepEqual([offer.kind, o.kind, o.contract, o.node_id, o.canonical_domain], ["signed_appt_offer", "appt_offer", "appt/1", "hubspot-meetings", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.appointment, { service: { id: "3101", name: "Discovery call" }, start: MONDAY_9, end: "2027-03-15T13:30:00Z", date: "2027-03-15", local_time: "09:00", timezone: "America/New_York", duration_minutes: 30 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["instant"] }]);
  const v = verifyJws(offer.signature.jws, (await t.bizplug.browse("/.well-known/jwks.json")).json);
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(o), "the signature is over the offer as sent");

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "3101", start: "2027-03-15T13:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives.map((a: { local_time: string }) => a.local_time), ["09:00", "09:30", "10:00"]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "3101", start: MONDAY_9, duration: 45 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "3101", start: MONDAY_9, staff: "7" } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "9999", start: MONDAY_9 } })).status, 404);
});

test("instant: one HubSpot booking from one offer, with the documented fields, however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const body = appointment(await quoted(t, token, { service: "3101", start: MONDAY_9, duration: 60 }), { note: "About our CRM migration." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", MONDAY_9, "2027-03-15T14:00:00Z"]);
  assert.ok(r.json.id.length <= 128);
  const sent = t.hs.calls.find((c) => c.method === "POST" && c.path.endsWith("/book"))!;
  assert.equal(sent.path, "/scheduler/2026-09/meetings/meeting-links/book");
  assert.deepEqual(sent.body, { slug: "northwind/discovery", firstName: "Ana Maria", lastName: "Silva", email: "ana@example.com", startTime: Date.parse(MONDAY_9), duration: 3_600_000, guestEmails: [], timezone: "America/New_York", locale: "pt-br", likelyAvailableUserIds: [], formFields: [], legalConsentResponses: [] });
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.hs.state.bookings.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "host_confirms" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-15T13:30:00Z" } })).status, 400, "another time than offered");
});

test("a page that asks for a phone: the phone goes in its field, optional consent boxes go unticked, and without a phone nothing is sent", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "3106", start: MONDAY_9 });
  const without = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer, { customer: { name: "Ana", email: "ana@example.com" } }) });
  assert.equal(without.status, 400);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.json.state, "confirmed", r.text);
  const sent = t.hs.calls.find((c) => c.method === "POST" && c.path.endsWith("/book"))!.body;
  assert.deepEqual([sent.formFields, sent.legalConsentResponses], [[{ name: "phone", value: "+1 617 555 0100" }], [{ communicationTypeId: "5457724", consented: false }]]);
});

test("host_confirms: an offline page is booked as a request the user confirms; its state stays requested", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "3102", start: MONDAY_9 });
  assert.deepEqual(offer.offer.booking, { methods: ["host_confirms"] });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([r.json.state, r.json.end], ["requested", "2027-03-15T13:45:00Z"]);
  const st = (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(st, { id: r.json.id, state: "requested", service: "3102", start: MONDAY_9, end: "2027-03-15T13:45:00Z", date: "2027-03-15", local_time: "09:00", timezone: "America/New_York", updated_at: "2027-03-11T15:00:00Z" });
});

test("state follows the CRM meeting's outcome; a cancel is the business's to do, and an already cancelled one answers cancelled", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: "3101", start: MONDAY_9 })) });
  const state = async () => (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json.state;
  assert.equal(await state(), "confirmed");
  const search = t.hs.calls.filter((c) => c.path === "/crm/objects/2026-09/meetings/search").at(-1)!;
  assert.deepEqual(search.body.filterGroups[0].filters[0], { propertyName: "associations.contact", operator: "EQ", value: t.hs.state.contacts[0].id });
  const del = await t.bizplug.call("DELETE", `/v1/appointment/${r.json.id}`, { token });
  assert.deepEqual([del.status, del.json.error.code], [409, "unavailable"], "HubSpot's API cannot cancel a booking");
  const m = t.hs.state.meetings[0].properties;
  for (const [outcome, want] of [["COMPLETED", "completed"], ["NO_SHOW", "no_show"], ["RESCHEDULED", "cancelled"], ["CANCELED", "cancelled"]]) {
    m.hs_meeting_outcome = outcome;
    assert.equal(await state(), want, outcome);
  }
  assert.deepEqual((await t.bizplug.call("DELETE", `/v1/appointment/${r.json.id}`, { token })).json, { state: "cancelled" });
});

test("a lost answer is never a second booking: the retry finds the CRM meeting the first attempt made", async () => {
  const t = instance();
  const token = await t.connect();
  const body = appointment(await quoted(t, token, { service: "3101", start: "2027-03-16T13:00:00Z" }));
  t.hs.lose((c) => c.method === "POST" && c.path.endsWith("/book"));
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.hs.state.bookings.length, 1, "HubSpot made it; the adapter did not hear");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.hs.state.bookings.length, 1, "found, not made again");
  assert.equal(t.hs.calls.filter((c) => c.method === "POST" && c.path.endsWith("/book")).length, 1);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${again.json.id}`, { token })).json.state, "confirmed");
});

test("a time taken since the offer: 409, nothing made; an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "3101", start: "2027-03-17T13:00:00Z" });
  t.hs.state.bookings.push({ slug: "northwind/discovery", start: Date.parse("2027-03-17T13:00:00Z"), end: Date.parse("2027-03-17T13:30:00Z"), status: "SCHEDULED" });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.hs.state.bookings.length, 1);
  const late = await quoted(t, token, { service: "3101", start: MONDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(late) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
});

test("partner_link: paid pages, questions and consent go to the business's own HubSpot page; BizPlug sends no customer", async () => {
  const t = instance();
  const token = await t.connect();
  for (const [service, page] of [["3103", "workshop"], ["3104", "intake"], ["3105", "eu-call"]]) {
    const offer = await quoted(t, token, { service, start: MONDAY_9 });
    assert.deepEqual(offer.offer.booking.methods, ["partner_link"]);
    const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: { method: "partner_link", offer: offer.signature.jws, ...offer.offer.request } });
    assert.equal(r.json.state, "redirect", r.text);
    const go = await t.bizplug.browse(new URL(r.json.url).pathname);
    assert.deepEqual([go.status, go.headers.get("location")], [302, `https://meetings.hubspot.com/northwind/${page}`]);
  }
  assert.equal(t.hs.calls.some((c) => c.method === "POST" && c.path.endsWith("/book")), false, "nothing booked by the adapter");
});

test("BizPlug's signature on every call; ids and offers open only through their own connection; no reschedule", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const body = appointment(await quoted(t, token, { service: "3101", start: MONDAY_9 }));
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404);
  assert.equal((await t.bizplug.call("POST", `/v1/appointment/${r.json.id}/reschedule`, { token, body })).status, 404, "HubSpot's API does not reschedule");
});

test("names: the last word is the last name", () => {
  assert.deepEqual(splitName(" Ana  Maria Silva "), { firstName: "Ana Maria", lastName: "Silva" });
  assert.deepEqual(splitName("Prince"), { firstName: "Prince", lastName: "" });
});
