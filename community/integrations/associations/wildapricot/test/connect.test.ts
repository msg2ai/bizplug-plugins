/** Connecting a Wild Apricot account, and what every call needs: BizPlug's signature and a token this adapter issued. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { signJws } from "../../../kit/src/index.ts";
import { API_KEY, FIELDS, instance, strangerKey } from "./helpers.ts";

test("connect: the API key becomes a token, the account and settings are checked, and everything is sealed into the connection token", async () => {
  const a = instance();
  const r = await a.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, api_key: ` ${API_KEY} ` } } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^wap_/);
  assert.equal(r.json.label, "Wild Apricot: Harbour Chamber of Commerce (directory on)");
  const conn = a.kit.tokens.open(r.json.connection_token)!;
  assert.deepEqual({ ...conn, id: "x" }, { id: "x", apiKey: API_KEY, accountId: 42, accountName: "Harbour Chamber of Commerce", groupId: 300, fields: { category: "Industry", description: "About us", website: "Website" }, notesField: "Notes" });
  const token = a.wa.calls[0];
  assert.equal(token.path, "/token");
  assert.equal(token.body, "grant_type=client_credentials&scope=auto");
  // The bearer token is kept sealed in the store, never the key in clear.
  const stored = [...((a.store as unknown as { map: Map<string, { value: string }> }).map.values())].map((v) => v.value).join(" ");
  assert.ok(!stored.includes(API_KEY) && !stored.includes("wa-token-"), "nothing readable in the store");
  const s = await a.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.equal(s.json.label, "Wild Apricot: Harbour Chamber of Commerce (directory on)");
  assert.deepEqual(s.json.request_kinds, ["membership_application", "enquiry"]);
  assert.equal(a.wa.state.tokensIssued, 1, "one token for connect and status");
});

test("connect: what is not a usable connection is refused with the reason", async () => {
  const a = instance();
  const connect = (fields: Record<string, string>) => a.bizplug.call("POST", "/v1/connect", { body: { fields } });
  const cases: [Record<string, string>, RegExp][] = [
    [{}, /API key is required/],
    [{ api_key: "wrong-key" }, /refused this API key/],
    [{ ...FIELDS, directory_group: "Nobody's group" }, /No member group is called/],
    [{ ...FIELDS, category_field: "Annual revenue" }, /is not Public/],
    [{ ...FIELDS, website_field: "Member directory note" }, /is not Public/],
    [{ ...FIELDS, description_field: "Shoe size" }, /No contact field/],
    [{ api_key: API_KEY, category_field: "Industry" }, /give directory_group too/],
    [{ ...FIELDS, notes_field: "About us" }, /admin-only field/],
  ];
  for (const [fields, why] of cases) {
    const r = await connect(fields);
    assert.equal(r.status, 400, JSON.stringify(fields));
    assert.match(r.json.error.message, why, JSON.stringify(fields));
  }
});

test("connect without a directory group publishes no directory, and without a notes field takes no requests", async () => {
  const a = instance();
  a.wa.state.fields.splice(a.wa.state.fields.findIndex((f) => f.SystemCode === "Notes"), 1);
  const token = await a.connect({ directory_group: "", category_field: "", description_field: "", website_field: "" });
  const org = await a.bizplug.call("GET", "/v1/organization", { token });
  assert.equal(org.json.directory, false);
  assert.deepEqual(org.json.request_kinds, []);
  assert.equal((await a.bizplug.call("GET", "/v1/directory", { token })).status, 404);
  assert.equal((await a.bizplug.call("POST", "/v1/request", { token, body: { request_id: "bpreq_x1234567" } })).status, 409);
});

test("every call needs BizPlug's signature, reads included; a forged, replayed or missing one is refused, and so is a revoked token", async () => {
  const a = instance({ env: { REQUIRE_SIGNED_READS: "off" } });
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/organization", { token })).status, 200);
  // Even with signed reads switched off, track/1 demands the signature: a lookup is a write in all but name.
  assert.equal((await a.bizplug.call("GET", "/v1/organization", { token, signature: false })).status, 401);
  assert.equal((await a.bizplug.call("POST", "/v1/lookup", { token, signature: false, body: { reference: "1001", verifier: { email: "ops@acme.example" } } })).status, 401);
  assert.equal((await a.bizplug.call("GET", "/v1/directory", { token, signature: false })).status, 401);
  const forged = signJws({ iss: "https://www.bizplug.ai", aud: "https://adapters.example", htm: "GET", htu: "https://adapters.example/v1/directory", iat: Math.floor(a.time.now() / 1000), exp: Math.floor(a.time.now() / 1000) + 60, jti: "abcdefgh123", listing: "wildapricot" }, strangerKey, "bizplug-test", "bizplug-request+jwt");
  assert.equal((await a.bizplug.call("GET", "/v1/directory", { token, signature: forged })).status, 401);
  const once = a.bizplug.signature("GET", "/v1/organization");
  assert.equal((await a.bizplug.call("GET", "/v1/organization", { token, signature: once })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/organization", { token, signature: once })).status, 401, "a signature is used once");
  assert.equal((await a.bizplug.call("GET", "/v1/organization", { token: `${token}x` })).status, 401);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/organization", { token })).status, 401);
});

test("a token Wild Apricot ends early is asked for again once; a key it no longer accepts ends the connection", async () => {
  const a = instance();
  const token = await a.connect();
  a.wa.state.tokens.clear();
  assert.equal((await a.bizplug.call("GET", "/v1/organization", { token })).status, 200);
  assert.equal(a.wa.state.tokensIssued, 2);
  a.wa.state.keys.clear();
  a.wa.state.tokens.clear();
  a.time.advance(11 * 60_000);
  const r = await a.bizplug.call("GET", "/v1/organization", { token });
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /refused the API key/);
});
