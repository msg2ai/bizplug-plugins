/** Quotes and bookings on Bókun: a signed price for exactly the tickets asked, one offer one booking, its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws } from "../../../kit/src/index.ts";
import { bookingUuid } from "../src/app.ts";
import { CAPRI, clock, CUSTOMER, fakeOcto, instance } from "./helpers.ts";

const quote = async (t: ReturnType<typeof instance>, token: string, body: Record<string, unknown> = CAPRI) => t.bizplug.call("POST", "/v1/quote", { token, body });

test("quote: Bókun's price for exactly these tickets, signed with the adapter's key, valid at most 15 minutes", async () => {
  const t = instance();
  const token = await t.connect();
  const q = await quote(t, token, { ...CAPRI, tickets: [...CAPRI.tickets].reverse() });
  assert.equal(q.json.state, "quoteable", q.text);
  const env = q.json.offer;
  assert.equal(env.kind, "signed_activity_offer");
  const jwks = (await t.bizplug.browse("/.well-known/jwks.json")).json;
  const v = verifyJws(env.signature.jws, jwks);
  assert.ok(v.ok, "the JWS verifies against the adapter's published key");
  assert.deepEqual(payloadOf(env.signature.jws), env.offer, "the JWS is over the offer");
  const o = env.offer;
  assert.deepEqual([o.kind, o.contract, o.canonical_domain, o.node_id], ["activity_offer", "activity/1", "adapters.example", "bokun"]);
  assert.ok(Date.parse(o.valid_until) - Date.parse(o.generated_at) <= 15 * 60_000);
  assert.deepEqual(o.request, CAPRI, "tickets sorted by category");
  assert.deepEqual(o.availability, { available: true, remaining: 12 });
  assert.deepEqual(o.activity, { product: { id: "1201:DEFAULT", title: "Capri boat tour" }, date: "2027-03-05", start: "2027-03-05T08:30:00Z", local_time: "09:30", timezone: "Europe/Rome", duration_minutes: 480, meeting_point: { name: "Amalfi harbour, Molo Pennello", address: "Molo Pennello, 84011 Amalfi, IT", latitude: 40.6333, longitude: 14.6029 } });
  assert.deepEqual(o.lines, [{ category: "adult", name: "Adult", quantity: 2, unit_price: 9500, total: 19000 }, { category: "child", name: "Child", quantity: 1, unit_price: 5000, total: 5000 }]);
  assert.deepEqual(o.price, { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 24000, charges: [], discounts: [], taxes: [{ label: "IVA 10%", amount: 2182, included: true }], total: 24000 });
  assert.deepEqual(o.booking, { methods: ["instant"], payment: "at_business" });
  assert.deepEqual(o.cancellation, { summary: "24 hours", refund_schedule: [{ hours_before_start: 24, refund_percent: 100 }] });
  const sent = t.octo.calls.at(-1)!;
  assert.deepEqual(sent.body, { productId: "1201", optionId: "DEFAULT", localDateStart: "2027-03-05", localDateEnd: "2027-03-05", units: [{ id: "adult", quantity: 2 }, { id: "child", quantity: 1 }], currency: "EUR" });
});

test("quote: capacity, start times, categories and limits; whole-day products have no start", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (over: Record<string, unknown>) => quote(t, token, { ...CAPRI, ...over });
  const short = await ask({ date: "2027-03-06", start: "2027-03-06T08:30:00Z" });
  assert.deepEqual([short.json.state, short.json.reason, short.json.remaining], ["unavailable", "not_enough_places", 2], "3 tickets, 2 places left");
  assert.deepEqual(short.json.alternatives, [{ date: "2027-03-06", start: "2027-03-06T13:00:00Z" }]);
  assert.equal(short.json.offer, undefined, "nothing signed for what cannot be booked");
  const sold = await ask({ start: "2027-03-05T13:00:00Z" });
  assert.deepEqual([sold.json.state, sold.json.reason, sold.json.alternatives], ["unavailable", "sold_out", [{ date: "2027-03-05", start: "2027-03-05T08:30:00Z" }]]);
  assert.equal((await ask({ start: "2027-03-05T09:00:00Z" })).json.reason, "closed", "no such start time");
  assert.equal((await ask({ tickets: [{ category: "senior", quantity: 1 }] })).json.reason, "unknown_category");
  assert.equal((await ask({ tickets: [{ category: "adult", quantity: 13 }] })).json.reason, "too_many_tickets");
  assert.equal((await ask({ tickets: [{ category: "child", quantity: 7 }] })).json.reason, "too_many_tickets", "at most 6 children");
  assert.equal((await ask({ extras: [{ id: "lunch", quantity: 1 }] })).json.reason, "unknown_extra");
  assert.equal((await ask({ product: "42:X" })).json.reason, "unknown_product");
  assert.equal((await ask({ start: undefined })).status, 400, "a timed product needs a start");
  const museum = await quote(t, token, { product: "1400:STD", date: "2027-03-07", tickets: [{ category: "adult", quantity: 2 }, { category: "student", quantity: 1 }] });
  assert.equal(museum.json.state, "quoteable", museum.text);
  assert.deepEqual([museum.json.offer.offer.price.total, museum.json.offer.offer.booking.methods, museum.json.offer.offer.activity.start], [1850, ["host_confirms"], undefined]);
  assert.equal((await quote(t, token, { product: "1400:STD", date: "2027-03-07", start: "2027-03-07T08:00:00Z", tickets: [{ category: "adult", quantity: 1 }] })).status, 400);
  assert.equal((await quote(t, token, { product: "1400:GUIDED", date: "2027-03-07", tickets: [{ category: "adult", quantity: 1 }] })).json.reason, "too_few_tickets");
  assert.equal((await quote(t, token, { product: "1400:STD", date: "2027-03-08", tickets: [{ category: "adult", quantity: 1 }] })).json.reason, "closed");
});

test("quote: when Bókun's total is not the sum of its unit prices, nothing is signed", async () => {
  const octo = fakeOcto();
  // A stand-in answer whose total for the selection does not add up.
  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const res = await octo.fetch(u, init);
    if (!u.endsWith("/availability") || !init.body?.includes("units")) return res;
    const list = await res.json();
    for (const a of list) if (a.pricing) a.pricing.retail += 1;
    return new Response(JSON.stringify(list), { status: 200 });
  };
  const t = instance({ octo: { ...octo, fetch } });
  const q = await quote(t, await t.connect());
  assert.deepEqual([q.json.state, q.json.offer], ["unknown", undefined]);
});

test("book instant: a hold, then confirmed with the customer; the OCTO uuid comes from the offer; one offer, one booking", async () => {
  const t = instance();
  const token = await t.connect();
  const q = await quote(t, token);
  const body = { method: "instant", offer: q.json.offer.signature.jws, ...CAPRI, customer: CUSTOMER, note: "One of us is vegetarian." };
  const r = await t.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "confirmed");
  assert.match(r.json.reference, /^CAP-T\d+$/);
  const made = [...t.octo.state.bookings.values()];
  assert.equal(made.length, 1);
  const b = made[0];
  assert.deepEqual({ status: b.status, productId: b.productId, optionId: b.optionId, availabilityId: b.availabilityId, units: b.unitItems.map((u: { unitId: string }) => u.unitId), notes: b.notes }, { status: "CONFIRMED", productId: "1201", optionId: "DEFAULT", availabilityId: "2027-03-05T09:30:00+01:00", units: ["adult", "adult", "child"], notes: "One of us is vegetarian." });
  assert.deepEqual([b.contact.fullName, b.contact.emailAddress, b.contact.phoneNumber, b.contact.firstName, b.contact.lastName], ["Ana Maria Silva", "ana@example.com", "+39 333 1234567", "Ana Maria", "Silva"]);
  assert.match(b.resellerReference, /^BIZPLUG-/);
  assert.equal(b.emailReceipt, true);
  const again = await t.bizplug.call("POST", "/v1/book", { token, body });
  assert.deepEqual(again.json, r.json, "a repeat answers the same booking");
  assert.equal(t.octo.state.bookings.size, 1);
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token, body: { ...body, method: "host_confirms" } })).status, 400, "the offer allows instant only");
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token, body: { ...body, tickets: [{ category: "adult", quantity: 3 }] } })).status, 400, "other tickets than quoted");
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token, body: { ...body, customer: { name: "Ana" } } })).status, 400, "an email is required");
  // The places taken show at once.
  const after = await t.bizplug.call("GET", "/v1/availability?product=1201:DEFAULT&from=2027-03-05", { token });
  assert.equal(after.json.slots[0].remaining, 9);
});

test("book: refused without BizPlug's signature, with a stranger's, for another connection, or once the offer expired", async () => {
  const time = clock();
  const t = instance({ time });
  const token = await t.connect();
  const other = await t.connect();
  const q = await quote(t, token);
  const body = { method: "instant", offer: q.json.offer.signature.jws, ...CAPRI, customer: CUSTOMER };
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token, body, signature: false })).status, 401);
  assert.equal((await t.stranger.call("POST", "/v1/book", { token, body })).status, 401);
  const forged = q.json.offer.signature.jws.replace(/\.[^.]+$/, ".AAAA");
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token, body: { ...body, offer: forged } })).status, 400);
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token: other, body })).status, 400, "an offer made for another connection");
  time.advance(16 * 60_000);
  const late = await t.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(late.status, 400);
  assert.match(late.json.error.message, /expired/);
  assert.equal(t.octo.state.bookings.size, 0);
});

test("book: places sold since the quote answer 409 and book nothing; the same offer can be tried again", async () => {
  const t = instance();
  const token = await t.connect();
  const q = await quote(t, token);
  t.octo.state.sold.set("2027-03-05T09:30:00+01:00", 10); // someone else took 10 of 12
  const body = { method: "instant", offer: q.json.offer.signature.jws, ...CAPRI, customer: CUSTOMER };
  const r = await t.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.error.code, "unavailable");
  assert.equal(t.octo.state.bookings.size, 0);
  t.octo.state.sold.delete("2027-03-05T09:30:00+01:00");
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token, body })).json.state, "confirmed", "nothing was made: the claim was given back");
});

test("book: an answer lost on the way back is found by the offer's uuid, never booked twice", async () => {
  const time = clock();
  const t = instance({ time });
  const token = await t.connect();
  const q = await quote(t, token);
  const body = { method: "instant", offer: q.json.offer.signature.jws, ...CAPRI, customer: CUSTOMER };
  // Bókun confirms, and the answer is lost.
  t.octo.fail(0, (c) => c.path.endsWith("/confirm"), 1, true);
  const lost = await t.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(lost.status, 503);
  assert.equal((await t.bizplug.call("POST", "/v1/book", { token, body })).status, 503, "claimed for a while: no second attempt at once");
  time.advance(3 * 60_000);
  const r = await t.bizplug.call("POST", "/v1/book", { token, body });
  assert.equal(r.json.state, "confirmed", r.text);
  assert.equal(t.octo.state.bookings.size, 1);
  const uuid = [...t.octo.state.bookings.keys()][0];
  assert.equal(t.octo.calls.filter((c) => c.method === "POST" && c.path === "/bookings").length, 1, "one hold");
  assert.equal(t.octo.calls.filter((c) => c.method === "GET" && c.path === `/bookings/${uuid}`).length, 2, "looked up by uuid before each attempt");
  // And the hold itself lost: the retry finds it ON_HOLD and confirms it.
  const t2 = instance({ time });
  const token2 = await t2.connect();
  const q2 = await quote(t2, token2);
  const body2 = { ...body, offer: q2.json.offer.signature.jws };
  t2.octo.fail(0, (c) => c.method === "POST" && c.path === "/bookings", 1, true);
  assert.equal((await t2.bizplug.call("POST", "/v1/book", { token: token2, body: body2 })).status, 503);
  time.advance(3 * 60_000);
  assert.equal((await t2.bizplug.call("POST", "/v1/book", { token: token2, body: body2 })).json.state, "confirmed");
  assert.equal(t2.octo.state.bookings.size, 1);
  assert.equal([...t2.octo.state.bookings.values()][0].status, "CONFIRMED");
  assert.match([...t2.octo.state.bookings.keys()][0], /^[0-9a-f-]{36}$/);
  assert.notEqual(bookingUuid("a", "b"), bookingUuid("a", "c"));
});

test("book host_confirms: a product Bókun does not confirm at once is a request; partner_link answers the business's page", async () => {
  const t = instance();
  const token = await t.connect({ booking_url: "https://amalfiboats.example/book/{product}?date={date}&n={tickets}" });
  const ask = { product: "1400:STD", date: "2027-03-07", tickets: [{ category: "adult", quantity: 2 }] };
  const q = await quote(t, token, ask);
  assert.deepEqual(q.json.offer.offer.booking.methods, ["host_confirms", "partner_link"]);
  assert.match(q.json.offer.offer.booking.direct_booking_url, /^https:\/\/adapters\.example\/go\//);
  const r = await t.bizplug.call("POST", "/v1/book", { token, body: { method: "host_confirms", offer: q.json.offer.signature.jws, ...ask, customer: CUSTOMER } });
  assert.deepEqual([r.json.state, r.json.reference], ["requested", undefined], r.text);
  assert.equal([...t.octo.state.bookings.values()][0].status, "PENDING");
  assert.equal((await t.bizplug.call("GET", `/v1/book/${r.json.id}`, { token })).json.state, "requested");
  const q2 = await quote(t, token, ask);
  const link = await t.bizplug.call("POST", "/v1/book", { token, body: { method: "partner_link", offer: q2.json.offer.signature.jws, ...ask, customer: CUSTOMER } });
  assert.deepEqual(link.json, { state: "redirect", url: q2.json.offer.offer.booking.direct_booking_url });
  const go = await t.bizplug.browse(new URL(link.json.url).pathname);
  assert.deepEqual([go.status, go.headers.get("location")], [302, "https://amalfiboats.example/book/1400?date=2027-03-07&n=2"]);
  assert.equal(t.octo.state.bookings.size, 1, "a link books nothing");
});

test("state and cancelling: Bókun's status mapped, a refund when fully refundable, idempotent; past the cut-off 409", async () => {
  const time = clock();
  const t = instance({ time });
  const token = await t.connect();
  const q = await quote(t, token);
  const r = await t.bizplug.call("POST", "/v1/book", { token, body: { method: "instant", offer: q.json.offer.signature.jws, ...CAPRI, customer: CUSTOMER } });
  const s = await t.bizplug.call("GET", `/v1/book/${r.json.id}`, { token });
  assert.deepEqual({ ...s.json, updated_at: undefined }, { id: r.json.id, state: "confirmed", reference: r.json.reference, product: "1201:DEFAULT", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: 3, updated_at: undefined });
  const other = await t.connect();
  assert.equal((await t.bizplug.call("GET", `/v1/book/${r.json.id}`, { token: other })).status, 404, "another connection's booking id");
  assert.equal((await t.bizplug.call("GET", "/v1/book/not-a-booking-id-at-all-really", { token })).status, 404);
  assert.equal((await t.bizplug.call("DELETE", `/v1/book/${r.json.id}`, { token, signature: false })).status, 401);
  const c = await t.bizplug.call("DELETE", `/v1/book/${r.json.id}`, { token });
  assert.deepEqual(c.json, { state: "cancelled", refund: { amount: 24000, currency: "EUR" } });
  assert.deepEqual((await t.bizplug.call("DELETE", `/v1/book/${r.json.id}`, { token })).json, c.json, "idempotent");
  assert.equal((await t.bizplug.call("GET", `/v1/book/${r.json.id}`, { token })).json.state, "cancelled");
  // Another booking, then the day before the tour (inside Bókun's 24 hours): no longer cancellable.
  const q2 = await quote(t, token);
  const r2 = await t.bizplug.call("POST", "/v1/book", { token, body: { method: "instant", offer: q2.json.offer.signature.jws, ...CAPRI, customer: CUSTOMER } });
  time.set(Date.parse("2027-03-04T12:00:00Z"));
  const late = await t.bizplug.call("DELETE", `/v1/book/${r2.json.id}`, { token });
  assert.equal(late.status, 409, late.text);
  assert.equal([...t.octo.state.bookings.values()].filter((b) => b.status === "CONFIRMED").length, 1);
});
