/** table/1 (DRAFT) in the kit: what BizPlug asks, signed slot offers, and the routes around a small adapter written here. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, contractOffers, createCaller, createKit, createTableApp, json, loadKitConfig, MemoryKv, placeOnce, readAvailability, readCustomer, readTableRequest, TABLE_METHODS } from "../src/index.ts";
import { bizplugKey, clock, env, NOW } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const ask = (q: string) => readAvailability(new URL(`https://adapter.example/v1/availability?${q}`), NOW);

test("availability: a real day, not passed, a party of 1 to 50", () => {
  assert.deepEqual(ask("date=2027-03-05&party=4"), { date: "2027-03-05", party: 4 });
  assert.equal(ask("date=2027-02-28&party=1").date, "2027-02-28", "yesterday may be today where the restaurant is");
  for (const [q, part] of [["date=2027-02-27&party=2", "has passed"], ["date=2027-02-30&party=2", "date must be"], ["party=2", "date must be"], ["date=2027-03-05", "party"], ["date=2027-03-05&party=0", "party"], ["date=2027-03-05&party=51", "party"], ["date=2027-03-05&party=2.5", "party"], ["date=2027-12-01&party=2", "120 days"]])
    assert.throws(() => ask(q), says(part), q);
});

test("a table request: one UTC time, a party, an area when chosen", () => {
  assert.deepEqual(readTableRequest({ slot: "2027-03-05T19:30:00.000Z", party: 4 }, NOW), { slot: "2027-03-05T19:30:00Z", party: 4 });
  assert.deepEqual(readTableRequest({ slot: "2027-03-05T19:30:00Z", party: 2, area: "terrace" }, NOW).area, "terrace");
  for (const [body, part] of [[{ slot: "2027-03-05 19:30", party: 2 }, "slot must be"], [{ slot: "2027-03-01T10:00:00Z", party: 2 }, "has passed"], [{ slot: "2027-03-05T19:30:00Z", party: 0 }, "party"], [{ slot: "2027-03-05T19:30:00Z", party: 2, area: "a b" }, "area"]] as const)
    assert.throws(() => readTableRequest(body as Record<string, unknown>, NOW), says(part), JSON.stringify(body));
});

test("table/1 routes: availability, a signed slot, one offer makes one reservation request", async () => {
  const time = clock();
  const cfg = loadKitConfig(env(), { id: "trattoria-test", tokenPrefix: "trt" });
  const kit = createKit<{ shop: string }>(cfg, { store: new MemoryKv(time.now), now: time.now });
  const offers = contractOffers(kit, "table_offer");
  let made = 0;
  const handle = createTableApp(kit, {
    connect: async () => json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), shop: "t" }), label: "Trattoria" }),
    status: async () => json(200, { ok: true, label: "Trattoria", billing: { state: "free" } }),
    location: async () => json(200, { id: "t", name: "Trattoria", timezone: "Europe/Rome" }),
    availability: async (_conn, url) => {
      const { date, party } = readAvailability(url, time.now());
      return json(200, { date, party, timezone: "Europe/Rome", slots: [{ slot: `${date}T18:30:00Z`, local_time: "19:30", available: true, methods: ["host_confirms"] }] });
    },
    quote: async (conn, body) => json(200, { state: "available", offer: offers.sign({ ...offers.draft(conn, readTableRequest(body, time.now())), availability: { available: true }, booking: { methods: ["host_confirms"] } }) }),
    reserve: async (conn, body) => {
      const { offer, key } = offers.read(conn, body.offer);
      if (!offers.same(offer, readTableRequest(body, time.now()))) throw new AdapterError("invalid_request", "Not the slot offered.");
      readCustomer(body);
      return json(200, await placeOnce(kit.store, { key, method: "host_confirms", expired: offers.expired(offer), work: async () => ({ state: "requested", id: kit.refs.mint(conn, "table", [String(++made)]) }) }));
    },
  });
  const bizplug = createCaller({ baseUrl: "https://adapter.example", listing: "trattoria-test", key: bizplugKey, kid: "bizplug-test", handle, now: time.now });
  assert.equal((await bizplug.browse("/")).json.contract, "table/1");
  const token = (await bizplug.call("POST", "/v1/connect", { body: { fields: {} } })).json.connection_token;
  assert.equal((await bizplug.call("GET", "/v1/availability?date=2027-03-05&party=4", { token, signature: false })).status, 401);
  const avail = await bizplug.call("GET", "/v1/availability?date=2027-03-05&party=4", { token });
  assert.equal(avail.json.slots[0].slot, "2027-03-05T18:30:00Z");
  const quote = await bizplug.call("POST", "/v1/quote", { token, body: { slot: avail.json.slots[0].slot, party: 4 } });
  assert.deepEqual([quote.json.offer.kind, quote.json.offer.offer.contract], ["signed_table_offer", "table/1"]);
  const body = { method: "host_confirms", offer: quote.json.offer.signature.jws, slot: "2027-03-05T18:30:00Z", party: 4, customer: { name: "Ana", email: "ana@example.com" } };
  const first = await bizplug.call("POST", "/v1/reservation", { token, body });
  assert.equal(first.json.state, "requested");
  assert.deepEqual((await bizplug.call("POST", "/v1/reservation", { token, body })).json, first.json);
  assert.equal(made, 1);
  assert.equal((await bizplug.call("POST", "/v1/reservation", { token, body: { ...body, party: 5 } })).status, 400, "another party than offered");
  assert.equal((await bizplug.call("POST", "/v1/reservation", { token, body, signature: false })).status, 401);
  assert.equal((await bizplug.call("GET", "/v1/reservation/abc", { token })).status, 404, "no state call given: not a table/1 call here");
  assert.deepEqual([...TABLE_METHODS], ["host_confirms", "instant"]);
});
