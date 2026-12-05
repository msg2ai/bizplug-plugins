/** Connecting a Booqable company, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { instance, SLUG, strangerKey, TOKEN } from "./helpers.ts";

test("connect: the access token is checked with Booqable and sealed into the connection token, with nothing kept", async () => {
  const a = instance();
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { company_slug: `https://${SLUG}.booqable.com/`, api_token: ` ${TOKEN} `, resource_type: "Meeting room", confirmation: "both", lead_minutes: "30" } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^bqb_/);
  assert.equal(r.json.label, "Booqable: Canal Hire Amsterdam (5 rental products)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, { id: "x", slug: SLUG, token: TOKEN, companyName: "Canal Hire Amsterdam", resourceType: "meeting_room", methods: ["host_confirms", "instant"], leadMinutes: 30 });
  assert.equal(a.booqable.calls[0].path, "/companies/current");
  assert.equal((a.store as unknown as { size: number }).size, 1, "only the used signature is remembered");
  const status = await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(status.json, { ok: true, label: "Booqable: Canal Hire Amsterdam (5 rental products)", resources: 5, billing: { state: "free" } });
});

test("connect: what is not a usable connection is refused with the reason", async () => {
  const a = instance();
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const cases: [Record<string, string>, RegExp][] = [
    [{ api_token: TOKEN }, /company_slug/],
    [{ company_slug: "bad slug", api_token: TOKEN }, /company_slug/],
    [{ company_slug: SLUG }, /access token is required/],
    [{ company_slug: SLUG, api_token: "wrong" }, /refused this access token/],
    [{ company_slug: "other-shop", api_token: TOKEN }, /No Booqable company at other-shop.booqable.com/],
    [{ company_slug: SLUG, api_token: TOKEN, resource_type: "spaceship" }, /resource_type/],
    [{ company_slug: SLUG, api_token: TOKEN, confirmation: "maybe" }, /confirmation/],
    [{ company_slug: SLUG, api_token: TOKEN, lead_minutes: "-5" }, /lead_minutes/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, JSON.stringify(fields));
    assert.match(r.json.error.message, why);
  }
  for (const p of a.booqable.state.products) if (p.product_type === "rental") p.archived = true;
  assert.match((await connect({ company_slug: SLUG, api_token: TOKEN })).json.error.message, /no rental product/);
});

test("every call needs BizPlug's signature; a forged, replayed or missing one is refused, and so is a revoked token", async () => {
  const a = instance({ env: { REQUIRE_SIGNED_READS: "false" } });
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/resources", { token, signature: false })).status, 401, "signed even where reads may go unsigned");
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/resources", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "booqable" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/resources", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/resources");
  assert.equal((await a.bizplug.call("GET", "/v1/resources", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/resources", { token, signature: once })).status, 401, "replayed");
  assert.equal((await a.bizplug.call("GET", "/v1/resources", { token: `${token.slice(0, -2)}xx` })).status, 401, "a changed token");
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body: {}, signature: false })).status, 401);

  // The employee deletes the access token in Booqable: the connection answers 401 so BizPlug shows the business.
  a.booqable.state.tokens.delete(TOKEN);
  const gone = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
  a.booqable.state.tokens.add(TOKEN);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/locations", { token })).status, 401, "disconnected for good");
});
