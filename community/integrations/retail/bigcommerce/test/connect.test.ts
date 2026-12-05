/** Connecting a BigCommerce store, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { storeHash } from "../src/bigcommerce.ts";
import { hoursOf } from "../src/connection.ts";
import { HASH, instance, strangerKey, TOKEN } from "./helpers.ts";

test("connect: the store hash and access token are checked with BigCommerce and sealed with the pickup location into the connection token", async () => {
  const a = instance();
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { store_hash: `https://api.bigcommerce.com/stores/${HASH.toUpperCase()}/v3/`, access_token: TOKEN, lead_minutes: "45" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^big_/);
  assert.equal(r.json.label, "BigCommerce: Linen & Co (GBP, prices include tax)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, {
    id: "x", hash: HASH, token: TOKEN, leadMinutes: 45, name: "Linen & Co", currency: "GBP", taxIncluded: true, timeZone: "Europe/London", locationId: 1,
    address: { line1: "12 Brick Lane", city: "London", postal_code: "E1 6RF", country: "GB", phone: "+44 20 7946 0001" }, countryName: "United Kingdom", website: "https://linen.example",
    hours: "mon 09:00-18:00; tue 09:00-18:00; wed 09:00-18:00; thu 09:00-18:00; fri 09:00-18:00; sat 10:00-16:00",
  });
  assert.deepEqual(a.bc.calls.map((c) => c.path), ["/v2/store", "/v3/inventory/locations", "/v2/orders", "/v3/catalog/products", "/v3/catalog/trees/categories"]);
  const status = await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual([status.json.label, status.json.items], ["BigCommerce: Linen & Co (6 products)", 6]);
});

test("connect: the merchant's own pickup hours and another location win over the defaults", async () => {
  const a = instance();
  a.bc.state.locations[1].enabled = true;
  const token = await a.connect({ location_id: "2", pickup_hours: "mon-fri 12:00-14:00" });
  const conn = a.kit.tokens.open(token)!;
  assert.deepEqual([conn.locationId, conn.address.line1, conn.hours], [2, "1 Dock Rd", "mon-fri 12:00-14:00"]);
});

test("connect: what is not a usable store is refused with the reason", async () => {
  const a = instance();
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const ok = { store_hash: HASH, access_token: TOKEN };
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /store_hash/],
    [{ ...ok, store_hash: "not a hash!" }, /store_hash/],
    [{ store_hash: HASH }, /access_token is required/],
    [{ ...ok, access_token: "wrong" }, /refused this access token/],
    [{ ...ok, store_hash: "zzz999" }, /No BigCommerce store answers/],
    [{ ...ok, location_id: "x" }, /location_id/],
    [{ ...ok, location_id: "9" }, /no inventory location 9/],
    [{ ...ok, location_id: "2" }, /not active/],
    [{ ...ok, pickup_hours: "weekdays" }, /pickup_hours/],
    [{ ...ok, lead_minutes: "-5" }, /lead_minutes/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, `${JSON.stringify(fields)}: ${r.text}`);
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
  a.bc.state.scopes.delete("inventory");
  assert.match((await connect(ok)).json.error.message, /lacks a scope/);
  a.bc.state.scopes.add("inventory");
  a.bc.state.scopes.delete("orders");
  assert.match((await connect(ok)).json.error.message, /lacks a scope/);
  a.bc.state.scopes.add("orders");
  a.bc.state.locations[0].address.zip = "";
  assert.match((await connect(ok)).json.error.message, /needs a postal code/);
  a.bc.state.locations[0].address.zip = "E1 6RF";
  a.bc.state.store.currency = "HUF";
  assert.match((await connect(ok)).json.error.message, /currency \(HUF\) cannot be priced exactly/);
  a.bc.state.store.currency = "GBP";
  a.bc.state.products = a.bc.state.products.filter((p) => !p.is_visible || p.type === "digital");
  assert.match((await connect(ok)).json.error.message, /no visible physical product/);
});

test("store_hash and location hours: what a merchant may paste, and a location's week as pickup hours", () => {
  assert.equal(storeHash("a1b2c3d4e5"), HASH);
  assert.equal(storeHash("https://api.bigcommerce.com/stores/a1b2c3d4e5/v3/"), HASH);
  assert.equal(storeHash("store-a1b2c3d4e5.mybigcommerce.com"), HASH);
  for (const bad of ["", "a b", "https://evil.example/x"]) assert.equal(storeHash(bad), null, bad);
  assert.equal(hoursOf({ id: 1, operating_hours: { monday: { open: true, opening: "18:00", closing: "00:00" }, tuesday: { open: true, opening: "19:00", closing: "02:00" }, sunday: { open: false, opening: "09:00", closing: "17:00" } } }), "mon 18:00-24:00");
  assert.equal(hoursOf({ id: 1, operating_hours: null }), undefined);
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a token after disconnecting", async () => {
  const a = instance();
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/menu", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "bigcommerce" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/menu");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 401, "replayed");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});

test("a token BigCommerce no longer takes answers 401, so BizPlug shows the business; its rate limit answers 503", async () => {
  const a = instance();
  const token = await a.connect();
  a.bc.fail(429, (c) => c.path === "/v3/catalog/products");
  const limited = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([limited.status, limited.json.error.code], [503, "upstream_unavailable"]);
  a.bc.state.tokens.clear();
  const gone = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
});
