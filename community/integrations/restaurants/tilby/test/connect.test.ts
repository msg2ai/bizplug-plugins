/** Connecting a Tilby shop, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { instance, strangerKey, TOKEN } from "./helpers.ts";

test("connect: the static token is checked with Tilby and sealed into the connection token, with nothing kept", async () => {
  const a = instance("orders");
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { api_token: ` ${TOKEN} `, price_list: "2", pickup_hours: "mon-fri 12:00-15:00" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^tlb_/);
  assert.equal(r.json.label, "Tilby: Pizzeria da Mario (7 items, price list 2)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, { id: "x", token: TOKEN, shopId: 1330, shopName: "Pizzeria da Mario", sellerId: 38, sellerName: "Mario Rossi", priceList: 2, timeZone: "Europe/Rome", hours: "mon-fri 12:00-15:00", leadMinutes: 20 });
  assert.deepEqual(a.tilby.calls.map((c) => `${c.method} ${c.path}`).slice(0, 1), ["GET /sessions/me"]);
  assert.equal((a.store as unknown as { size: number }).size, 1, "only the used signature is remembered");
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token })).json.label, "Tilby: Pizzeria da Mario (7 items)");
});

test("connect: what is not a usable connection is refused with the reason", async () => {
  const a = instance("orders");
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /Tilby API token is required/],
    [{ api_token: "wrong-token" }, /Tilby refused this token/],
    [{ api_token: TOKEN, price_list: "11" }, /price_list/],
    [{ api_token: TOKEN, time_zone: "Mars/Olympus" }, /time_zone/],
    [{ api_token: TOKEN, pickup_hours: "weekdays lunch" }, /pickup_hours/],
    [{ api_token: TOKEN, lead_minutes: "-5" }, /lead_minutes/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, JSON.stringify(fields));
    assert.match(r.json.error.message, why);
  }
  // A shop whose token works but has nothing on sale has nothing to offer.
  a.tilby.state.items.length = 0;
  assert.match((await connect({ api_token: TOKEN })).json.error.message, /no item on sale/);
});

test("the table adapter connects the same shop with its own token, and needs booking shifts", async () => {
  const t = instance("tables");
  const token = await t.connect();
  assert.match(token, /^tlt_/);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).json.label, "Tilby: Pizzeria da Mario (2 booking shifts)");
  t.tilby.state.shifts.length = 0;
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: { api_token: TOKEN } } });
  assert.match(r.json.error.message, /no booking shift/);
  // An order/1 token does not open the table adapter, nor the other way round.
  const o = instance("orders", { tilby: t.tilby });
  assert.equal((await o.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a revoked token", async () => {
  const a = instance("orders");
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/menu", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "tilby" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/menu");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 200);
  const replay = await a.bizplug.call("GET", "/v1/menu", { token, signature: once });
  assert.deepEqual([replay.status, replay.json.error.message], [401, "BizPlug's request signature was refused: replayed."]);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");

  // The shop owner revokes the token in Tilby: the connection answers 401 so BizPlug shows the business.
  a.tilby.state.tokens.delete(TOKEN);
  const gone = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);

  // Disconnecting ends the token for good.
  a.tilby.state.tokens.add(TOKEN);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});
