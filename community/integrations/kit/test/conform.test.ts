/**
 * conform (conform/): the OpenAPI schema validator, and the conformance run itself in this process against the kit's
 * example adapter (stay/1) and a small table/1 adapter written here, as they are and broken on purpose: a required
 * field dropped, an offer signed with another key, a second id for a repeated write, reads that need no signature.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { conform, type ConformOptions, type Report } from "../conform/conform.ts";
import { Run } from "../conform/context.ts";
import { loadOpenApi, validate, type Doc } from "../conform/schema.ts";
import { harbourAdapter } from "../example/adapter.ts";
import { AdapterError, contractOffers, createKit, createTableApp, json, loadKitConfig, MemoryKv, placeOnce, readAvailability, readCustomer, readTableRequest, signJws, type Handler } from "../src/index.ts";
import { BASE, bizplugKey, clock, env, strangerKey } from "./helpers.ts";

// ---------------------------------------------------------------------------------------------------------------
// The schema validator

const DOC: Doc = {
  components: {
    schemas: {
      Money: { type: "object", required: ["amount", "currency"], properties: { amount: { type: "integer", minimum: 0 }, currency: { type: "string", pattern: "^[A-Z]{3}$" } } },
      Base: { type: "object", required: ["id"], properties: { id: { type: "string", maxLength: 5 } } },
    },
  },
};
const v = (schema: Record<string, unknown>, value: unknown) => validate(DOC, schema, value);

test("schema: $ref, required, type and the JSON path of each mismatch", () => {
  assert.deepEqual(v({ $ref: "#/components/schemas/Money" }, { amount: 100, currency: "EUR" }), { fails: [], warns: [] });
  const r = v({ type: "object", properties: { lines: { type: "array", items: { $ref: "#/components/schemas/Money" } } } }, { lines: [{ amount: 1, currency: "EUR" }, { amount: -1, currency: "eur" }, { currency: "EUR" }] });
  assert.deepEqual(r.fails, ["$.lines[1].amount is -1, at least 0", '$.lines[1].currency "eur" does not match ^[A-Z]{3}$', "$.lines[2].amount is missing (required)"]);
  assert.deepEqual(v({ type: "integer" }, 1.5).fails, ["$ is number 1.5, must be integer"]);
  assert.deepEqual(v({ type: ["integer", "null"] }, null).fails, []);
  assert.deepEqual(v({ type: "string", nullable: true }, null).fails, [], "OpenAPI 3.0 nullable");
  assert.deepEqual(v({ type: "object", properties: { "a-b": { type: "string" } } }, { "a-b": 1 }).fails, ['$["a-b"] is integer 1, must be string']);
});

test("schema: an unknown property warns, unless additionalProperties is false", () => {
  assert.deepEqual(v({ type: "object", properties: { a: { type: "string" } } }, { a: "x", b: 1 }), { fails: [], warns: ["$.b is not in the contract"] });
  assert.deepEqual(v({ type: "object", properties: { a: { type: "string" } }, additionalProperties: false }, { a: "x", b: 1 }).fails, ["$.b is not allowed (the schema lists every property)"]);
  assert.deepEqual(v({ type: "object", additionalProperties: { type: "number" } }, { x: 1, y: "2" }).fails, ['$.y is string "2", must be number']);
  // allOf: what one part declares is not an extra for another.
  const all = { allOf: [{ $ref: "#/components/schemas/Base" }, { type: "object", properties: { note: { type: "string" } }, additionalProperties: false }] };
  assert.deepEqual(v(all, { id: "a", note: "n" }), { fails: [], warns: [] });
  assert.deepEqual(v(all, { id: "toolong", note: "n", x: 1 }).fails, ["$.id is 7 characters, at most 5", "$.x is not allowed (the schema lists every property)"]);
});

test("schema: enum, const, oneOf, anyOf, lengths, items, formats", () => {
  assert.deepEqual(v({ enum: ["a", "b"] }, "c").fails, ['$ is "c", must be one of "a", "b"']);
  assert.deepEqual(v({ const: true }, false).fails, ["$ is false, must be true"]);
  const price = { oneOf: [{ type: "null" }, { $ref: "#/components/schemas/Money" }] };
  assert.deepEqual(v(price, null).fails, []);
  assert.deepEqual(v(price, { amount: 5, currency: "EUR" }).fails, []);
  assert.match(v(price, { amount: 5 }).fails[0], /^\$ matches none of the 2 shapes it may have \(oneOf\); closest: .*currency is missing/);
  assert.deepEqual(v({ anyOf: [{ const: "asap" }, { type: "string", format: "date-time" }] }, "2027-03-01T10:00:00Z").fails, []);
  assert.deepEqual(v({ type: "array", minItems: 1, maxItems: 2, uniqueItems: true }, [1, 1, 2]).fails, ["$ has 3 items, at most 2", "$ repeats an item"]);
  assert.deepEqual(v({ type: "string", minLength: 2, maxLength: 3 }, "a").fails, ["$ is shorter than 2 characters"]);
  assert.deepEqual(v({ type: "string", format: "date" }, "2027-02-30").fails, ['$ "2027-02-30" is not a date (YYYY-MM-DD)']);
  assert.deepEqual(v({ type: "string", format: "date-time" }, "2027-03-01 10:00").fails, ['$ "2027-03-01 10:00" is not a date-time (RFC 3339)']);
  assert.deepEqual(v({ type: "string", format: "uri" }, "https://a.example/x").fails, []);
  assert.deepEqual(v({ type: "object", minProperties: 1 }, {}).fails, ["$ has 0 properties, at least 1"]);
});

test("schema: every contract's OpenAPI file loads and its references resolve as conform reads them", () => {
  for (const c of ["stay/1", "order/1", "table/1", "appt/1", "quote/1", "activity/1", "rental/1", "track/1"]) {
    const doc = loadOpenApi(c);
    for (const name of Object.keys((doc.components as { schemas: object }).schemas)) validate(doc, { $ref: `#/components/schemas/${name}` }, {});
  }
  // order/1 0.2.0-draft: the retail fields are accepted.
  const order = loadOpenApi("order/1");
  const item = { id: "8001", name: "Linen blazer", price: 12900, available: true, variant_required: true, sku: "LB", stock: 3, variants: [{ id: "44001", name: "Black / M", price: 12900, available: true, stock: 3, sku: "LB-BLK-M", image_url: "https://shop.example/b.jpg", attributes: [{ name: "Colour", value: "Black" }] }] };
  assert.deepEqual(validate(order, { $ref: "#/components/schemas/MenuItem" }, item), { fails: [], warns: [] });
  const quote = { state: "unavailable", problems: [{ line: 0, item: "8001", reason: "variant_required" }, { line: 1, item: "8002", reason: "insufficient_stock", stock: 2 }] };
  assert.deepEqual(validate(order, { $ref: "#/components/schemas/QuoteAnswer" }, quote), { fails: [], warns: [] });
});

// ---------------------------------------------------------------------------------------------------------------
// The run, in this process

/** A handler that changes some answers on their way out. */
const wrap = (handle: Handler, change: (req: Request, res: Response, body: string) => Promise<Response | null>): Handler => async (req) => {
  const copy = req.clone();
  const res = await handle(req);
  return (await change(copy, res.clone(), await copy.text().catch(() => ""))) ?? res;
};
const pathOf = (req: Request) => new URL(req.url).pathname;
const level = (r: Report, name: string | RegExp) => r.checks.find((c) => (typeof name === "string" ? c.name === name : name.test(c.name)));
const failed = (r: Report) => r.checks.filter((c) => c.level === "fail").map((c) => `${c.name}: ${c.detail}`);

