/** Connecting a Shopify store, the app's access token, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { shopDomain } from "../src/shopify.ts";
import { CLIENT_ID, CLIENT_SECRET, instance, LEGACY_TOKEN, SHOP, strangerKey } from "./helpers.ts";

test("connect: a Dev Dashboard app's client credentials are checked with Shopify and sealed into the connection token", async () => {
  const a = instance();
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { shop_domain: "https://Linen-And-Co.myshopify.com/admin", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, pickup_hours: "mon-fri 10:00-18:00", lead_minutes: "45", reserve_hours: "12" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^shp_/);
  assert.equal(r.json.label, "Shopify: Linen & Co (USD, prices exclude tax)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, {
    id: "x", shop: SHOP, auth: { kind: "client", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, name: "Linen & Co", currency: "USD", taxesIncluded: false, timeZone: "America/New_York",
    address: { line1: "12 Mercer St", city: "New York", postal_code: "10013", province: "NY", country: "US", phone: "+1 212 555 0100" }, website: "https://linen.example",
    hours: "mon-fri 10:00-18:00", leadMinutes: 45, reserveHours: 12,
  });
  assert.deepEqual(a.shopify.calls.map((c) => c.op), ["token", "Scopes", "Shop", "Menu"]);
  // The token Shopify gave is kept sealed in the store, not in the clear.
  const stored = [...(a.store as unknown as { map: Map<string, { value: string }> }).map.values()].map((x) => x.value).join(" ");
  assert.ok(![...a.shopify.state.issued].some((t) => stored.includes(t)), "never in the clear");
  const status = await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual([status.json.label, status.json.items], ["Shopify: Linen & Co (4 products)", 4]);
  assert.equal(a.shopify.calls.filter((c) => c.op === "token").length, 1, "the kept token is used again");
});

test("connect: a legacy custom app's Admin API token works as it is, with no token call", async () => {
  const a = instance();
  const token = await a.connect({ client_id: "", client_secret: "", admin_token: LEGACY_TOKEN });
  assert.equal(a.kit.tokens.open(token)!.auth.kind, "token");
  assert.equal(a.shopify.calls.filter((c) => c.op === "token").length, 0);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).status, 200);
});

test("connect: what is not a usable store is refused with the reason", async () => {
  const a = instance();
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const ok = { shop_domain: SHOP, client_id: CLIENT_ID, client_secret: CLIENT_SECRET };
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /shop_domain/],
    [{ ...ok, shop_domain: "linen.example" }, /shop_domain/],
    [{ shop_domain: SHOP }, /client ID and client secret/],
    [{ ...ok, client_secret: "" }, /client secret is required/],
    [{ ...ok, client_secret: "wrong" }, /refused the app's client ID or secret/],
    [{ shop_domain: SHOP, admin_token: "shpat_wrong" }, /refused this access token/],
    [{ ...ok, shop_domain: "another-store" }, /did not open this store/],
    [{ ...ok, pickup_hours: "weekdays" }, /pickup_hours/],
    [{ ...ok, lead_minutes: "-5" }, /lead_minutes/],
    [{ ...ok, reserve_hours: "1000" }, /reserve_hours/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, `${JSON.stringify(fields)}: ${r.text}`);
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
  a.shopify.state.scopes = ["read_products", "write_draft_orders"];
  assert.match((await connect(ok)).json.error.message, /access scopes in Shopify: read_inventory, read_orders/);
  a.shopify.state.scopes = ["read_products", "read_inventory", "write_draft_orders", "write_orders"];
  assert.equal((await connect(ok)).status, 200, "write_orders includes read_orders");
  a.shopify.state.shop.currencyCode = "HUF";
  assert.match((await connect(ok)).json.error.message, /currency \(HUF\) cannot be priced exactly/);
  a.shopify.state.shop.currencyCode = "USD";
  a.shopify.state.products = a.shopify.state.products.filter((p) => p.status !== "ACTIVE");
  assert.match((await connect(ok)).json.error.message, /no active product/);
});

test("shop_domain: what a merchant may paste, as the store's own Shopify address", () => {
  assert.equal(shopDomain("linen-and-co"), SHOP);
  assert.equal(shopDomain(" https://linen-and-co.myshopify.com/ "), SHOP);
  assert.equal(shopDomain("https://admin.shopify.com/store/linen-and-co/products"), SHOP);
  for (const bad of ["", "linen.example", "https://evil.example/x.myshopify.com", "a.b.myshopify.com", "-x.myshopify.com"]) assert.equal(shopDomain(bad), null, bad);
});

test("the access token: kept for every instance, asked again when Shopify refuses it or the app's secret is revoked", async () => {
  const a = instance();
  const token = await a.connect();
  // Another instance with the same store (STORE_URL) uses the kept token.
  const b = instance({ store: a.store, shopify: a.shopify, time: a.time, env: a.env });
  assert.equal((await b.bizplug.call("GET", "/v1/menu", { token })).status, 200);
  assert.equal(a.shopify.calls.filter((c) => c.op === "token").length, 1);
  // Shopify no longer takes it (revoked, or run out early): one new one, and the call goes through.
  a.shopify.state.issued.clear();
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.equal(a.shopify.calls.filter((c) => c.op === "token").length, 2);
  // After 24 hours a new one is asked, without a refusal first.
  a.time.advance(24 * 3_600_000);
  await a.bizplug.call("GET", "/v1/status", { token });
  assert.equal(a.shopify.calls.filter((c) => c.op === "token").length, 3);
  // The merchant rotates the app's secret: the connection answers 401, so BizPlug shows the business.
  a.shopify.state.clients.set(CLIENT_ID, "rotated");
  a.shopify.state.issued.clear();
  const gone = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a token after disconnecting", async () => {
  const a = instance();
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/menu", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "shopify" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/menu");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 401, "replayed");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");
  assert.equal((await a.bizplug.call("POST", "/v1/connect", { body: { fields: {} }, signature: false })).status, 401);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});
