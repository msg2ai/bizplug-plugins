/** appt/1 (DRAFT) in the kit: what BizPlug asks, local times across clock changes, signed slot offers, and the routes around a small adapter written here. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, APPT_METHODS, contractOffers, createApptApp, createCaller, createKit, json, loadKitConfig, localDay, localParts, MemoryKv, placeOnce, rangeDays, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, unknownAppointment, zonedToUtc } from "../src/index.ts";
import { bizplugKey, clock, env, NOW } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const ask = (q: string) => readApptAvailability(new URL(`https://adapter.example/v1/availability?${q}`), NOW);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

test("availability: one service, 1 to 14 days, not passed, at most 180 days ahead; staff, duration and a time zone when given", () => {
  assert.deepEqual(ask("service=1201&from=2027-03-05"), { service: "1201", from: "2027-03-05", to: "2027-03-05" });
  assert.deepEqual(ask("service=1201&from=2027-03-05&to=2027-03-18&staff=7&duration=60&timezone=America/New_York"), { service: "1201", from: "2027-03-05", to: "2027-03-18", staff: "7", duration: 60, timezone: "America/New_York" });
  assert.equal(ask("service=1201&from=2027-02-28").from, "2027-02-28", "yesterday may be today where the business is");
  for (const [q, part] of [
    ["from=2027-03-05", "service must be"],
    ["service=a b&from=2027-03-05", "service must be"],
    ["service=1201", "from must be"],
    ["service=1201&from=2027-02-30", "from must be"],
    ["service=1201&from=2027-02-27", "has passed"],
    ["service=1201&from=2027-03-05&to=2027-03-04", "before from"],
    ["service=1201&from=2027-03-05&to=2027-03-19", "14 days"],
    ["service=1201&from=2027-08-29", "180 days"],
    ["service=1201&from=2027-03-05&duration=4", "duration"],
    ["service=1201&from=2027-03-05&duration=30.5", "duration"],
    ["service=1201&from=2027-03-05&timezone=Mars/Olympus", "timezone"],
  ])
    assert.throws(() => ask(q), says(part), q);
  assert.deepEqual(rangeDays({ from: "2027-02-27", to: "2027-03-02" }), ["2027-02-27", "2027-02-28", "2027-03-01", "2027-03-02"]);
});

test("a request: a service, one UTC start without milliseconds, staff and duration when given", () => {
  assert.deepEqual(readApptRequest({ service: "1201", start: "2027-03-05T08:30:00.000Z" }, NOW), { service: "1201", start: "2027-03-05T08:30:00Z" });
  assert.deepEqual(readApptRequest({ service: "1201", start: "2027-03-05T08:30:00Z", staff: "7", duration: 60 }, NOW), { service: "1201", start: "2027-03-05T08:30:00Z", staff: "7", duration: 60 });
  for (const [body, part] of [
    [{ start: "2027-03-05T08:30:00Z" }, "service"],
    [{ service: "1201", start: "2027-03-05 08:30" }, "start must be"],
    [{ service: "1201", start: "2027-03-05T09:30:00+01:00" }, "start must be"],
    [{ service: "1201", start: "2027-03-01T11:00:00Z" }, "has passed"],
    [{ service: "1201", start: "2027-09-30T08:00:00Z" }, "180 days"],
    [{ service: "1201", start: "2027-03-05T08:30:00Z", staff: "" , duration: 721 }, "duration"],
  ] as const)
    assert.throws(() => readApptRequest(body as Record<string, unknown>, NOW), says(part), JSON.stringify(body));
});

test("a customer: name and email, the phone when required, their own time zone and language when given; a method the offer allows", () => {
  assert.deepEqual(readApptCustomer({ customer: { name: " Ana  Silva ", email: "ana@example.com", timezone: "Europe/Lisbon", language: "pt-BR" } }), { name: "Ana Silva", email: "ana@example.com", timezone: "Europe/Lisbon", language: "pt-BR" });
  assert.throws(() => readApptCustomer({ customer: { name: "Ana", email: "ana@example.com", timezone: "Lisbon" } }), says("timezone"));
  assert.throws(() => readApptCustomer({ customer: { name: "Ana", email: "ana@example.com", language: "Portuguese" } }), says("language"));
  assert.throws(() => readApptCustomer({ customer: { name: "Ana", email: "ana@example.com" } }, { phoneRequired: true }), says("phone"));
  assert.equal(readApptMethod({ method: "host_confirms" }, ["host_confirms"]), "host_confirms");
  assert.throws(() => readApptMethod({ method: "instant" }, ["host_confirms"]), says("allows host_confirms"));
  assert.throws(() => readApptMethod({ method: "bizplug_checkout" }, ["host_confirms"]), says("method must be"));
  assert.deepEqual([...APPT_METHODS], ["instant", "host_confirms", "partner_link"]);
});

test("local times: a day is 23 or 25 hours on the nights clocks change; a time in the gap is the hour after; the repeated hour is its first", () => {
  const z = "Europe/Brussels";
  assert.equal(iso(zonedToUtc("2027-03-27", 9 * 60, z)), "2027-03-27T08:00:00Z", "winter time, UTC+1");
  assert.equal(iso(zonedToUtc("2027-03-29", 9 * 60, z)), "2027-03-29T07:00:00Z", "summer time, UTC+2");
  assert.equal(iso(zonedToUtc("2027-03-28", 2 * 60 + 30, z)), "2027-03-28T01:30:00Z", "02:30 does not exist: 03:30 summer time");
  const spring = localDay("2027-03-28", z);
  assert.deepEqual([iso(spring.start), iso(spring.end), (spring.end - spring.start) / 3_600_000], ["2027-03-27T23:00:00Z", "2027-03-28T22:00:00Z", 23]);
  const autumn = localDay("2027-10-31", z);
  assert.equal((autumn.end - autumn.start) / 3_600_000, 25);
  assert.equal(iso(zonedToUtc("2027-10-31", 2 * 60 + 30, z)), "2027-10-31T00:30:00Z", "02:30 happens twice: the first, still summer time");
  assert.deepEqual(localParts(Date.parse("2027-03-14T07:00:00Z"), "America/New_York"), { date: "2027-03-14", minutes: 3 * 60, seconds: 0, day: "sun" }, "New York changed the same morning, at 2:00");
});

test("appt/1 routes: services, availability, a signed slot, one offer makes one appointment, signature on every call", async () => {
  const time = clock();
  const cfg = loadKitConfig(env(), { id: "clinic-test", tokenPrefix: "clt" });
  const kit = createKit<{ clinic: string }>(cfg, { store: new MemoryKv(time.now), now: time.now });
  const offers = contractOffers(kit, "appt_offer");
  let made = 0;
  const handle = createApptApp(kit, {
    connect: async () => json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), clinic: "c" }), label: "Clinic" }),
    status: async () => json(200, { ok: true, label: "Clinic", services: 1, billing: { state: "free" } }),
    location: async () => json(200, { id: "c", name: "Clinic", timezone: "Europe/Brussels", methods: ["instant"] }),
    services: async () => json(200, { services: [{ id: "1201", name: "Check-up", duration_minutes: 30, price: null, bookable_online: true, methods: ["instant"] }] }),
    availability: async (_conn, url) => {
      const a = readApptAvailability(url, time.now());
      return json(200, { ...a, timezone: "Europe/Brussels", duration_minutes: 30, slots: [{ start: `${a.from}T08:00:00Z`, end: `${a.from}T08:30:00Z`, date: a.from, local_time: "09:00", methods: ["instant"] }] });
    },
    quote: async (conn, body) => {
      const r = readApptRequest(body, time.now());
      return json(200, { state: "available", offer: offers.sign({ ...offers.draft(conn, r), availability: { available: true }, appointment: { service: { id: r.service, name: "Check-up" }, start: r.start }, price: null, booking: { methods: ["instant"] } }) });
    },
    book: async (conn, body) => {
      const { offer, key } = offers.read(conn, body.offer);
      if (!offers.same(offer, readApptRequest(body, time.now()))) throw new AdapterError("invalid_request", "Not the time offered.");
      const method = readApptMethod(body, (offer.booking as { methods: string[] }).methods);
      readApptCustomer(body);
      return json(200, await placeOnce(kit.store, { key, method, expired: offers.expired(offer), work: async () => ({ state: "confirmed", id: kit.refs.mint(conn, "appt", [String(++made)]) }) }));
    },
    appointmentState: async (conn, id) => {
      if (!kit.refs.open(conn, "appt", id)) throw unknownAppointment();
      return json(200, { id, state: "confirmed" });
    },
    cancel: async () => json(200, { state: "cancelled" }),
  });
  const bizplug = createCaller({ baseUrl: "https://adapter.example", listing: "clinic-test", key: bizplugKey, kid: "bizplug-test", handle, now: time.now });
  assert.equal((await bizplug.browse("/")).json.contract, "appt/1");
  const token = (await bizplug.call("POST", "/v1/connect", { body: { fields: {} } })).json.connection_token;
  assert.equal((await bizplug.call("GET", "/v1/services", { token, signature: false })).status, 401, "a token alone opens nothing");
  assert.equal((await bizplug.call("GET", "/v1/services", { token })).json.services[0].id, "1201");
  const avail = await bizplug.call("GET", "/v1/availability?service=1201&from=2027-03-05", { token });
  assert.equal(avail.json.slots[0].local_time, "09:00");
  const quote = await bizplug.call("POST", "/v1/quote", { token, body: { service: "1201", start: avail.json.slots[0].start } });
  assert.deepEqual([quote.json.offer.kind, quote.json.offer.offer.contract], ["signed_appt_offer", "appt/1"]);
  const body = { method: "instant", offer: quote.json.offer.signature.jws, service: "1201", start: "2027-03-05T08:00:00Z", customer: { name: "Ana", email: "ana@example.com" } };
  const first = await bizplug.call("POST", "/v1/appointment", { token, body });
  assert.equal(first.json.state, "confirmed");
  assert.deepEqual((await bizplug.call("POST", "/v1/appointment", { token, body })).json, first.json);
  assert.equal(made, 1, "one offer, one appointment");
  assert.equal((await bizplug.call("POST", "/v1/appointment", { token, body: { ...body, method: "host_confirms" } })).status, 400, "a method the offer does not allow");
  assert.equal((await bizplug.call("POST", "/v1/appointment", { token, body: { ...body, start: "2027-03-05T09:00:00Z" } })).status, 400, "another time than offered");
  assert.equal((await bizplug.call("POST", "/v1/appointment", { token, body, signature: false })).status, 401);
  assert.equal((await bizplug.call("GET", `/v1/appointment/${first.json.id}`, { token })).json.state, "confirmed");
  assert.equal((await bizplug.call("GET", "/v1/appointment/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", { token })).status, 404);
  assert.deepEqual((await bizplug.call("DELETE", `/v1/appointment/${first.json.id}`, { token })).json, { state: "cancelled" });
  assert.equal((await bizplug.call("GET", "/v1/staff", { token })).status, 404, "no staff call given: not an appt/1 call here");
  assert.equal((await bizplug.call("POST", `/v1/appointment/${first.json.id}/reschedule`, { token, body: {} })).status, 404, "no reschedule given");
});
