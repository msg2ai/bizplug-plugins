/**
 * quote/1 (DRAFT) in the kit: a job as the contract defines it, an estimate worked out from a catalog, signed quote
 * offers, one offer one request, the routes around a small adapter written here (a window cleaner with a fixed price
 * list), and the contract's own files.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  AdapterError,
  createCaller,
  createKit,
  createQuoteApp,
  estimateBody,
  inServiceArea,
  json,
  loadKitConfig,
  MemoryKv,
  needsVisitBody,
  payloadOf,
  placeOnce,
  priceEstimate,
  quoteOffers,
  readCustomer,
  readEstimate,
  readJobRequest,
  readQuoteMethod,
  unknownJob,
  type QuoteService,
} from "../src/index.ts";
import { bizplugKey, clock, env, NOW } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);

const CATALOG: QuoteService[] = [
  {
    id: "windows",
    name: "Window cleaning",
    price: { model: "per_unit", amount: 600, unit: "window", min_quantity: 5, max_quantity: 200 },
    add_ons: [{ id: "screens", name: "Screen washing", price: { model: "per_unit", amount: 200 } }, { id: "ladder", name: "Tall ladder", price: { model: "fixed", amount: 2500 } }],
    questions: [{ id: "storeys", label: "How many storeys?", type: "number", required: true }],
    taxable: true,
  },
  { id: "gutters", name: "Gutter cleaning", price: { model: "from", amount: 12900 } },
  { id: "deep", name: "Deep clean", price: { model: "fixed", amount: 25000 } },
  { id: "moss", name: "Roof moss removal", price: { model: "on_request", amount: null } },
  { id: "survey", name: "Facade survey", price: { model: "fixed", amount: 9000 }, visit_required: true },
  { id: "paused", name: "Pressure washing", price: { model: "fixed", amount: 9000 }, available: false },
];
const JOB = { items: [{ service: "windows", quantity: 18, add_ons: ["screens", "ladder"] }, { service: "gutters" }], answers: { storeys: 2 }, postal_code: " 787 04 ", country: "us", preferred_dates: ["2027-03-16", "2027-03-15"] };

test("a job: read as asked, add-ons and dates sorted, every field checked by name", () => {
  assert.deepEqual(readEstimate(JOB, NOW), {
    items: [{ service: "windows", quantity: 18, add_ons: ["ladder", "screens"] }, { service: "gutters", quantity: 1, add_ons: [] }],
    postal_code: "787 04",
    country: "US",
    preferred_dates: ["2027-03-15", "2027-03-16"],
    answers: { storeys: 2 },
  });
  assert.deepEqual(readEstimate({ items: [{ service: "deep" }] }, NOW), { items: [{ service: "deep", quantity: 1, add_ons: [] }] });
  const cases: [Record<string, unknown>, string][] = [
    [{ items: [] }, "items must be a list"],
    [{ items: Array.from({ length: 21 }, () => ({ service: "deep" })) }, "more than 20"],
    [{ items: [{ service: "a b" }] }, "items[0].service"],
    [{ items: [{ service: "deep", quantity: 0 }] }, "items[0].quantity"],
    [{ items: [{ service: "deep", quantity: 2.5 }] }, "items[0].quantity"],
    [{ items: [{ service: "deep", quantity: 100_001 }] }, "items[0].quantity"],
    [{ items: [{ service: "deep", add_ons: ["x", "x"] }] }, "twice"],
    [{ postal_code: "<script>" }, "postal_code"],
    [{ country: "USA" }, "country"],
    [{ preferred_dates: ["2027-03-15", "2027-03-16", "2027-03-17", "2027-03-18"] }, "at most 3"],
    [{ preferred_dates: ["15/03/2027"] }, "preferred_dates[0]"],
    [{ preferred_dates: ["2027-02-20"] }, "has passed"],
    [{ preferred_dates: ["2028-06-01"] }, "365 days"],
    [{ answers: { storeys: { nested: true } } }, "answers.storeys"],
    [{ answers: ["x"] }, "answers must be an object"],
  ];
  for (const [over, part] of cases) assert.throws(() => readEstimate({ ...JOB, ...over }, NOW), says(part), JSON.stringify(over).slice(0, 80));
});

test("a request's address, description and visit; the method", () => {
  const est = readEstimate(JOB, NOW);
  const r = readJobRequest({ address: { line1: "4 Elm St", city: "Austin", region: "TX", postal_code: "787 04" }, description: "Back windows <b>hard</b> to reach\n", book_visit: { start: "2027-03-15T15:00:00.000Z" } }, est, { requireAddress: true, visits: true, now: NOW });
  assert.deepEqual(r, { description: "Back windows hard to reach", address: { line1: "4 Elm St", city: "Austin", region: "TX", postal_code: "787 04", country: "US" }, bookVisit: { start: "2027-03-15T15:00:00Z" } });
  assert.throws(() => readJobRequest({}, est, { requireAddress: true }), says("address is required"));
  assert.throws(() => readJobRequest({ address: { line1: "4 Elm St", city: "Austin", postal_code: "10001" } }, est), says("not the one estimated"));
  assert.throws(() => readJobRequest({ book_visit: { start: "2027-03-15T15:00:00Z" } }, est), says("does not take visit requests"));
  assert.throws(() => readJobRequest({ book_visit: { start: "2027-02-01T15:00:00Z" } }, est, { visits: true, now: NOW }), says("has passed"));
  assert.equal(readJobRequest({ description: "x".repeat(3000) }, est).description.length, 2000);
  assert.equal(readQuoteMethod({ method: "host_confirms" }), "host_confirms");
  assert.throws(() => readQuoteMethod({ method: "bizplug_checkout" }), says("host_confirms"));
});

test("an estimate from a catalog: per unit, from, fixed, add-ons, exact to the cent", () => {
  const priced = priceEstimate(CATALOG, readEstimate(JOB, NOW));
  assert.equal(priced.state, "estimate");
  if (priced.state !== "estimate") return;
  // 18 windows at 6.00, screens 18 x 2.00, a ladder once 25.00; gutters from 129.00.
  assert.deepEqual(priced.lines.map((l) => [l.service, l.unit_price, l.add_ons.map((a) => a.price), l.total]), [["windows", 600, [2500, 3600], 16900], ["gutters", 12900, [], 12900]]);
  assert.deepEqual([priced.subtotal, priced.basis, priced.taxable], [29800, "from", true]);
  const fixed = priceEstimate(CATALOG, readEstimate({ items: [{ service: "deep", quantity: 2 }] }, NOW));
  assert.deepEqual(fixed.state === "estimate" && [fixed.subtotal, fixed.basis], [50000, "fixed"]);
});

test("needs a visit, or cannot be asked as it is, with every problem", () => {
  const visit = priceEstimate(CATALOG, readEstimate({ items: [{ service: "deep" }, { service: "moss" }] }, NOW));
  assert.deepEqual(visit, { state: "needs_visit", reason: "Roof moss removal is priced on request.", services: ["moss"] });
  assert.equal(priceEstimate(CATALOG, readEstimate({ items: [{ service: "survey" }] }, NOW)).state, "needs_visit");
  const bad = priceEstimate(CATALOG, readEstimate({ items: [{ service: "windows", quantity: 2 }, { service: "nope" }, { service: "paused" }, { service: "deep", add_ons: ["screens"] }] }, NOW));
  assert.deepEqual(bad, {
    state: "unavailable",
    problems: [
      { line: 0, service: "windows", reason: "quantity_out_of_range" },
      { line: 1, service: "nope", reason: "unknown_service" },
      { line: 2, service: "paused", reason: "unavailable" },
      { line: 3, service: "deep", reason: "unknown_add_on" },
    ],
  });
  const noAnswer = priceEstimate(CATALOG, readEstimate({ items: [{ service: "windows", quantity: 10 }] }, NOW));
  assert.deepEqual(noAnswer.state === "unavailable" && noAnswer.problems, [{ line: 0, service: "windows", reason: "missing_answer" }]);
  // A service area: postal codes and their beginnings.
  const area = ["78701", "787*"];
  assert.deepEqual([inServiceArea(area, "78704"), inServiceArea(area, "10001"), inServiceArea(area, undefined), inServiceArea([], undefined)], [true, false, null, true]);
  assert.deepEqual(priceEstimate(CATALOG, readEstimate({ items: [{ service: "deep" }], postal_code: "10001" }, NOW), area), { state: "unavailable", problems: [{ reason: "outside_service_area" }] });
  assert.deepEqual(priceEstimate(CATALOG, readEstimate({ items: [{ service: "deep" }] }, NOW), area), { state: "unavailable", problems: [{ reason: "postal_code_required" }] });
});

/** A window cleaner with a fixed price list, built only from the kit: what a quote/1 adapter needs and no more. */
function cleaner(time = clock(), store = new MemoryKv(time.now)) {
  const cfg = loadKitConfig(env(), { id: "cleaner-test", tokenPrefix: "cln" });
  const kit = createKit<{ shop: string }>(cfg, { store, now: time.now });
  const offers = quoteOffers(kit);
  const requests = new Map<string, { state: string }>();
  let made = 0;
  const handle = createQuoteApp(kit, {
    async connect(body) {
      if ((body.fields as Record<string, unknown>)?.shop !== "bright") throw new AdapterError("invalid_request", "No such shop.");
      return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), shop: "bright" }), label: "Bright Windows" });
    },
    status: async () => json(200, { ok: true, label: "Bright Windows", services: CATALOG.length, billing: { state: "free" } }),
    location: async () => json(200, { id: "bright", name: "Bright Windows", currency: "USD", timezone: "America/Chicago", service_area: { postal_codes: ["787*"] }, methods: ["host_confirms"], visits: true }),
    services: async () => json(200, { currency: "USD", minor_unit: true, prices_include_tax: false, services: CATALOG }),
    async estimate(conn, body) {
      const est = readEstimate(body, kit.now());
      const priced = priceEstimate(CATALOG, est, ["787*"]);
      if (priced.state === "unavailable") return json(200, priced);
      const rest = priced.state === "estimate" ? estimateBody(priced, "USD", { taxIncluded: false, visits: true }) : needsVisitBody(priced, { visits: true });
      return json(200, { state: priced.state, offer: offers.sign({ ...offers.draft(conn, est), ...rest }) });
    },
    async request(conn, body) {
      readQuoteMethod(body);
      const { offer, key } = offers.read(conn, body.offer);
      const est = readEstimate(body, kit.now());
      if (!offers.same(offer, est)) throw new AdapterError("invalid_request", "The job is not the one estimated.");
      const extras = readJobRequest(body, est, { requireAddress: true, visits: true, now: kit.now() });
      readCustomer(body);
      const answer = await placeOnce(kit.store, {
        key,
        method: "host_confirms",
        expired: offers.expired(offer),
        work: async () => {
          made++;
          const id = kit.refs.mint(conn, "request", [`R${made}`]);
          requests.set(id, { state: "requested" });
          return { state: "requested", id, ...(extras.bookVisit ? { visit: { state: "requested", start: extras.bookVisit.start } } : {}) };
        },
      });
      return json(200, answer);
    },
    async requestState(conn, id) {
      if (!kit.refs.open(conn, "request", id) || !requests.has(id)) throw unknownJob();
      return json(200, { id, state: requests.get(id)!.state });
    },
    async withdraw(conn, id) {
      if (!kit.refs.open(conn, "request", id) || !requests.has(id)) throw unknownJob();
      requests.get(id)!.state = "cancelled";
      return json(200, { state: "cancelled" });
    },
  });
  const bizplug = createCaller({ baseUrl: cfg.baseUrl.toString().replace(/\/$/, ""), listing: cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle, now: time.now });
  return { kit, bizplug, time, made: () => made };
}