/** The kit's example adapter (stay/1), as one deployment trusting the tests' BizPlug key. */
function example(change?: (req: Request, res: Response, body: string) => Promise<Response | null>) {
  const time = clock();
  const made = harbourAdapter().create(env(), { store: new MemoryKv(time.now), now: time.now });
  const handle = change ? wrap(made.handle, change) : made.handle;
  const options: ConformOptions = { baseUrl: BASE, contract: "stay/1", handle, key: bizplugKey, kid: "bizplug-test", fields: { key: "demo-key" }, write: true, now: time.now };
  return { options, time };
}

test("conform: the kit's example adapter passes every check, writes included", async () => {
  const { options } = example();
  const r = await conform(options);
  assert.deepEqual(failed(r), []);
  assert.equal(r.ok, true);
  assert.equal(r.listing, "harbour-example");
  for (const name of [
    "GET /.well-known/jwks.json",
    "POST /v1/connect without BizPlug's signature is refused",
    "POST /v1/connect",
    "POST /v1/book without BizPlug's signature is refused",
    "the same signature twice is refused (401) (should)",
    "a wrong token answers 401 unauthorized",
    "GET /v1/status",
    "GET /v1/units",
    "GET /v1/calendar refuses 63 days (400)",
    "offer signature (EdDSA, Ed25519)",
    "signed payload equals the offer",
    "offer: identity, lifetime and request",
    "a tampered offer (payload changed, signature kept) is refused",
    "POST /v1/book (bizplug_checkout)",
    "the same /v1/book again answers the same booking (one offer, one booking)",
    "DELETE /v1/book/{id} cancels",
    "an unknown booking id answers 404 not_found",
    "DELETE /v1/connect",
    "the token is refused after DELETE /v1/connect (401)",
  ])
    assert.equal(level(r, name)?.level, "pass", name);
  assert.equal(level(r, /^GET \/v1\/calendar \(/)?.level, "pass");
  // Off the network: no localhost, so canonical_domain is the deployed host and nothing warns about it.
  assert.equal(level(r, "offer: identity, lifetime and request")?.detail?.includes("this machine"), false);
});

test("conform: without --write nothing is booked and the token is kept", async () => {
  const { options } = example();
  const r = await conform({ ...options, write: false });
  assert.equal(r.ok, true);
  assert.equal(level(r, "POST /v1/book")?.level, "skip");
  assert.equal(level(r, "DELETE /v1/connect")?.level, "skip");
});

test("conform: an answer without a required field fails, with its JSON path", async () => {
  const { options } = example(async (req, res) => {
    if (pathOf(req) !== "/v1/units") return null;
    const j = await res.json();
    for (const u of j.units) delete u.max_guests;
    return json(200, j);
  });
  const r = await conform(options);
  assert.equal(r.ok, false);
  assert.equal(level(r, "GET /v1/units")?.level, "fail");
  assert.match(level(r, "GET /v1/units")!.detail!, /\$\.units\[0\]\.max_guests is missing \(required\)/);
});

test("conform: an offer signed with another key fails the signature check", async () => {
  const { options } = example(async (req, res) => {
    if (pathOf(req) !== "/v1/quote" || res.status !== 200) return null;
    const j = await res.json();
    const kid = JSON.parse(Buffer.from(j.offer.signature.jws.split(".")[0], "base64url").toString()).kid;
    j.offer.signature.jws = signJws(j.offer.offer, strangerKey, kid);
    return json(200, j);
  });
  const r = await conform(options);
  assert.equal(level(r, "offer signature (EdDSA, Ed25519)")?.level, "fail");
  assert.match(level(r, "offer signature (EdDSA, Ed25519)")!.detail!, /does not verify/);
});

test("conform: a signed payload that differs from the offer, and an offer for another node, fail", async () => {
  const { options } = example(async (req, res) => {
    if (pathOf(req) !== "/v1/quote" || res.status !== 200) return null;
    const j = await res.json();
    j.offer.offer.node_id = "someone-else";
    return json(200, j);
  });
  const r = await conform(options);
  assert.equal(level(r, "signed payload equals the offer")?.level, "fail");
  assert.match(level(r, "offer: identity, lifetime and request")!.detail!, /node_id is "someone-else", must be the listing id harbour-example/);
});

test("conform: an adapter that does not check the signature on a write, or answers a wrong token, fails", async () => {
  const { options } = example(async (req, res, body) => {
    if (req.method === "POST" && pathOf(req) === "/v1/book" && !req.headers.get("bizplug-signature")) return json(400, { error: { code: "invalid_request", message: `read the body first: ${body.length}` } });
    if (pathOf(req) === "/v1/status" && res.status === 401 && !/signature/.test(await res.clone().text())) return json(200, { ok: true, label: "anyone", billing: { state: "free" } });
    return null;
  });
  const r = await conform({ ...options, write: false });
  assert.equal(level(r, "POST /v1/book without BizPlug's signature is refused")?.level, "warn", "a 400 is not a 401");
  assert.equal(level(r, "a wrong token answers 401 unauthorized")?.level, "fail");
});

test("conform: a repeated stay/1 booking answering another id is reported (stay/1 §7.1: should)", async () => {
  let books = 0;
  const { options } = example(async (req, res) => {
    if (req.method !== "POST" || pathOf(req) !== "/v1/book" || res.status !== 200 || ++books < 2) return null;
    const j = await res.json();
    return json(200, { ...j, id: `${j.id}x` });
  });
  const r = await conform(options);
  const c = level(r, /^the same \/v1\/book again/);
  assert.equal(c?.level, "warn");
  assert.match(c!.detail!, /another id/);
});

test("conform: no key means BizPlug-Signature: test, and an adapter not in test mode refuses it", async () => {
  const { options } = example();
  const r = await conform({ ...options, key: undefined });
  assert.equal(r.ok, false);
  assert.match(r.signing, /test/);
  assert.match(level(r, "a connection to go on with")!.detail!, /signature was refused/);
});

test("conform: the tampered offer helper changes the payload and keeps the signature", () => {
  const jws = signJws({ price: { total: 100 } }, bizplugKey, "k");
  const t = Run.tamper(jws);
  assert.equal(t.split(".")[0], jws.split(".")[0]);
  assert.equal(t.split(".")[2], jws.split(".")[2]);
  assert.equal(JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).price.total, 200);
});

