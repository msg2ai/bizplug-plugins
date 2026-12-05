/** Open times from Zenoti's slots: one booking request per local day, local slot times read as UTC instants across the night the clocks change. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANNA, CENTER, FACIAL, LASER, NOT_ONLINE, instance } from "./helpers.ts";

type Slot = { start: string; end: string; date: string; local_time: string; methods: string[]; staff_ids?: string[] };

test("availability over a weekend the clocks go forward: one booking request per local day, without a guest, each slot read again", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=2027-03-26&to=2027-03-29`, { token });
  assert.equal(r.status, 200, r.text);
  const made = t.zen.calls.filter((c) => c.method === "POST" && c.path === "/v1/bookings");
  assert.deepEqual(made.map((c) => c.body.date).sort(), ["2027-03-26", "2027-03-27", "2027-03-28", "2027-03-29"]);
  assert.deepEqual(made[0].body.guests, [{ items: [{ item: { id: FACIAL } }] }], "no guest: the July 2026 change lets one be given at the reserve step");
  assert.equal(made[0].body.center_id, CENTER);
  assert.equal(made[0].body.is_only_catalog_employees, true);
  assert.equal(t.zen.calls.filter((c) => c.method === "GET" && /^\/v1\/bookings\/[^/]+\/slots$/.test(c.path)).length, 4);
  const day = (d: string) => r.json.slots.filter((s: Slot) => s.date === d);
  assert.deepEqual(day("2027-03-26")[0], { start: "2027-03-26T08:00:00Z", end: "2027-03-26T09:00:00Z", date: "2027-03-26", local_time: "09:00", methods: ["instant"] }, "UTC+1");
  assert.equal(day("2027-03-26").at(-1).local_time, "17:00", "the last hour that ends by closing time");
  assert.deepEqual(day("2027-03-27").map((s: Slot) => s.local_time)[0], "10:00");
  assert.deepEqual(day("2027-03-28"), [], "closed on Sunday");
  assert.deepEqual(day("2027-03-29")[0].start, "2027-03-29T07:00:00Z", "UTC+2 after the change");
  assert.equal(r.json.slots.length, 17 + 11 + 17);
  assert.deepEqual([r.json.timezone, r.json.duration_minutes, r.json.more], ["Europe/Berlin", 60, false]);

  await t.bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=2027-03-26&to=2027-03-29`, { token });
  assert.equal(t.zen.calls.filter((c) => c.method === "POST" && c.path === "/v1/bookings").length, 4, "read again only after a minute (Zenoti allows 60 calls a minute)");
});

test("today: only times still ahead; a customer's own time zone reads the days in it", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=2027-03-25`, { token });
  assert.equal(r.json.slots[0].local_time, "11:30", "11:00 local is now");
  const ny = await t.bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=2027-03-29&timezone=America/New_York`, { token });
  assert.equal(ny.json.timezone, "America/New_York");
  assert.deepEqual([ny.json.slots[0].date, ny.json.slots[0].local_time, ny.json.slots[0].start], ["2027-03-29", "03:00", "2027-03-29T07:00:00Z"]);
});

test("with a therapist: the booking request names them, the slots are theirs", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=2027-03-29&staff=${ANNA}`, { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.slots[0].staff_ids, [ANNA]);
  assert.deepEqual(t.zen.calls.find((c) => c.method === "POST" && c.path === "/v1/bookings")!.body.guests[0].items[0].therapist, { id: ANNA, gender: "3" });
});

test("what cannot be asked: an unknown service, one not booked online, another length, a therapist not online", async () => {
  const t = instance();
  const token = await t.connect();
  const ask = (q: string) => t.bizplug.call("GET", `/v1/availability?${q}`, { token });
  assert.equal((await ask("service=00000000-0000-0000-0000-000000000000&from=2027-03-29")).status, 404);
  assert.equal((await ask(`service=${LASER}&from=2027-03-29`)).status, 400);
  assert.equal((await ask(`service=${FACIAL}&from=2027-03-29&duration=90`)).status, 400);
  assert.equal((await ask(`service=${FACIAL}&from=2027-03-29&staff=${NOT_ONLINE}`)).status, 400);
  assert.equal((await ask(`service=${FACIAL}&from=2027-03-29&to=2027-04-12`)).status, 400, "15 days");
});

test("Zenoti's rate limit is a 503 with a time to wait", async () => {
  const t = instance();
  const token = await t.connect();
  t.zen.fail(429, (c) => c.path === "/v1/bookings");
  const r = await t.bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=2027-03-29`, { token });
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
});

test("a booking request Zenoti refuses (an organization that needs the guest first) is a 503, and a quote that cannot be read is unknown", async () => {
  const t = instance();
  const token = await t.connect();
  t.zen.fail(400, (c) => c.method === "POST" && c.path === "/v1/bookings", 3);
  const r = await t.bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=2027-03-29`, { token });
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
  const q = await t.bizplug.call("POST", "/v1/quote", { token, body: { service: FACIAL, start: "2027-03-30T07:00:00Z" } });
  assert.equal(q.json.state, "unknown");
});