const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 512 555 0199" };
const ADDRESS = { line1: "4 Elm St", city: "Austin", region: "TX", postal_code: "78704", country: "US" };
const ASK = { items: [{ service: "windows", quantity: 18, add_ons: ["screens"] }, { service: "gutters" }], answers: { storeys: 2 }, postal_code: "78704" };

test("the routes: services, a signed estimate, one request per offer, its state, withdrawing", async () => {
  const c = cleaner();
  const token = (await c.bizplug.call("POST", "/v1/connect", { body: { fields: { shop: "bright" } } })).json.connection_token as string;
  assert.equal((await c.bizplug.call("GET", "/v1/services", { token })).json.services.length, CATALOG.length);
  assert.deepEqual((await c.bizplug.call("GET", "/v1/location", { token })).json.service_area, { postal_codes: ["787*"] });
  const e = await c.bizplug.call("POST", "/v1/estimate", { token, body: ASK });
  assert.equal(e.json.state, "estimate", e.text);
  assert.deepEqual(payloadOf(e.json.offer.signature.jws), e.json.offer.offer);
  const offer = e.json.offer.offer;
  assert.deepEqual([offer.kind, offer.contract, offer.estimate, offer.price.total, offer.price.basis, offer.price.taxes_extra], ["quote_offer", "quote/1", { state: "estimate", binding: false }, 10800 + 3600 + 12900, "from", true]);
  assert.ok(Date.parse(offer.valid_until) - Date.parse(offer.generated_at) <= 15 * 60_000);

  const send = (over: Record<string, unknown> = {}, t = token) => c.bizplug.call("POST", "/v1/request", { token: t, body: { method: "host_confirms", offer: e.json.offer.signature.jws, ...ASK, customer: CUSTOMER, address: ADDRESS, description: "Two storeys.", ...over } });
  assert.equal((await c.bizplug.call("POST", "/v1/request", { token, body: { method: "host_confirms" }, signature: false })).status, 401, "unsigned");
  assert.match((await send({ items: [{ service: "windows", quantity: 19, add_ons: ["screens"] }, { service: "gutters" }] })).json.error.message, /not the one estimated/);
  const first = await send({ book_visit: { start: "2027-03-02T15:00:00Z" } });
  assert.deepEqual([first.status, first.json.state, first.json.visit], [200, "requested", { state: "requested", start: "2027-03-02T15:00:00Z" }]);
  const again = await send({ book_visit: { start: "2027-03-02T15:00:00Z" } });
  assert.equal(again.json.id, first.json.id, "one offer, one request");
  assert.equal(c.made(), 1);

  // An offer made for another connection does not place a request on this one, nor the other way round.
  const other = (await c.bizplug.call("POST", "/v1/connect", { body: { fields: { shop: "bright" } } })).json.connection_token as string;
  assert.match((await send({}, other)).json.error.message, /not an estimate for this connection/);
  assert.equal((await c.bizplug.call("GET", `/v1/request/${first.json.id}`, { token: other })).status, 404);

  assert.equal((await c.bizplug.call("GET", `/v1/request/${first.json.id}`, { token })).json.state, "requested");
  assert.equal((await c.bizplug.call("DELETE", `/v1/request/${first.json.id}`, { token })).json.state, "cancelled");
  assert.equal((await c.bizplug.call("GET", `/v1/request/${first.json.id}`, { token })).json.state, "cancelled");

  // An expired offer places nothing new.
  const late = await c.bizplug.call("POST", "/v1/estimate", { token, body: ASK });
  c.time.advance(16 * 60_000);
  const expired = await c.bizplug.call("POST", "/v1/request", { token, body: { method: "host_confirms", offer: late.json.offer.signature.jws, ...ASK, customer: CUSTOMER, address: ADDRESS } });
  assert.match(expired.json.error.message, /expired/);
});

