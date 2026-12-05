/** Jobber's products and services as quote/1 services, and estimates worked out from them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { mapCatalog, serviceId } from "../src/catalog.ts";
import { gid, instance, JOB, products } from "./helpers.ts";

test("mapping: services only, visible only, prices in minor units, per unit, from, on request, add-ons", () => {
  const { services, addOns } = mapCatalog(products(), "USD");
  assert.deepEqual(addOns, [{ id: "svc-15", name: "Screen washing", price: { model: "fixed", amount: 2500 } }]);
  const byId = Object.fromEntries(services.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId).sort(), ["svc-11", "svc-12", "svc-13", "svc-14"], "no product, no hidden item, no add-on as a service");
  assert.deepEqual(byId["svc-11"].price, { model: "per_unit", amount: 600, unit: "window", min_quantity: 5, max_quantity: 200 });
  assert.deepEqual(byId["svc-12"].price, { model: "from", amount: 12900 });
  assert.deepEqual(byId["svc-13"].price, { model: "fixed", amount: 25050 });
  assert.equal(byId["svc-13"].description, "Every room, top to bottom.", "plain text");
  assert.deepEqual(byId["svc-14"].price, { model: "on_request", amount: null });
  assert.equal(byId["svc-11"].duration_minutes, 120);
  assert.deepEqual(byId["svc-11"].add_ons, addOns);
  // A price this currency cannot carry exactly is priced on request, never rounded.
  assert.equal(mapCatalog([{ id: gid("ProductOrService", 1), name: "Odd", category: "SERVICE", defaultUnitCost: 10.005 }], "USD").services[0].price.model, "on_request");
  assert.equal(mapCatalog([{ id: gid("ProductOrService", 1), name: "Yen", category: "SERVICE", defaultUnitCost: 5000 }], "JPY").services[0].price.amount, 5000);
  // Ids: the gid's number, or a hash for anything else; the same every time.
  assert.equal(serviceId(gid("ProductOrService", 12)), "svc-12");
  assert.match(serviceId("not-a-gid=="), /^svc-[0-9a-f]{16}$/);
  assert.equal(serviceId("not-a-gid=="), serviceId("not-a-gid=="));
});

test("services: Jobber's whole list, page by page, before tax", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/services", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.currency, r.json.minor_unit, r.json.prices_include_tax, r.json.services.length], ["USD", true, false, 4]);
  // 7 items, 4 a page: two pages, the second after the first's cursor.
  const pages = a.jobber.calls.filter((c) => c.op === "BizPlugServices").slice(-2);
  assert.deepEqual(pages.map((c) => Boolean(c.variables.after)), [false, true]);
});

test("estimate: worked out from Jobber's prices, exact, signed, never binding", async () => {
  const a = instance();
  const token = await a.connect();
  const e = await a.bizplug.call("POST", "/v1/estimate", { token, body: JOB });
  assert.equal(e.json.state, "estimate", e.text);
  const offer = e.json.offer.offer;
  assert.deepEqual(payloadOf(e.json.offer.signature.jws), offer);
  assert.deepEqual(offer.estimate, { state: "estimate", binding: false });
  // 18 windows at 6.00 = 108.00, screens 25.00 once; gutters from 129.00.
  assert.deepEqual(offer.lines.map((l: { service: string; total: number }) => [l.service, l.total]), [["svc-11", 13300], ["svc-12", 12900]]);
  assert.deepEqual(offer.price, { currency: "USD", minor_unit: true, exact: true, basis: "from", tax_included: false, taxes_extra: true, subtotal: 26200, charges: [], discounts: [], total: 26200 });
  assert.deepEqual(offer.request, { items: [{ service: "svc-11", quantity: 18, add_ons: ["svc-15"] }, { service: "svc-12", quantity: 1, add_ons: [] }], postal_code: "78704", preferred_dates: ["2027-03-04"] });
  assert.equal(Date.parse(offer.valid_until) - Date.parse(offer.generated_at), 10 * 60_000);
  assert.deepEqual([offer.node_id, offer.canonical_domain], ["jobber", "adapters.example"]);
});

test("estimate: needs a visit, outside the area, out of range, unknown", async () => {
  const a = instance();
  const token = await a.connect();
  const est = (body: unknown) => a.bizplug.call("POST", "/v1/estimate", { token, body });
  const visit = await est({ items: [{ service: "svc-13" }, { service: "svc-14" }], postal_code: "78701" });
  assert.deepEqual([visit.json.state, visit.json.offer.offer.estimate.reason, visit.json.offer.offer.price], ["needs_visit", "Roof moss removal is priced on request.", undefined]);
  assert.deepEqual((await est({ items: [{ service: "svc-13" }], postal_code: "10001" })).json, { state: "unavailable", problems: [{ reason: "outside_service_area" }] });
  assert.deepEqual((await est({ items: [{ service: "svc-13" }] })).json, { state: "unavailable", problems: [{ reason: "postal_code_required" }] });
  assert.deepEqual((await est({ items: [{ service: "svc-11", quantity: 2 }, { service: "svc-99" }], postal_code: "78701" })).json.problems, [
    { line: 0, service: "svc-11", reason: "quantity_out_of_range" },
    { line: 1, service: "svc-99", reason: "unknown_service" },
  ]);
  assert.equal((await est({ items: [{ service: "svc 11" }] })).status, 400);
  // A connection without a service area estimates anywhere.
  const anywhere = await a.connect({ currency: "USD", time_zone: "America/Chicago", postal_codes: "" });
  assert.equal((await a.bizplug.call("POST", "/v1/estimate", { token: anywhere, body: { items: [{ service: "svc-13" }] } })).json.state, "estimate");
});

test("Jobber's limits: a throttled query answers 503 with the seconds its bucket needs; a 5xx answers 503", async () => {
  const a = instance();
  const token = await a.connect();
  a.jobber.throttle((c) => c.op === "BizPlugServices");
  const t = await a.bizplug.call("GET", "/v1/services", { token });
  // 5,200 points asked, 200 left, 500 a second: 10 seconds.
  assert.deepEqual([t.status, t.json.error.code, t.headers.get("retry-after")], [503, "upstream_unavailable", "10"]);
  a.jobber.fail(502, (c) => c.op === "BizPlugServices");
  a.time.advance(6 * 60_000);
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token })).status, 503);
  assert.equal((await a.bizplug.call("GET", "/v1/services", { token })).status, 200);
});
