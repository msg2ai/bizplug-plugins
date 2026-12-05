/** Connecting a WooCommerce store, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { privateAddress, storeUrl, zoneOf } from "../src/connection.ts";
import { instance, KEY, SECRET, STORE, strangerKey } from "./helpers.ts";

test("connect: the REST API key is checked with the store and sealed into the connection token, with nothing kept", async () => {
  const a = instance();
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { store_url: `${STORE}/`, consumer_key: KEY, consumer_secret: SECRET, order_status: "pending", lead_minutes: "15" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^woo_/);
  assert.equal(r.json.label, "WooCommerce: Bloom & Stem (GBP, prices include tax)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, { id: "x", store: STORE, auth: { key: KEY, secret: SECRET, inQuery: false }, name: "Bloom & Stem", timeZone: "Europe/London", orderStatus: "pending", leadMinutes: 15 });
  assert.deepEqual(a.woo.calls.slice(0, 3).map((c) => `${c.method} ${c.path}`), ["GET /settings/general", "GET /wp-json/", "GET /settings/tax"]);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token })).json.label, "WooCommerce: Bloom & Stem (7 products)", "published, as WooCommerce counts them");
  const loc = (await a.bizplug.call("GET", "/v1/location", { token: r.json.connection_token })).json;
  assert.deepEqual(loc, { id: "shop.example", name: "Bloom & Stem", currency: "GBP", timezone: "Europe/London", address: { line1: "4 Columbia Road", city: "London", postal_code: "E2 7RG", country: "GB" }, website: STORE, fulfilment: ["pickup"], methods: ["host_confirms"], lead_minutes: 15 });
});

test("connect: a server that drops the Authorization header gets the key in the query string, over https", async () => {
  const a = instance();
  a.woo.state.basicDropped = true;
  const token = await a.connect();
  assert.equal(a.kit.tokens.open(token)!.auth.inQuery, true);
  const menu = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(menu.status, 200);
  assert.equal(a.woo.calls.at(-1)!.query.consumer_key, KEY);
});

test("connect: what is not a usable store is refused with the reason", async () => {
  const a = instance();
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const ok = { store_url: STORE, consumer_key: KEY, consumer_secret: SECRET };
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /store_url/],
    [{ ...ok, store_url: "http://shop.example" }, /store_url/],
    [{ ...ok, store_url: "https://203.0.113.10" }, /store_url/],
    [{ ...ok, store_url: "https://shop.example:8443" }, /store_url/],
    [{ ...ok, store_url: "https://shop.example/?p=1" }, /store_url/],
    [{ ...ok, store_url: "https://shop.internal.example" }, /not a public one/],
    [{ ...ok, store_url: "https://metadata.example" }, /not a public one/],
    [{ ...ok, consumer_key: "abc" }, /consumer_key/],
    [{ ...ok, consumer_secret: "" }, /consumer_secret/],
    [{ ...ok, consumer_secret: "cs_wrongwrongwrongwrongwrong" }, /refused this API key/],
    [{ ...ok, order_status: "processing" }, /order_status/],
    [{ ...ok, pickup_hours: "weekdays" }, /pickup_hours/],
    [{ ...ok, lead_minutes: "lots" }, /lead_minutes/],
    [{ ...ok, time_zone: "Mars/Olympus" }, /time_zone/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, `${JSON.stringify(fields)}: ${r.text}`);
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
  a.woo.fail(404, (c) => c.path === "/settings/general", 1, { code: "rest_no_route", message: "No route", data: { status: 404 } });
  assert.match((await connect(ok)).json.error.message, /No WooCommerce REST API answers at this address \(404 rest_no_route\)/);
  a.woo.state.general.find((s) => s.id === "woocommerce_currency")!.value = "HUF";
  assert.match((await connect(ok)).json.error.message, /currency \(HUF\) cannot be priced exactly/);
  a.woo.state.general.find((s) => s.id === "woocommerce_currency")!.value = "GBP";
  a.woo.state.products = [];
  assert.match((await connect(ok)).json.error.message, /no published product/);
});

test("the store's address, private addresses and WordPress's time zone", () => {
  assert.equal(storeUrl("https://shop.example/", false), STORE);
  assert.equal(storeUrl("https://example.com/shop/wp-json/wc/v3", false), "https://example.com/shop");
  assert.equal(storeUrl("http://localhost:8080", false), null);
  assert.equal(storeUrl("http://localhost:8080", true), "http://localhost:8080");
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(privateAddress(ip), true, ip);
  for (const ip of ["203.0.113.10", "8.8.8.8", "172.32.0.1", "2001:db8::1"]) assert.equal(privateAddress(ip), false, ip);
  assert.equal(zoneOf({ timezone_string: "America/Chicago" }), "America/Chicago");
  assert.equal(zoneOf({ timezone_string: "", gmt_offset: 2 }), "Etc/GMT-2");
  assert.equal(zoneOf({ timezone_string: "", gmt_offset: "5.5" }), "UTC");
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a revoked key", async () => {
  const a = instance();
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/menu", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "woocommerce" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/menu");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 401, "replayed");
  a.woo.state.keys.delete(KEY);
  const gone = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
  a.woo.state.keys.set(KEY, SECRET);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});