test("needs a visit: a signed offer without a price, and a request can be made from it; outside the area: unavailable", async () => {
  const c = cleaner();
  const token = (await c.bizplug.call("POST", "/v1/connect", { body: { fields: { shop: "bright" } } })).json.connection_token as string;
  const v = await c.bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: "moss" }], postal_code: "78704" } });
  assert.equal(v.json.state, "needs_visit");
  assert.equal(v.json.offer.offer.price, undefined);
  assert.equal(v.json.offer.offer.estimate.reason, "Roof moss removal is priced on request.");
  const r = await c.bizplug.call("POST", "/v1/request", { token, body: { method: "host_confirms", offer: v.json.offer.signature.jws, items: [{ service: "moss" }], postal_code: "78704", customer: CUSTOMER, address: ADDRESS } });
  assert.equal(r.json.state, "requested", r.text);
  const out = await c.bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: "deep" }], postal_code: "10001" } });
  assert.deepEqual(out.json, { state: "unavailable", problems: [{ reason: "outside_service_area" }] });
  assert.equal((await c.bizplug.call("POST", "/v1/quote", { token, body: {} })).json.error.message, "Not a quote/1 call.");
});

test("the contract's files: an OpenAPI file whose every reference resolves, whose paths are the kit's routes, named on the page", () => {
  const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");
  const routes = ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/location", "/v1/services", "/v1/estimate", "/v1/request", "/v1/request/{id}"];
  const spec = JSON.parse(read("quote-1.openapi.json"));
  assert.equal(spec.openapi, "3.1.0");
  assert.match(spec.info.title, /\(DRAFT\)$/);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...routes].sort());
  for (const r of new Set(JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [])) {
    const [, , kind, key] = JSON.parse(r).split("/");
    assert.ok(spec.components[kind]?.[key], `${r} resolves`);
  }
  const page = read("quote-1.md");
  assert.match(page, /DRAFT/);
  for (const route of routes) assert.ok(page.includes(route), `quote-1.md names ${route}`);
});
