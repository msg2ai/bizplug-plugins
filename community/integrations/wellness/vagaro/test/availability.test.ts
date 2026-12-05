/** Open times: one search per local day, Vagaro's local "HH:MM" read in the business's zone, across the night clocks change. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTHONY, GABRIELLE, MENS, makeApp } from "./helpers.ts";
import { idOf } from "../src/app.ts";

const mens = encodeURIComponent(idOf(MENS));
type Slot = { start: string; end: string; date: string; local_time: string; staff_ids?: string[]; methods: string[] };

test("availability: open times of every performer, with who is free, never in the past", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", `/v1/availability?service=${mens}&from=2027-03-11&to=2027-03-12`, { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["America/New_York", 30, false]);
  const slots = r.json.slots as Slot[];
  // Thursday: it is 10:00, so 10:00 on is open (Anthony to 11:30, Gabrielle to 12:00).
  assert.deepEqual(slots[0], { start: "2027-03-11T15:00:00Z", end: "2027-03-11T15:30:00Z", date: "2027-03-11", local_time: "10:00", staff_ids: [idOf(ANTHONY), idOf(GABRIELLE)], methods: ["partner_link"] });
  assert.deepEqual(slots.find((s) => s.date === "2027-03-11" && s.local_time === "12:00")?.staff_ids, [idOf(GABRIELLE)]);
  assert.equal(slots.filter((s) => s.date === "2027-03-11").length, 5);
  assert.equal(slots.filter((s) => s.date === "2027-03-12").length, 7, "09:00 to 12:00");
  const searched = app.system.calls.filter((c) => c.path.endsWith("/appointments/availability"));
  assert.deepEqual(searched.map((c) => c.body.appointmentDate), ["2027-03-11", "2027-03-12"], "one search per local day");
  assert.deepEqual(searched[0].body.bookingItems, [{ serviceId: MENS }]);
});

test("availability: across the spring-forward night, a time that does not exist is never offered", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", `/v1/availability?service=${mens}&from=2027-03-13&to=2027-03-15`, { token });
  const slots = r.json.slots as Slot[];
  const sunday = slots.filter((s) => s.date === "2027-03-14");
  assert.deepEqual(sunday.map((s) => s.local_time), ["10:00", "10:30", "11:00", "11:30", "12:00"], "02:30 does not exist that night");
  assert.equal(sunday[0].start, "2027-03-14T14:00:00Z", "summer time: UTC-4");
  assert.equal(slots.find((s) => s.date === "2027-03-13")!.start, "2027-03-13T14:00:00Z", "winter time: UTC-5");
});

test("availability: one person, their own length; in another time zone; and what is refused", async () => {
  const app = makeApp();
  const token = await app.connect();
  const one = await app.bizplug.call("GET", `/v1/availability?service=womens-cut&from=2027-03-12&staff=${encodeURIComponent(idOf(GABRIELLE))}`, { token });
  assert.equal(one.status, 200, one.text);
  assert.equal(one.json.duration_minutes, 60);
  assert.deepEqual(one.json.slots[0], { start: "2027-03-12T15:00:00Z", end: "2027-03-12T16:00:00Z", date: "2027-03-12", local_time: "10:00", staff_ids: [idOf(GABRIELLE)], methods: ["partner_link"] });
  assert.deepEqual(app.system.calls.at(-1)!.body.bookingItems, [{ serviceId: "womens-cut", serviceProviderIds: [GABRIELLE] }]);

  const away = await app.bizplug.call("GET", `/v1/availability?service=${mens}&from=2027-03-12&timezone=Europe/Brussels`, { token });
  const first = (away.json.slots as Slot[])[0];
  assert.deepEqual([away.json.timezone, first.date, first.local_time, first.start], ["Europe/Brussels", "2027-03-12", "15:00", "2027-03-12T14:00:00Z"]);

  const ask = (q: string) => app.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=nope&from=2027-03-12")).status, 404);
  assert.equal((await ask("service=addon-1&from=2027-03-12")).status, 404, "an add-on is not a service");
  for (const q of [`service=${mens}&from=2027-03-12&staff=someone`, `service=${mens}&from=2027-03-12&duration=60`, `service=${mens}&from=2027-03-01`, `service=${mens}&from=2027-03-12&to=2027-03-30`]) assert.equal((await ask(q)).status, 400, q);
});
