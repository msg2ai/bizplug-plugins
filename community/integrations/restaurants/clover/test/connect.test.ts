/** Connecting a Clover merchant, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { FIELDS, MID, TOKEN, makeApp, strangerKey } from "./helpers.ts";

test("connect: the merchant id and token are checked with Clover and sealed into the connection token, nothing kept", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { merchant_id: ` ${MID.toLowerCase()} `, api_token: ` ${TOKEN} `, pickup_hours: "mon-fri 07:00-15:00", lead_minutes: "15" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^clv_[A-Za-z0-9_-]+$/);
  assert.ok(!r.json.connection_token.includes(TOKEN));
  assert.equal(r.json.label, "Clover: Hudson Street Café (7 items, order type Take Out)");
  const conn = app.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, { id: "x", merchantId: MID, token: TOKEN, region: "na", name: "Hudson Street Café", currency: "USD", timeZone: "America/New_York", vat: false, orderTypeId: "OTTAKEOUT0002", hours: "mon-fri 07:00-15:00", leadMinutes: 15 });
  assert.ok(app.clover.calls.every((c) => c.agent.startsWith("BizPlug-Clover-Adapter/")), "Clover requires a User-Agent");
  assert.equal((app.store as unknown as { size: number }).size, 1, "only the used signature is remembered");
  const s = await app.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Clover: Hudson Street Café (7 items)", items: 7, billing: { state: "free" } });
});

test("connect: an order type can be named; without one a pickup type is chosen, else the default", async () => {
  const app = makeApp();
  const typeOf = async (fields: Record<string, string>) => app.kit.tokens.open(await app.connect(fields))!.orderTypeId;
  assert.equal(await typeOf({ order_type: "dine in" }), "OTDINEIN00001");
  assert.equal(await typeOf({ order_type: "OTDINEIN00001" }), "OTDINEIN00001");
  app.clover.state.orderTypes[1].label = "Counter";
  app.clover.state.orderTypes[1].labelKey = "x";
  assert.equal(await typeOf({}), "OTDINEIN00001", "no pickup type: the default");
  app.clover.state.orderTypes[0].isDefault = false;
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.match(r.json.error.message, /Set up an order type/);
});

test("connect: what is not a usable connection is refused with the reason", async () => {
  const app = makeApp();
  const cases: [Record<string, string>, RegExp][] = [
    [{ api_token: TOKEN }, /merchant_id/],
    [{ merchant_id: MID }, /API token is required/],
    [{ merchant_id: MID, api_token: "bad token" }, /API token is required/],
    [{ merchant_id: MID, api_token: "wrong" }, /Clover refused this API token/],
    [{ merchant_id: "AAAAAAAAAAAAA", api_token: TOKEN }, /Clover refused this API token/],
    [{ ...FIELDS, region: "mars" }, /region must be one of na, eu, la, sandbox/],
    [{ ...FIELDS, pickup_hours: "weekdays" }, /pickup_hours/],
    [{ ...FIELDS, lead_minutes: "-5" }, /lead_minutes/],
    [{ ...FIELDS, order_type: "Drive-through" }, /no order type "Drive-through"/],
  ];
  for (const [fields, why] of cases) {
    const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(r.status, 400, JSON.stringify(fields));
    assert.match(r.json.error.message, why);
  }
  app.clover.state.properties.defaultCurrency = "JPY";
  assert.match((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).json.error.message, /JPY\) cannot be priced exactly/);
});

test("each region's API: the EU merchant's calls go to api.eu.clover.com", async () => {
  const app = makeApp();
  await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, region: "eu" } } }).catch(() => undefined);
  assert.ok(app.clover.calls.length > 0 && app.clover.calls.every((c) => c.origin === "https://api.eu.clover.com"));
  assert.equal(app.cfg.api("eu"), "https://api.eu.clover.com");
  assert.equal(app.cfg.api("sandbox"), "https://apisandbox.dev.clover.com");
  assert.equal(app.cfg.api("la"), "https://api.la.clover.com");
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a revoked token", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/menu")).status, 401, "no token");
  const t = Math.floor(app.time.now() / 1000);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://clover.adapter.example", htm: "GET", htu: "https://clover.adapter.example/v1/menu", iat: t, exp: t + 60, jti: "abcdefgh123", listing: "clover" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token, signature: forged })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/menu");
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 401, "replayed");
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");

  // The merchant deletes the API token in the Clover Dashboard: the connection answers 401.
  app.clover.state.tokens.delete(TOKEN);
  const gone = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
  app.clover.state.tokens.set(TOKEN, MID);
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token })).status, 401, "disconnected for good");
});
