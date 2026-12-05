/** table/1 quotes and reservations on resOS: a signed time, one booking per offer, its state and cancelling. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { CUSTOMER, makeApp } from "./helpers.ts";

const SLOT = "2027-03-02T18:30:00Z"; // Tuesday 19:30 in Copenhagen

async function offered(app = makeApp(), fields: Record<string, string> = {}, ask: Record<string, unknown> = { slot: SLOT, party: 4 }) {
  const token = await app.connect(fields);
  const q = await app.bizplug.call("POST", "/v1/quote", { token, body: ask });
  assert.equal(q.json.state, "available", q.text);
  const body = { method: fields.confirmation === "approved" ? "instant" : "host_confirms", offer: q.json.offer.signature.jws, ...ask, customer: CUSTOMER, note: "A high chair, <b>please</b>" };
  const reserve = (over: Record<string, unknown> = {}, t = token) => app.bizplug.call("POST", "/v1/reservation", { token: t, body: { ...body, ...over } });
  return { app, token, offer: q.json.offer.offer, jws: q.json.offer.signature.jws as string, reserve };
}

test("quote: a signed offer for one time, with the seating's duration by party size; unavailable with nearby times", async () => {
  const { app, token, offer } = await offered();
  assert.deepEqual(offer.reservation, { local_time: "19:30", timezone: "Europe/Copenhagen", duration_minutes: 120, shift: { id: "dinner2", name: "Aften" }, methods: ["host_confirms"] });
  assert.deepEqual(offer.request, { slot: SLOT, party: 4 });
  const quote = async (body: Record<string, unknown>) => (await app.bizplug.call("POST", "/v1/quote", { token, body })).json;
  assert.equal((await quote({ slot: SLOT, party: 6 })).offer.offer.reservation.duration_minutes, 150);
  const full = await quote({ slot: "2027-03-02T18:00:00Z", party: 3 });
  assert.deepEqual([full.state, full.reason, full.alternatives.length], ["unavailable", "full", 3]);
  assert.equal((await quote({ slot: "2027-03-02T18:10:00Z", party: 2 })).reason, "closed", "not a time the restaurant offers");
  assert.equal((await quote({ slot: "2027-03-03T18:30:00Z", party: 2 })).reason, "closed", "closed for a private event");
  assert.equal((await quote({ slot: "2027-03-07T00:00:00Z", party: 2 })).offer.offer.reservation.local_time, "01:00", "Saturday's late seating, after midnight");
  assert.equal((await quote({ slot: SLOT, party: 2, area: "terrace" })).state, "available");
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { slot: SLOT, party: 2, area: "private" } })).status, 400, "not bookable online");
});

test("reservation host_confirms: one resOS booking with status request, marked, made once; its state; cancelling", async () => {
  const { app, token, reserve, jws } = await offered();
  const r = await reserve();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, "requested");
  const posts = app.resos.to("/bookings", "POST");
  assert.equal(posts.length, 1);
  const key = app.kit.offers.key(payloadOf(jws).offer_id as string);
  assert.deepEqual(posts[0].body, {
    people: 4, dateTime: "2027-03-02 18:30",
    guest: { name: "Ana Silva", email: "ana@example.com", phone: "+45 20 12 34 56", notificationEmail: true, notificationSms: false },
    status: "request", source: "api", comment: "A high chair, please", openingHourId: "dinner2", duration: 120,
    metadata: { externalId: `bizplug-${key}`, source: "BizPlug" },
  });
  assert.deepEqual((await reserve()).json, r.json, "the same offer twice is one booking");
  assert.equal(app.resos.to("/bookings", "POST").length, 1);

  const state = async () => (await app.bizplug.call("GET", `/v1/reservation/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", slot: SLOT, party: 4 });
  const made = [...app.resos.bookings.values()].at(-1);
  made.status = "approved";
  assert.equal((await state()).state, "confirmed");
  const del = () => app.bizplug.call("DELETE", `/v1/reservation/${r.json.id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(made.status, "canceled");
  assert.deepEqual((await del()).json, { state: "cancelled" }, "twice is the same");
  assert.equal(app.resos.to(`/bookings/${made._id}/cancel`, "PUT").length, 1);
  made.status = "seated";
  assert.equal((await del()).status, 409, "a seated table is not cancelled from the chat");
  assert.equal((await app.bizplug.call("GET", "/v1/reservation/AAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  const other = await app.connect();
  assert.equal((await app.bizplug.call("GET", `/v1/reservation/${r.json.id}`, { token: other })).status, 404, "another connection's reservation");
});

test("reservation instant: a restaurant that chose approved gets confirmed bookings, by the instant method only", async () => {
  const { app, reserve } = await offered(undefined, { confirmation: "approved" });
  assert.equal((await reserve({ method: "host_confirms" })).status, 400);
  const r = await reserve();
  assert.equal(r.json.state, "confirmed", r.text);
  assert.equal(app.resos.to("/bookings", "POST")[0].body.status, "approved");
});

test("reservation: an answer lost on the way is found again by its mark, not booked twice", async () => {
  const { app, reserve, jws } = await offered();
  const key = app.kit.offers.key(payloadOf(jws).offer_id as string);
  app.resos.bookings.set("lost1", { _id: "lost1", dateTime: "2027-03-02T18:30:00.000Z", people: 4, status: "request", metadata: { externalId: `bizplug-${key}` } });
  const r = await reserve();
  assert.equal(r.json.state, "requested");
  assert.equal(app.resos.to("/bookings", "POST").length, 0, "no second booking");
  assert.equal(app.resos.to("/bookings", "GET").some((c) => c.query.get("customQuery") === `metadata.externalId:bizplug-${key}`), true);
});

test("reservation: a time that filled since the offer, a changed party, another method, an expired offer: nothing is booked", async () => {
  const { app, reserve } = await offered(undefined, {}, { slot: "2027-03-02T11:30:00Z", party: 2 });
  assert.equal((await reserve({ party: 3 })).status, 400);
  assert.equal((await reserve({ method: "instant" })).status, 400);
  app.resos.bookings.set("x1", { _id: "x1", dateTime: "2027-03-02T12:00:00.000Z", people: 2, status: "approved", openingHourId: "lunch2", source: "phone" });
  const full = await reserve();
  assert.deepEqual([full.status, full.json.error.code], [409, "unavailable"]);
  app.resos.bookings.delete("x1");
  assert.equal(app.resos.to("/bookings", "POST").length, 0);
  app.time.advance(10 * 60_000 + 1);
  assert.match((await reserve()).json.error.message, /expired/);

});

test("reservation: resOS answering 422 to the booking is 409 unavailable and books nothing", async () => {
  let refuse = true;
  const { app, reserve } = await (async () => {
    const { fakeResos, makeApp: make, clock } = await import("./helpers.ts");
    const time = clock();
    const resos = fakeResos({ now: time.now, on: (c) => (refuse && c.method === "POST" && c.path === "/bookings" ? new Response("No available tables [bookings.insert: no table]", { status: 422 }) : undefined) });
    return offered(make({ resos, time }));
  })();
  const r = await reserve();
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  refuse = false;
  app.time.advance(30_000);
  assert.equal((await reserve()).json.state, "requested", "nothing was made, so the same offer can be tried again");
});
