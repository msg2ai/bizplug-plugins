/** table/1 on Tilby: open times derived from booking shifts and bookings, a signed slot, a provisional booking made once. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { shiftDays, shiftMinutes, shiftOn } from "../src/tables.ts";
import { CUSTOMER, instance } from "./helpers.ts";

type Slot = { slot: string; local_time: string; available: boolean; reason?: string; shift: { id: string } };

test("shifts: both documented ways of writing times and weekdays are read", () => {
  assert.deepEqual([shiftMinutes("12:00:00"), shiftMinutes("19:30"), shiftMinutes(68400), shiftMinutes("noon"), shiftMinutes(null)], [720, 1170, 1140, null, null]);
  assert.deepEqual([...shiftDays(["Mo, Tu, We"])], ["mon", "tue", "wed"]);
  assert.deepEqual([...shiftDays(["Sa", "Su"])], ["sat", "sun"]);
  const lunch = { id: 1, start_period: "2020-01-01", end_period: "2030-12-31", weekdays_period: ["Mo", "Tu"] };
  assert.equal(shiftOn(lunch, "2027-03-02"), true);
  assert.equal(shiftOn(lunch, "2027-03-03"), false, "a Wednesday");
  assert.equal(shiftOn({ ...lunch, end_period: "2027-03-01T00:00:00.000Z" }, "2027-03-02"), false, "after its period");
});

test("availability: a shift's online seat limit against its bookings; a shift with no limit takes requests", async () => {
  const t = instance("tables");
  const token = await t.connect();
  const ask = async (q: string) => (await t.bizplug.call("GET", `/v1/availability?${q}`, { token })).json;
  const tue = await ask("date=2027-03-02&party=2");
  assert.equal(tue.timezone, "Europe/Rome");
  const lunch = tue.slots.filter((s: Slot) => s.shift.id === "1");
  assert.deepEqual(lunch.map((s: Slot) => [s.local_time, s.slot]), [["12:00", "2027-03-02T11:00:00Z"], ["12:30", "2027-03-02T11:30:00Z"], ["13:00", "2027-03-02T12:00:00Z"], ["13:30", "2027-03-02T12:30:00Z"], ["14:00", "2027-03-02T13:00:00Z"]]);
  assert.ok(lunch.every((s: Slot) => s.available), "16 of 20 seats taken: 2 more fit");
  const dinner = tue.slots.filter((s: Slot) => s.shift.id === "2");
  assert.deepEqual([dinner[0].local_time, dinner.at(-1).local_time, dinner.length], ["19:00", "22:30", 8]);
  assert.deepEqual(dinner[0], { slot: "2027-03-02T18:00:00Z", local_time: "19:00", shift: { id: "2", name: "Cena" }, available: true, methods: ["host_confirms"] });

  const five = await ask("date=2027-03-02&party=5");
  assert.deepEqual(five.slots.filter((s: Slot) => s.shift.id === "1").map((s: Slot) => s.reason), ["full", "full", "full", "full", "full"]);
  assert.ok(five.slots.filter((s: Slot) => s.shift.id === "2").every((s: Slot) => s.available), "no limit: the restaurant decides");
  assert.equal((await ask("date=2027-03-02&party=25")).slots[0].reason, "party_too_large");
  // Today, 13:00 in Rome: an hour's notice.
  const today = (await ask("date=2027-03-01&party=2")).slots.filter((s: Slot) => s.shift.id === "1");
  assert.deepEqual(today.map((s: Slot) => s.available), [false, false, false, false, true]);
  assert.equal((await ask("date=2027-03-07&party=2")).slots.some((s: Slot) => s.shift.id === "1"), false, "no lunch shift on Sundays");
  assert.equal((await t.bizplug.call("GET", "/v1/availability?date=2027-03-02&party=0", { token })).status, 400);
});

test("reservation host_confirms: a provisional Tilby booking from a signed slot, made once; its state and cancelling", async () => {
  const t = instance("tables");
  const token = await t.connect();
  const q = await t.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T18:30:00Z", party: 4 } });
  assert.equal(q.json.state, "available", q.text);
  const offer = q.json.offer.offer;
  assert.deepEqual(offer.reservation, { local_time: "19:30", timezone: "Europe/Rome", duration_minutes: 90, shift: { id: "2", name: "Cena" }, methods: ["host_confirms"] });
  const body = { method: "host_confirms", offer: q.json.offer.signature.jws, slot: "2027-03-02T18:30:00Z", party: 4, customer: CUSTOMER, note: "Un seggiolone" };
  const r = await t.bizplug.call("POST", "/v1/reservation", { token, body });
  assert.equal(r.json.state, "requested", r.text);
  const made = [...t.tilby.state.bookings.values()].filter((b) => b.id !== 900);
  assert.equal(made.length, 1);
  const b = made[0];
  assert.deepEqual(
    { booked_for: b.booked_for, duration: b.duration, people: b.people, shift_id: b.shift_id, status: b.status, source: b.source, notes: b.notes },
    { booked_for: "2027-03-02T18:30:00Z", duration: 90, people: 4, shift_id: 2, status: "provisional", source: "BizPlug", notes: "Un seggiolone - Tel. +39 333 1234567 - ana@example.com" },
  );
  assert.match(b.external_id, /^bizplug-/);
  assert.deepEqual((await t.bizplug.call("POST", "/v1/reservation", { token, body })).json, r.json, "the same offer twice is one booking");
  assert.equal(t.tilby.state.bookings.size, 2);

  const state = async () => (await t.bizplug.call("GET", `/v1/reservation/${r.json.id}`, { token })).json;
  assert.deepEqual(await state(), { id: r.json.id, state: "requested", slot: "2027-03-02T18:30:00Z", party: 4 });
  b.status = "confirmed";
  assert.equal((await state()).state, "confirmed");

  // The same customer reserving again is the same Tilby customer.
  const q2 = await t.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-03T18:30:00Z", party: 2 } });
  await t.bizplug.call("POST", "/v1/reservation", { token, body: { ...body, offer: q2.json.offer.signature.jws, slot: "2027-03-03T18:30:00Z", party: 2 } });
  assert.equal(t.tilby.state.customers.size, 1);

  const del = () => t.bizplug.call("DELETE", `/v1/reservation/${r.json.id}`, { token });
  assert.deepEqual((await del()).json, { state: "cancelled" });
  assert.equal(b.status, "cancelled");
  assert.deepEqual((await del()).json, { state: "cancelled" });
  b.status = "arrived";
  assert.equal((await del()).status, 409, "a seated table is not cancelled from the chat");
});

test("reservation: a time that filled since the offer, a changed party, an area, an expired offer: nothing is booked", async () => {
  const t = instance("tables");
  const token = await t.connect();
  const q = await t.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T11:30:00Z", party: 3 } });
  assert.equal(q.json.state, "available");
  const body = { method: "host_confirms", offer: q.json.offer.signature.jws, slot: "2027-03-02T11:30:00Z", party: 3, customer: CUSTOMER };
  const reserve = (over: Record<string, unknown> = {}) => t.bizplug.call("POST", "/v1/reservation", { token, body: { ...body, ...over } });
  assert.equal((await reserve({ party: 4 })).status, 400);
  assert.equal((await reserve({ method: "instant" })).status, 400);
  t.tilby.state.bookings.set(901, { id: 901, booked_for: "2027-03-02T11:15:00.000Z", duration: 60, people: 3, status: "provisional", shift_id: 1, deleted_at: null });
  const full = await reserve();
  assert.deepEqual([full.status, full.json.error.code], [409, "unavailable"]);
  assert.equal(t.tilby.state.bookings.size, 2, "nothing made");

  // A full time is quoted as unavailable with the nearest open ones of the day.
  const unavailable = await t.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T11:30:00Z", party: 3 } });
  assert.equal(unavailable.json.state, "unavailable");
  assert.equal(unavailable.json.reason, "full");
  assert.equal(unavailable.json.alternatives.length, 3);
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T11:45:00Z", party: 2 } })).json.reason, "closed", "not a time the restaurant offers");
  assert.equal((await t.bizplug.call("POST", "/v1/quote", { token, body: { slot: "2027-03-02T18:30:00Z", party: 2, area: "3" } })).status, 400);

  t.tilby.state.bookings.delete(901);
  t.time.advance(10 * 60_000 + 1);
  assert.match((await reserve()).json.error.message, /expired/);
});
