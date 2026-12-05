/** Connecting a Loyverse store, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { OTHER_STORE, STORE, TOKEN, makeApp } from "./helpers.ts";

test("connect: the access token is checked with Loyverse, the store and payment type found, all sealed into the token", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: ` ${TOKEN} `, time_zone: "Europe/Lisbon", pickup_hours: "mon-fri 08:00-18:00", lead_minutes: "15" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^lyv_[A-Za-z0-9_-]+$/);
  assert.ok(!r.json.connection_token.includes(TOKEN));
  assert.equal(r.json.label, "Loyverse: Café Aurora Baixa (8 items)");
  const conn = app.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, { id: "x", token: TOKEN, storeId: STORE, storeName: "Café Aurora Baixa", currency: "EUR", paymentTypeId: "pt-bizplug", timeZone: "Europe/Lisbon", hours: "mon-fri 08:00-18:00", leadMinutes: 15 });
  assert.equal(app.system.calls[0].path, "/merchant/");
  const status = await app.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(status.json, { ok: true, label: "Loyverse: Café Aurora Baixa (8 items)", items: 8, billing: { state: "free" } });
});

test("connect: what is not a usable connection is refused with the reason", async () => {
  const app = makeApp();
  const connect = (fields: Record<string, string>) => app.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /access token is required/],
    [{ access_token: "bad token" }, /access token is required/],
    [{ access_token: TOKEN }, /time_zone/],
    [{ access_token: TOKEN, time_zone: "Mars/Olympus" }, /time_zone/],
    [{ access_token: "wrong", time_zone: "Europe/Lisbon" }, /Loyverse refused this access token/],
    [{ access_token: TOKEN, time_zone: "Europe/Lisbon", pickup_hours: "weekdays" }, /pickup_hours/],
    [{ access_token: TOKEN, time_zone: "Europe/Lisbon", lead_minutes: "-5" }, /lead_minutes/],
    [{ access_token: TOKEN, time_zone: "Europe/Lisbon", store_id: "nope" }, /No store nope/],
    [{ access_token: TOKEN, time_zone: "Europe/Lisbon", payment_type: "Stripe" }, /payment type named "Stripe"/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, JSON.stringify(fields));
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
});

test("connect: an account with several stores must name one; a currency Loyverse keeps with other decimals is refused", async () => {
  const app = makeApp();
  app.system.state.stores.push({ ...app.system.state.stores[0], id: OTHER_STORE, name: "Café Aurora Belém" });
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: TOKEN, time_zone: "Europe/Lisbon" } } });
  assert.match(r.json.error.message, /2 stores: give store_id/);
  // The BizPlug payment type exists only for the first store.
  const other = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: TOKEN, time_zone: "Europe/Lisbon", store_id: OTHER_STORE } } });
  assert.match(other.json.error.message, /payment type named "BizPlug"/);
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: TOKEN, time_zone: "Europe/Lisbon", store_id: STORE } } })).status, 200);
  app.system.state.merchant.currency.decimal_places = 0;
  assert.match((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: TOKEN, time_zone: "Europe/Lisbon", store_id: STORE } } })).json.error.message, /decimals/);
});

test("every call needs BizPlug's signature; a deleted Loyverse token answers 401; disconnecting ends the token", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: TOKEN, time_zone: "Europe/Lisbon" } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/menu")).status, 401, "no token");
  assert.equal((await app.bizplug.call("GET", "/v1/menu", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");
  app.system.tokens.delete(TOKEN);
  const gone = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
  app.system.tokens.add(TOKEN);
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