// A table/1 adapter written here: a draft contract, whose rules are musts where stay/1's are shoulds.
function trattoria(o: { secondId?: boolean; openReads?: boolean } = {}) {
  const time = clock();
  const cfg = loadKitConfig(env(o.openReads ? { REQUIRE_SIGNED_READS: "off" } : {}), { id: "trattoria-test", tokenPrefix: "trt" });
  const kit = createKit<{ shop: string }>(cfg, { store: new MemoryKv(time.now), now: time.now });
  const offers = contractOffers(kit, "table_offer");
  const states = new Map<string, string>();
  let made = 0;
  let repeats = 0;
  const handle = createTableApp(kit, {
    connect: async () => json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), shop: "t" }), label: "Trattoria" }),
    status: async () => json(200, { ok: true, label: "Trattoria", billing: { state: "free" } }),
    location: async () => json(200, { id: "t", name: "Trattoria", currency: "EUR", timezone: "Europe/Rome", fulfilment: ["pickup"], methods: ["host_confirms"] }),
    availability: async (_conn, url) => {
      const { date, party } = readAvailability(url, time.now());
      return json(200, { date, party, timezone: "Europe/Rome", slots: [{ slot: `${date}T18:30:00Z`, local_time: "19:30", available: true, methods: ["host_confirms"] }] });
    },
    quote: async (conn, body) => {
      const request = readTableRequest(body, time.now());
      return json(200, { state: "available", offer: offers.sign({ ...offers.draft(conn, request), availability: { available: true }, reservation: { local_time: "19:30", timezone: "Europe/Rome", duration_minutes: 90, methods: ["host_confirms"] } }) });
    },
    reserve: async (conn, body) => {
      const { offer, key } = offers.read(conn, body.offer);
      if (!offers.same(offer, readTableRequest(body, time.now()))) throw new AdapterError("invalid_request", "Not the slot offered.");
      readCustomer(body);
      const a = await placeOnce(kit.store, { key, method: "host_confirms", expired: offers.expired(offer), work: async () => ({ state: "requested", id: `r${++made}` }) });
      states.set(String(a.id), "requested");
      return json(200, o.secondId && ++repeats > 1 ? { ...a, id: `${a.id}-again` } : a);
    },
    reservationState: async (_conn, id) => (states.has(id) ? json(200, { id, state: states.get(id) }) : Promise.reject(new AdapterError("not_found", "No such reservation."))),
    cancel: async (_conn, id) => {
      if (!states.has(id)) throw new AdapterError("not_found", "No such reservation.");
      states.set(id, "cancelled");
      return json(200, { state: "cancelled" });
    },
  });
  return { baseUrl: BASE, contract: "table/1" as const, handle, key: bizplugKey, kid: "bizplug-test", fields: {}, write: true, now: time.now };
}

