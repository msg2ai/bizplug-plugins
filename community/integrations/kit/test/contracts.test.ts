/** The DRAFT contracts (contracts/): each OpenAPI file reads, every reference in it resolves, it names the routes the kit serves, and its page names them too. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");

const ROUTES: Record<string, string[]> = {
  "order-1": ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/location", "/v1/menu", "/v1/quote", "/v1/order", "/v1/order/{id}", "/v1/order/{id}/confirm"],
  "table-1": ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/location", "/v1/availability", "/v1/quote", "/v1/reservation", "/v1/reservation/{id}"],
  "appt-1": ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/location", "/v1/services", "/v1/staff", "/v1/availability", "/v1/quote", "/v1/appointment", "/v1/appointment/{id}", "/v1/appointment/{id}/reschedule"],
};

for (const [name, routes] of Object.entries(ROUTES)) {
  test(`${name}: a DRAFT OpenAPI file whose every reference resolves and whose paths are the kit's routes`, () => {
    const spec = JSON.parse(read(`${name}.openapi.json`));
    assert.equal(spec.openapi, "3.1.0");
    assert.match(spec.info.title, /\(DRAFT\)$/);
    assert.deepEqual(Object.keys(spec.paths).sort(), [...routes].sort());
    const refs = JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [];
    for (const r of new Set(refs)) {
      const [, , kind, key] = JSON.parse(r).split("/");
      assert.ok(spec.components[kind]?.[key], `${r} resolves`);
    }
    const page = read(`${name}.md`);
    assert.match(page, /DRAFT/);
    for (const route of routes) assert.ok(page.includes(route), `${name}.md names ${route}`);
  });
}

test("order-1: the retail additions are optional, in the OpenAPI file and on the page", () => {
  const spec = JSON.parse(read("order-1.openapi.json"));
  const s = spec.components.schemas;
  assert.deepEqual(spec.paths["/v1/menu"].get.parameters.map((p: { name: string; required: boolean }) => [p.name, p.required]), [["q", false], ["category", false]]);
  assert.equal(s.Menu.properties.truncated.type, "boolean");
  for (const k of ["sku", "stock", "variant_required"]) assert.ok(s.MenuItem.properties[k] && !s.MenuItem.required.includes(k), `item ${k}`);
  const variant = s.MenuItem.properties.variants.items;
  for (const k of ["attributes", "sku", "stock", "image_url"]) assert.ok(variant.properties[k] && !variant.required.includes(k), `variant ${k}`);
  const problem = s.QuoteAnswer.properties.problems.items;
  for (const r of ["variant_required", "insufficient_stock"]) assert.ok(problem.properties.reason.enum.includes(r), r);
  // What Tilby answers is still valid: no field it leaves out became required.
  assert.deepEqual(s.MenuItem.required, ["id", "name", "price", "available"]);
  const page = read("order-1.md");
  for (const word of ["variant_required", "insufficient_stock", "truncated", "attributes", "`q`"]) assert.ok(page.includes(word), word);
});
