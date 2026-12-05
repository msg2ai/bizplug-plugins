/** Connecting a Foodics business and branch, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { zoneOfOffset } from "../src/connection.ts";
import { BRANCH, instance, strangerKey, TOKEN } from "./helpers.ts";

test("connect: the access token and the branch are checked with Foodics and sealed into the connection token", async () => {
  const a = instance();
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: TOKEN, branch: "B01", pickup_hours: "mon-thu 12:00-23:00", lead_minutes: "25" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^fdx_/);
  assert.equal(r.json.label, "Foodics: Qahwa House, Olaya (6 items, SAR)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, {
    id: "x", token: TOKEN, businessName: "Qahwa House", country: "SA", branchId: BRANCH, branchName: "Olaya", phone: "+966 11 555 0100", address: "King Fahd Rd, Riyadh",
    currency: "SAR", timeZone: "Etc/GMT-3", hours: "mon-thu 12:00-23:00", leadMinutes: 25,
  });
  assert.deepEqual(a.foodics.calls.map((c) => `${c.method} ${c.path}`), ["GET /whoami", "GET /settings", `GET /branches/B01`, "GET /branches", "GET /settings", "GET /products"]);
  const status = await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual([status.json.label, status.json.items], ["Foodics: Qahwa House, Olaya (6 items)", 6]);
});

test("connect: the branch by its id, or the only one that receives online orders; a time zone given wins", async () => {
  const a = instance();
  assert.equal(a.kit.tokens.open(await a.connect({ branch: BRANCH }))!.branchId, BRANCH);
  assert.equal(a.kit.tokens.open(await a.connect({ branch: "" }))!.branchId, BRANCH, "the one branch that receives online orders");
  assert.equal(a.kit.tokens.open(await a.connect({ time_zone: "Asia/Riyadh" }))!.timeZone, "Asia/Riyadh");
  assert.equal(zoneOfOffset("+03:00"), "Etc/GMT-3");
  assert.equal(zoneOfOffset("-05:00"), "Etc/GMT+5");
  assert.equal(zoneOfOffset("+05:30"), null);
});

test("connect: what is not a usable business or branch is refused with the reason", async () => {
  const a = instance();
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const ok = { access_token: TOKEN, branch: "B01" };
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /access token is required/],
    [{ ...ok, access_token: "wrong" }, /refused this access token/],
    [{ ...ok, branch: "X9" }, /no branch X9/],
    [{ ...ok, branch: "W01" }, /does not receive online/],
    [{ ...ok, branch: "a b" }, /branch must be/],
    [{ ...ok, time_zone: "Mars/Base" }, /time_zone/],
    [{ ...ok, pickup_hours: "evenings" }, /pickup_hours/],
    [{ ...ok, lead_minutes: "-1" }, /lead_minutes/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, `${JSON.stringify(fields)}: ${r.text}`);
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
  a.foodics.state.whoami.scopes = ["general.read"];
  assert.match((await connect(ok)).json.error.message, /scopes: orders.limited.create/);
  a.foodics.state.whoami.scopes.push("orders.limited.create");
  a.foodics.state.settings.business_currency = "IQD";
  assert.match((await connect(ok)).json.error.message, /currency \(IQD\) cannot be priced exactly/);
  a.foodics.state.settings.business_currency = "SAR";
  a.foodics.state.settings.business_timezone = "+05:30";
  assert.match((await connect(ok)).json.error.message, /give time_zone/);
  a.foodics.state.settings.business_timezone = "+03:00";
  a.foodics.state.branches[1].receives_online_orders = true;
  assert.match((await connect({ access_token: TOKEN })).json.error.message, /several branches/);
  a.foodics.state.products.forEach((p) => (p.is_active = false));
  assert.match((await connect(ok)).json.error.message, /no active product/);
});

test("a token the business revoked in Foodics answers 401, so BizPlug shows the business; Foodics' rate limit is 503", async () => {
  const a = instance();
  const token = await a.connect();
  a.foodics.fail(429, (c) => c.path === "/whoami");
  const busy = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([busy.status, busy.json.error.code], [503, "upstream_unavailable"]);
  a.foodics.state.tokens.clear();
  const gone = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a token after disconnecting", async () => {
  const a = instance();
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/menu", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "foodics" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/menu");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 401, "replayed");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});
