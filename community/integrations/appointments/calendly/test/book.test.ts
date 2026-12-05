/** Signed offers, appointments made once, a lost answer, a time taken meanwhile, the business's own page, state, cancelling, and BizPlug's signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyJws } from "../../../kit/src/index.ts";
import { CUSTOMER, NOTE_Q, instance } from "./helpers.ts";

const MONDAY_9 = "2027-03-29T07:00:00Z";
const CHECKUP = "CHECKUP000000001";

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
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  assert.equal(offer.kind, "signed_appt_offer");
  const o = offer.offer;
  assert.deepEqual([o.kind, o.contract, o.node_id, o.canonical_domain], ["appt_offer", "appt/1", "calendly", "adapters.example"]);
  assert.equal(Date.parse(o.valid_until) - Date.parse(o.generated_at), 10 * 60_000);
  assert.deepEqual(o.request, { service: CHECKUP, start: MONDAY_9 });
  assert.deepEqual(o.appointment, { service: { id: CHECKUP, name: "Check-up and cleaning" }, start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels", duration_minutes: 45 });
  assert.deepEqual([o.price, o.booking], [null, { methods: ["instant"] }]);
  const jwks = (await t.bizplug.browse("/.well-known/jwks.json")).json;
  const v = verifyJws(offer.signature.jws, jwks);
  assert.ok(v.ok);
  assert.deepEqual(v.ok && v.payload, o, "the signature is over the offer as sent");

  const no = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CHECKUP, start: "2027-03-29T07:10:00Z" } });
  assert.deepEqual([no.json.state, no.json.reason], ["unavailable", "not_open"]);
  assert.deepEqual(no.json.alternatives, [{ start: MONDAY_9, date: "2027-03-29", local_time: "09:00" }, { start: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:45" }, { start: "2027-03-29T08:30:00Z", date: "2027-03-29", local_time: "10:30" }]);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "CLASS00000000001", start: MONDAY_9 } })).json.reason, "not_bookable_online");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CHECKUP, start: MONDAY_9, duration: 60 } })).json.reason, "duration_not_offered");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CHECKUP, start: MONDAY_9, staff: "7" } })).json.reason, "unknown_staff");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: "WHITENING0000001", start: MONDAY_9 } })).status, 404, "paid: not a service here");
});

test("instant: one Calendly booking from one offer, marked with it, however often BizPlug sends it", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  const body = appointment(offer, { note: "First visit; a <b>crown</b> lower left." });
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.state, r.json.start, r.json.end], ["confirmed", MONDAY_9, "2027-03-29T07:45:00Z"]);
  assert.ok(r.json.id.length <= 128, `${r.json.id.length}`);
  assert.equal(t.cal.state.events.length, 1);
  const sent = t.cal.calls.find((c) => c.method === "POST" && c.path === "/invitees")!.body;
  assert.deepEqual(
    { ...sent, tracking: { ...sent.tracking, utm_content: "<key>" } },
    {
      event_type: "https://api.calendly.com/event_types/CHECKUP000000001",
      start_time: MONDAY_9,
      invitee: { name: "Ana Silva", email: "ana@example.com", timezone: "Europe/Brussels" },
      location: { kind: "physical", location: "Veldstraat 1, 9000 Gent" },
      questions_and_answers: [{ question: NOTE_Q, answer: "First visit; a crown lower left.", position: 0 }],
      tracking: { utm_campaign: null, utm_source: "bizplug", utm_medium: null, utm_content: "<key>", utm_term: null, salesforce_uuid: null },
    },
  );
  assert.match(sent.tracking.utm_content, /^[A-Za-z0-9_-]{16,64}$/);

  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, r.json, "the same offer again: the same appointment");
  assert.equal(t.cal.state.events.length, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "partner_link" } })).status, 400, "an offer is placed one way only");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-29T07:45:00Z" } })).status, 400, "another time than offered");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, customer: { name: "Ana" } } })).status, 400, "an email is required");
  const state = (await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token })).json;
  assert.deepEqual(state, { id: r.json.id, state: "confirmed", service: CHECKUP, start: MONDAY_9, end: "2027-03-29T07:45:00Z", date: "2027-03-29", local_time: "09:00", timezone: "Europe/Brussels", updated_at: "2027-03-25T10:00:00Z" });
});

test("a required phone question and an outbound call take the customer's phone; without one, 400 and nothing made", async () => {
  const t = instance();
  const token = await t.connect();
  const consult = await quoted(t, token, { service: "CONSULT000000001", start: MONDAY_9 });
  const { phone: _p, ...noPhone } = CUSTOMER;
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(consult, { customer: noPhone }) })).status, 400);
  assert.equal(t.cal.state.events.length, 0);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(consult, { note: "Lower left." }) });
  assert.equal(r.json.state, "confirmed", r.text);
  const sent = t.cal.calls.filter((c) => c.path === "/invitees").at(-1)!.body;
  assert.deepEqual([sent.location, sent.questions_and_answers], [{ kind: "google_conference" }, [{ question: "Phone number", answer: "+32 470 12 34 56", position: 0 }, { question: "Please share anything that will help prepare for our meeting.", answer: "Lower left.", position: 1 }]]);

  const call = await quoted(t, token, { service: "CALLBACK00000001", start: "2027-03-30T07:00:00Z" });
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(call) })).json.state, "confirmed");
  const sent2 = t.cal.calls.filter((c) => c.path === "/invitees").at(-1)!.body;
  assert.deepEqual([sent2.location, sent2.questions_and_answers], [{ kind: "outbound_call", location: "+32 470 12 34 56" }, undefined], "no question for the note: it is not sent");
});

test("a lost answer is never a second booking: the retry finds what the first attempt made by its mark", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: "2027-03-30T07:00:00Z" });
  const body = appointment(offer);
  t.cal.lose((c) => c.method === "POST" && c.path === "/invitees");
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.deepEqual([first.status, first.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(t.cal.state.events.length, 1, "Calendly made it; the adapter did not hear");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body })).status, 503, "right away: still being placed");
  t.time.advance(2 * 60_000 + 1000);
  const again = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(again.json.state, "confirmed", again.text);
  assert.equal(t.cal.state.events.length, 1, "found, not made again");
  const listed = t.cal.calls.filter((c) => c.method === "GET" && c.path === "/scheduled_events");
  assert.deepEqual(listed.map((c) => [c.query.invitee_email, c.query.min_start_time, c.query.max_start_time]), [["ana@example.com", "2027-03-30T06:59:00Z", "2027-03-30T07:01:00Z"]]);
  assert.deepEqual((await t.bizplug.call("POST", "/v1/appointment", { token, body })).json, again.json);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${again.json.id}`, { token })).json.state, "confirmed");
});

test("a time taken since the offer: 409, nothing made, and the offer may be tried again once the time is free", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: "2027-03-31T07:00:00Z" });
  t.cal.state.events.push({ uri: "https://api.calendly.com/scheduled_events/someone-else", status: "active", start_time: "2027-03-31T07:00:00.000000Z", end_time: "2027-03-31T07:45:00.000000Z" });
  const taken = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(t.cal.state.events.length, 1);
  t.cal.state.events.pop();
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) })).json.state, "confirmed");
});

test("an event type that turned paid after the offer: Calendly refuses, 400, nothing made", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  t.cal.state.eventTypes[0].is_paid = true;
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400, "the adapter still holds the event type a minute, and Calendly says why");
  assert.match(r.json.error.message, /require payment/);
  assert.equal(t.cal.state.events.length, 0);
});

test("an expired offer books nothing", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  t.time.advance(10 * 60_000 + 1000);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(offer) });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /expired/);
  assert.equal(t.cal.state.events.length, 0);
});

test("partner_link: a service with a question only the customer can answer is booked on the business's own Calendly page; BizPlug sends no customer", async () => {
  const t = instance();
  const token = await t.connect();
  const offer = await quoted(t, token, { service: "INTAKE0000000001", start: MONDAY_9 });
  assert.deepEqual([offer.offer.price, offer.offer.booking], [null, { methods: ["partner_link"] }]);
  const body = { method: "partner_link", offer: offer.signature.jws, ...offer.offer.request };
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "instant", customer: CUSTOMER } })).status, 400);
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(r.json.state, "redirect", r.text);
  assert.match(r.json.url, /^https:\/\/adapters\.example\/go\//);
  const go = await t.bizplug.browse(new URL(r.json.url).pathname);
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://calendly.com/studio-dental/insurance-intake?month=2027-03&date=2027-03-29"]);
  assert.equal(t.cal.calls.some((c) => c.method === "POST"), false, "nothing made by the adapter");
});

test("cancel: the customer cancels once; a cancelled one stays cancelled; one that has started is the business's to handle", async () => {
  const t = instance();
  const token = await t.connect();
  const made = async (start: string) => (await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: CHECKUP, start })) })).json.id;
  const id = await made(MONDAY_9);
  const del = () => t.bizplug.call("DELETE", `/v1/appointment/${id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  const sent = t.cal.calls.filter((c) => c.path.endsWith("/cancellation"));
  assert.deepEqual([sent.length, sent[0].body], [1, { reason: "Cancelled by the customer through BizPlug." }]);
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(t.cal.calls.filter((c) => c.path.endsWith("/cancellation")).length, 1, "nothing sent again");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${id}`, { token })).json.state, "cancelled");

  const soon = await made("2027-03-25T12:30:00Z");
  t.time.advance(4 * 3600_000);
  const late = await t.bizplug.call("DELETE", `/v1/appointment/${soon}`, { token });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${soon}`, { token })).json.state, "completed", "active and over");
  const ev = t.cal.state.invitees.at(-1)!;
  ev.no_show = { uri: "https://api.calendly.com/invitee_no_shows/X", created_at: "2027-03-25T14:00:00.000000Z" };
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${soon}`, { token })).json.state, "no_show");
});

test("moved by the customer on Calendly's own page: the old id answers rescheduled and names the new one", async () => {
  const t = instance();
  const token = await t.connect();
  const first = await t.bizplug.call("POST", "/v1/appointment", { token, body: appointment(await quoted(t, token, { service: CHECKUP, start: "2027-04-01T07:00:00Z" })) });
  const eventUuid = t.cal.state.events[0].uri.split("/").pop();
  t.cal.rescheduleOnPage(eventUuid, Date.parse("2027-04-01T08:30:00Z"));
  const old = (await t.bizplug.call("GET", `/v1/appointment/${first.json.id}`, { token })).json;
  assert.equal(old.state, "rescheduled");
  const moved = (await t.bizplug.call("GET", `/v1/appointment/${old.rescheduled_to}`, { token })).json;
  assert.deepEqual([moved.state, moved.start, moved.local_time], ["confirmed", "2027-04-01T08:30:00Z", "10:30"]);
  assert.equal((await t.bizplug.call("DELETE", `/v1/appointment/${first.json.id}`, { token })).status, 409, "the old one was moved: cancel the new one");
  assert.deepEqual((await t.bizplug.call("DELETE", `/v1/appointment/${old.rescheduled_to}`, { token })).json, { state: "cancelled" });
  assert.equal((await t.bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: {} })).status, 404, "no reschedule through this adapter");
});

test("BizPlug's signature on every call: none, a stranger's, the same one twice, another connection's appointment or offer", async () => {
  const t = instance();
  const token = await t.connect();
  const other = await t.connect();
  const offer = await quoted(t, token, { service: CHECKUP, start: MONDAY_9 });
  const body = appointment(offer);
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/appointment", { token, body })).status, 401);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { service: CHECKUP, start: MONDAY_9 }, signature: "test" })).status, 401, "the development signature is refused outside development mode");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token: other, body })).status, 400, "an offer made for another connection");
  const sig = t.bizplug.signature("POST", "/v1/appointment", JSON.stringify(body));
  const r = await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig });
  assert.equal(r.json.state, "confirmed");
  assert.equal((await t.bizplug.call("POST", "/v1/appointment", { token, body, signature: sig })).status, 401, "a signature is used once");
  assert.equal((await t.bizplug.call("GET", `/v1/appointment/${r.json.id}`, { token: other })).status, 404, "an id opens only through its own connection");
  assert.equal(t.cal.state.events.length, 1);
});
