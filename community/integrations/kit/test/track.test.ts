/** track/1 (DRAFT) in the kit: what BizPlug asks, the lookup limits, the routes around a small adapter, and the contract's files. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AdapterError, createCaller, createKit, createTrackApp, json, loadKitConfig, lookupLimits, MemoryKv, NOT_FOUND, placeOnce, readDirectoryQuery, readLookup, readTrackRequest, requestKey, sameText } from "../src/index.ts";
import { bizplugKey, clock, env } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const dir = (q: string) => readDirectoryQuery(new URL(`https://adapter.example/v1/directory?${q}`));

test("directory query: free text, a category id, a page from 1 to 50", () => {
  assert.deepEqual(dir(""), { q: "", page: 1 });
  assert.deepEqual(dir("q=%3Cb%3Eweb%3C%2Fb%3E%20%20design&category=it-services&page=3"), { q: "web design", category: "it-services", page: 3 });
  assert.equal(dir(`q=${"x".repeat(300)}`).q.length, 100);
  for (const [q, part] of [["page=0", "page"], ["page=51", "page"], ["page=2.5", "page"], ["category=a%20b", "category"]]) assert.throws(() => dir(q), says(part), q);
});

test("lookup: a reference and at least one verifier the adapter checks", () => {
  assert.deepEqual(readLookup({ reference: " M-2041 ", verifier: { email: " a@b.example " } }), { reference: "M-2041", verifier: { email: "a@b.example" } });
  assert.deepEqual(readLookup({ reference: "4417", verifier: { postal_code: "28202", email: "" } }, ["postal_code"]), { reference: "4417", verifier: { postal_code: "28202" } });
  const cases: [Record<string, unknown>, string][] = [
    [{ reference: "", verifier: { email: "a@b.example" } }, "reference"],
    [{ reference: "a;drop", verifier: { email: "a@b.example" } }, "reference"],
    [{ reference: "x".repeat(65), verifier: { email: "a@b.example" } }, "reference"],
    [{ reference: "1001" }, "verifier is required"],
    [{ reference: "1001", verifier: { email: "nope" } }, "verifier.email"],
    [{ reference: "1001", verifier: { pin: "1234" } }, "not a verifier"],
    [{ reference: "1001", verifier: { last_name: "Doe" } }, "verifier must give email"],
  ];
  for (const [body, part] of cases) assert.throws(() => readLookup(body, ["email"]), says(part), JSON.stringify(body));
});

test("a request: BizPlug's id, host_confirms, a kind, a topic, a message, the person", () => {
  const ok = { request_id: "bpreq_0001abcd", method: "host_confirms", kind: "maintenance_request", topic: " Leaking sink ", message: "Kitchen sink\r\n\r\n\r\n\r\nleaks <i>a lot</i>.", customer: { name: "Ana", email: "ana@example.com" }, reference: "UNIT-4B" };
  assert.deepEqual(readTrackRequest(ok, ["maintenance_request"]), { request_id: "bpreq_0001abcd", method: "host_confirms", kind: "maintenance_request", topic: "Leaking sink", message: "Kitchen sink\n\nleaks a lot .", customer: { name: "Ana", email: "ana@example.com" }, reference: "UNIT-4B" });
  const cases: [Record<string, unknown>, string][] = [
    [{ request_id: "short" }, "request_id"],
    [{ method: "instant" }, "host_confirms"],
    [{ kind: "other" }, "kind must be one of"],
    [{ topic: "" }, "topic"],
    [{ message: "   " }, "message"],
    [{ level: "a b" }, "level"],
    [{ reference: "a;b" }, "reference"],
    [{ customer: { name: "Ana" } }, "customer.email"],
  ];
  for (const [over, part] of cases) assert.throws(() => readTrackRequest({ ...ok, ...over }, ["maintenance_request"]), says(part), JSON.stringify(over));
  assert.equal(readTrackRequest({ ...ok, message: "y".repeat(5000) }).message.length, 2000);
});

test("requestKey and sameText: one name per connection and request id; texts compared alike", () => {
  assert.equal(requestKey({ id: "c1" }, "bpreq_1"), requestKey({ id: "c1" }, "bpreq_1"));
  assert.notEqual(requestKey({ id: "c1" }, "bpreq_1"), requestKey({ id: "c2" }, "bpreq_1"));
  assert.match(requestKey({ id: "c1" }, "bpreq_1"), /^[A-Za-z0-9_-]{22}$/);
  assert.ok(sameText(" Ops@Acme.example", "ops@acme.example "));
  assert.ok(!sameText("ops@acme.example", "ops@acme.exampl"));
  assert.ok(!sameText("", ""), "nothing on either side is never a match");
  assert.ok(!sameText(undefined, "x"));
});

test("lookup limits: five tries per reference whatever the answer, shared by every instance; about 120 per connection", async () => {
  const time = clock();
  const store = new MemoryKv(time.now);
  const one = lookupLimits(store, time.now);
  const two = lookupLimits(store, time.now);
  const conn = { id: "c1" };
  const tries = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? one : two).allow(conn, "M-1")));
  assert.equal(tries.filter(Boolean).length, 5);
  assert.equal(await one.allow(conn, "m-1"), false, "a reference's case does not make another");
  assert.equal(await one.allow(conn, "M-2"), true);
  assert.equal(await one.allow({ id: "c2" }, "M-1"), true, "per connection");
  time.advance(15 * 60_000 + 1);
  assert.equal(await one.allow(conn, "M-1"), true);
  const small = lookupLimits(new MemoryKv(time.now), time.now, { perConnection: 3 });
  assert.deepEqual([await small.allow(conn, "a"), await small.allow(conn, "b"), await small.allow(conn, "c"), await small.allow(conn, "d")], [true, true, true, false]);
});

test("track/1 routes: every call signed, reads included; absent directory and withdraw; one request id, one request", async () => {
  const time = clock();
  const cfg = loadKitConfig(env({ REQUIRE_SIGNED_READS: "off" }), { id: "records-test", tokenPrefix: "rct" });
  const kit = createKit<{ org: string }>(cfg, { store: new MemoryKv(time.now), now: time.now });
  let made = 0;
  const handle = createTrackApp(kit, {
    connect: async () => json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), org: "o" }), label: "Org" }),
    status: async () => json(200, { ok: true, label: "Org", billing: { state: "free" } }),
    organization: async () => json(200, { name: "Org", levels: [], request_kinds: [{ id: "enquiry", label: "Enquiry", needs_level: false }], lookup: { reference_label: "Case", verifiers: ["email"] }, directory: false, events: false }),
    lookup: async (_c, body) => {
      const l = readLookup(body, ["email"]);
      return json(200, l.reference === "C-1" && sameText(l.verifier.email, "a@b.example") ? { found: true, kind: "case", reference: "C-1", state: "open" } : NOT_FOUND);
    },
    submit: async (conn, body) => {
      const r = readTrackRequest(body, ["enquiry"]);
      const answer = await placeOnce(kit.store, { key: requestKey(conn, r.request_id), method: "host_confirms", expired: false, work: async () => ({ state: "received", id: kit.refs.mint(conn, "req", [++made]) }) });
      return json(200, { ...answer, kind: r.kind });
    },
    requestState: async (conn, id) => (kit.refs.open(conn, "req", id) ? json(200, { id, state: "received" }) : json(404, { error: { code: "not_found", message: "No such request." } })),
  });
  const b = createCaller({ baseUrl: "https://adapter.example", listing: cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle, now: time.now });
  const token = (await b.call("POST", "/v1/connect", { body: { fields: {} } })).json.connection_token;
  assert.equal((await b.call("GET", "/v1/organization", { token })).status, 200);
  assert.equal((await b.call("GET", "/v1/organization", { token, signature: false })).status, 401, "signed reads off, track/1 still signs");
  assert.equal((await b.call("GET", "/v1/directory", { token })).status, 404);
  assert.equal((await b.call("GET", "/v1/events", { token })).status, 404);
  assert.equal((await b.call("GET", "/v1/menu", { token })).json.error.message, "Not a track/1 call.");
  assert.equal((await b.call("POST", "/v1/lookup", { token, body: { reference: "C-1", verifier: { email: "A@B.example" } } })).json.state, "open");
  assert.deepEqual((await b.call("POST", "/v1/lookup", { token, body: { reference: "C-2", verifier: { email: "a@b.example" } } })).json, NOT_FOUND);
  const body = { request_id: "bpreq_0001abcd", method: "host_confirms", kind: "enquiry", topic: "Hello", message: "A question.", customer: { name: "Ana", email: "ana@example.com" } };
  const first = await b.call("POST", "/v1/request", { token, body });
  const again = await b.call("POST", "/v1/request", { token, body });
  assert.equal(first.json.id, again.json.id);
  assert.equal(made, 1);
  assert.equal((await b.call("GET", `/v1/request/${first.json.id}`, { token })).json.state, "received");
  const w = await b.call("DELETE", `/v1/request/${first.json.id}`, { token });
  assert.equal(w.status, 409, "an adapter without withdraw says so");
});

test("track-1: a DRAFT OpenAPI file whose every reference resolves and whose paths are the kit's routes, named on its page", () => {
  const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");
  const routes = ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/organization", "/v1/directory", "/v1/events", "/v1/lookup", "/v1/request", "/v1/request/{id}"];
  const spec = JSON.parse(read("track-1.openapi.json"));
  assert.equal(spec.openapi, "3.1.0");
  assert.match(spec.info.title, /\(DRAFT\)$/);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...routes].sort());
  for (const r of new Set(JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [])) {
    const [, , kind, key] = JSON.parse(r).split("/");
    assert.ok(spec.components[kind]?.[key], `${r} resolves`);
  }
  const page = read("track-1.md");
  assert.match(page, /DRAFT/);
  for (const route of routes) assert.ok(page.includes(route), `track-1.md names ${route}`);
});
