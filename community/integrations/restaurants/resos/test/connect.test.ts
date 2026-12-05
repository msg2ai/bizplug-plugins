/** Connecting a resOS restaurant, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CUSTOMER, KEY, NO_ADDON, RESTAURANT, makeApp } from "./helpers.ts";

test("connect: the key is checked with resOS (Basic, key as username), then sealed with the settings; nothing kept", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: ` ${KEY} `, time_zone: "Europe/Copenhagen", currency: "dkk", lead_minutes: "90" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^rso_[A-Za-z0-9_-]+$/);
  assert.ok(!r.json.connection_token.includes(KEY));
  assert.equal(r.json.label, "resOS: Havnekøkkenet");
  const conn = app.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, { id: "x", apiKey: KEY, restaurantId: RESTAURANT, name: "Havnekøkkenet", timeZone: "Europe/Copenhagen", currency: "DKK", leadMinutes: 90, confirm: "request" });
  const first = app.resos.calls[0];
  assert.deepEqual([first.method, first.path, first.key], ["GET", "/healthcheck", KEY]);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: r.json.connection_token })).json.label, "resOS: Havnekøkkenet (13 opening hours)");
  // A name typed at connect wins over the one resOS's bookings carry.
  const named = app.kit.tokens.open(await app.connect({ restaurant_name: "Havnekøkkenet Nyhavn" }))!;
  assert.equal(named.name, "Havnekøkkenet Nyhavn");
});

test("connect: what is not a usable connection is refused with the reason", async () => {
  const app = makeApp();
  const cases: [Record<string, string>, RegExp][] = [
    [{ time_zone: "Europe/Copenhagen" }, /resOS API key is required/],
    [{ api_key: "wrong", time_zone: "Europe/Copenhagen" }, /resOS refused this API key/],
    [{ api_key: NO_ADDON, time_zone: "Europe/Copenhagen" }, /REST API add-on is not active/],
    [{ api_key: KEY }, /time_zone/],
    [{ api_key: KEY, time_zone: "Mars/Olympus" }, /time_zone/],
    [{ api_key: KEY, time_zone: "Europe/Copenhagen", currency: "krone" }, /currency/],
    [{ api_key: KEY, time_zone: "Europe/Copenhagen", lead_minutes: "-5" }, /lead_minutes/],
    [{ api_key: KEY, time_zone: "Europe/Copenhagen", confirmation: "maybe" }, /confirmation/],
  ];
  for (const [fields, why] of cases) {
    const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(r.status, 400, JSON.stringify(fields));
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
  // A restaurant without opening hours could never offer a time.
  app.resos.hours.length = 0;
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, time_zone: "Europe/Copenhagen" } } });
  assert.match(r.json.error.message, /no opening hours/);
});

test("every call needs BizPlug's signature; a revoked key answers 401; a disconnected token opens nothing", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/location")).status, 401, "no token");
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");
  const once = app.bizplug.signature("GET", "/v1/location");
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token, signature: once })).status, 401, "replayed");
  app.resos.revoke(KEY);
  const gone = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/location", { token })).status, 401);
  void CUSTOMER;
});

test("location: the restaurant, its zone and currency as connected, its regular hours (past midnight split), how it takes tables", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/location", { token: await app.connect({ confirmation: "approved" }) });
  const weekday = (day: string) => [{ day, open: "11:30", close: "14:00" }, { day, open: "17:00", close: "23:00" }];
  assert.deepEqual(r.json, {
    id: RESTAURANT, name: "Havnekøkkenet", currency: "DKK", timezone: "Europe/Copenhagen",
    hours: [...["mon", "tue", "wed", "thu", "fri"].flatMap(weekday), { day: "sat", open: "17:00", close: "23:00" }, { day: "sat", open: "23:00", close: "24:00" }, { day: "sun", open: "00:00", close: "02:00" }, { day: "sun", open: "17:00", close: "23:00" }],
    fulfilment: [], methods: ["instant"], lead_minutes: 60,
  });
});