test("conform: a table/1 adapter built on the kit passes", async () => {
  const r = await conform(trattoria());
  assert.deepEqual(failed(r), []);
  assert.equal(level(r, "POST /v1/reservation (host_confirms)")?.level, "pass");
  assert.equal(level(r, "the same signature twice is refused (401)")?.level, "pass");
});

test("conform: table/1, a second id for the same offer fails (one offer makes at most one reservation)", async () => {
  const r = await conform(trattoria({ secondId: true }));
  const c = level(r, /^the same \/v1\/reservation again/);
  assert.equal(c?.level, "fail");
  assert.match(c!.detail!, /another id/);
});

test("conform: table/1, read calls answered without BizPlug's signature fail (the drafts require it on every call)", async () => {
  const r = await conform(trattoria({ openReads: true }));
  assert.equal(level(r, "GET /v1/status without BizPlug's signature is refused")?.level, "fail");
  assert.equal(level(r, "POST /v1/reservation without BizPlug's signature is refused")?.level, "pass", "writes are signed whatever REQUIRE_SIGNED_READS says");
});

test("conform: the wrong contract named is said at once", async () => {
  const r = await conform({ ...trattoria(), contract: "order/1", write: false });
  assert.equal(level(r, "the contract the adapter serves")?.level, "fail");
});
