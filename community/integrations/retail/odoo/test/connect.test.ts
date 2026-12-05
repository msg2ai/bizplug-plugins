/** Connecting an Odoo database by either API, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { odooUrl } from "../src/odoo.ts";
import { FIELDS, instance, JSON2, KEY, RPC, RPC_FIELDS, strangerKey } from "./helpers.ts";

test("connect (Odoo 19, JSON-2): the API key is checked with Odoo, the company read, and all of it sealed into the token", async () => {
  const a = instance();
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^odo_/);
  assert.equal(r.json.label, "Odoo: Linen & Co (EUR, prices include tax)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, {
    id: "x", url: JSON2, key: KEY, transport: { kind: "json2" }, companyId: 1, name: "Linen & Co", currency: "EUR", timeZone: "Europe/Rome",
    address: { line1: "Via Roma 1", city: "Milano", postal_code: "20121", country: "IT", phone: "+39 02 1234567" }, website: "https://linen.example", hours: "mon-sat 09:00-19:00", leadMinutes: 30,
  });
  assert.deepEqual(a.odoo.calls.slice(0, 5).map((c) => `${c.model}.${c.method}`), ["res.users.context_get", "res.users.read", "res.company.read", "res.currency.read", "res.country.read"]);
  const status = await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual([status.json.label, status.json.items], ["Odoo: Linen & Co (6 products)", 6]);
});

test("connect (Odoo 17/18, JSON-RPC): where /json/2 does not exist, the database, login and key open /jsonrpc", async () => {
  const a = instance();
  const token = await a.connect({}, RPC_FIELDS);
  const conn = a.kit.tokens.open(token)!;
  assert.deepEqual([conn.url, conn.db, conn.transport], [RPC, "linen", { kind: "jsonrpc", uid: 2 }]);
  const menu = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(menu.status, 200, menu.text);
  assert.equal(menu.json.items.length, 4);
  // Without the database and login, a JSON-RPC Odoo cannot be opened.
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { odoo_url: RPC, api_key: KEY } } });
  assert.match(r.json.error.message, /give the database name and the user's login/);
});

test("connect: what is not a usable Odoo is refused with the reason", async () => {
  const a = instance();
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /odoo_url/],
    [{ ...FIELDS, odoo_url: "http://linen.odoo.example" }, /odoo_url/],
    [{ ...FIELDS, api_key: "" }, /API key is required/],
    [{ ...FIELDS, api_key: "wrong" }, /refused this API key/],
    [{ ...RPC_FIELDS, api_key: "wrong" }, /refused this database, login or API key/],
    [{ ...FIELDS, database: "bad name" }, /database/],
    [{ ...FIELDS, pickup_hours: "weekdays" }, /pickup_hours/],
    [{ ...FIELDS, lead_minutes: "-1" }, /lead_minutes/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, `${JSON.stringify(fields)}: ${r.text}`);
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
  a.odoo.state.currencies[0].decimal_places = 3;
  assert.match((await connect(FIELDS)).json.error.message, /currency \(EUR\) cannot be priced exactly/);
  a.odoo.state.currencies[0].decimal_places = 2;
  a.odoo.state.products.forEach((p) => (p.sale_ok = false));
  assert.match((await connect(FIELDS)).json.error.message, /no product that can be sold/);
});

test("odoo_url: what a business may paste, as an https origin; never plain http", () => {
  assert.equal(odooUrl("mycompany.odoo.com"), "https://mycompany.odoo.com");
  assert.equal(odooUrl(" https://ERP.example.com/odoo/action-123 "), "https://erp.example.com");
  assert.equal(odooUrl("https://erp.example.com:8443"), "https://erp.example.com:8443");
  for (const bad of ["", "http://erp.example.com", "https://user:pw@erp.example.com", "ftp://erp.example.com", "localhost"]) assert.equal(odooUrl(bad), null, bad);
});

test("a key Odoo stops taking (expired after its three months, or revoked) answers 401, so BizPlug asks the business to connect again", async () => {
  const a = instance();
  const token = await a.connect();
  a.odoo.state.keys.clear();
  const r = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a token after disconnecting", async () => {
  const a = instance();
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/menu", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "odoo" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/menu");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token, signature: once })).status, 401, "replayed");
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/menu", { token })).status, 401);
});
