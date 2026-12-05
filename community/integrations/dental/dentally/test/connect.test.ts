/** Connecting a Dentally practice: client credentials and the practice id checked with Dentally and sealed in the token, the practice's choices, partner credentials, BizPlug's signature, disconnecting. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLIENT, FIELDS, PARTNER, PRACTICE, REASON, instance } from "./helpers.ts";

test("connect: a client-credentials token for the practice, the reasons chosen; nothing of the secret in the token", async () => {
  const t = instance();
  const r = await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Dentally: Leeds Smile Dental (2 services)");
  assert.ok(!r.json.connection_token.includes(CLIENT.secret) && !r.json.connection_token.includes("standin"));
  const token = t.den.calls.find((c) => c.path === "/oauth/token")!;
  assert.deepEqual(token.body, { grant_type: "client_credentials", client_id: CLIENT.id, client_secret: CLIENT.secret, audience: "https://api.dentally.co" });
  const practice = t.den.calls.find((c) => c.path === "/practice")!;
  assert.deepEqual([practice.headers["x-practice-id"], practice.headers["dentally-api-version"]], [PRACTICE, "2026-01-01"]);
  assert.equal(t.den.calls.filter((c) => c.path === "/oauth/token").length, 1, "one token, reused");
  const s = await t.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(s.json, { ok: true, label: "Dentally: Leeds Smile Dental (2 services)", services: 2, billing: { state: "free" } });
  assert.equal(t.den.calls.filter((c) => c.path === "/oauth/token").length, 1, "the token is kept for 24 hours");
});

test("connect refuses what cannot be right before calling Dentally, and what Dentally refuses", async () => {
  const t = instance();
  const connect = (fields: Record<string, string>) => t.bizplug.call("POST", "/v1/connect", { body: { fields } });
  for (const fields of [
    {},
    { ...FIELDS, practice_id: "12345" },
    { ...FIELDS, client_secret: "" },
    { practice_id: PRACTICE, services: "Examination=20" },
    { ...FIELDS, services: "" },
    { ...FIELDS, services: "Examination" },
    { ...FIELDS, services: "Examination=150" },
    { ...FIELDS, booking_url: "http://smile.example/book" },
  ])
    assert.equal((await connect(fields as Record<string, string>)).status, 400, JSON.stringify(fields));
  assert.equal(t.den.calls.length, 0, "nothing sent to Dentally for fields that cannot be right");
  const wrong = await connect({ ...FIELDS, client_secret: "not-the-secret-000" });
  assert.deepEqual([wrong.status, wrong.json.error.message.startsWith("Dentally refused these credentials")], [400, true]);
  const other = await connect({ ...FIELDS, practice_id: "11111111-2222-4333-8444-555555555555" });
  assert.equal(other.status, 400, "a practice not granted to these credentials (403)");
  assert.match((await connect({ ...FIELDS, services: "Examination=20, Root canal=60" })).json.error.message, /not an active appointment reason/);
  assert.match((await connect({ ...FIELDS, services: "Old check=20" })).json.error.message, /not an active appointment reason/, "inactive");
  assert.match((await connect({ ...FIELDS, site: "Harrogate" })).json.error.message, /site/);
  assert.match((await connect({ ...FIELDS, practitioners: "Dr York" })).json.error.message, /practitioner/, "another site's");
  assert.equal((await t.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
});

test("connect by name or id, any site, chosen practitioners; with the deployment's partner credentials, the practice id alone", async () => {
  const t = instance({ env: { DENTALLY_CLIENT_ID: PARTNER.id, DENTALLY_CLIENT_SECRET: PARTNER.secret } });
  const token = await t.connect({ client_id: "", client_secret: "", services: `${REASON.emergency}=15, scale AND polish=30`, site: "", practitioners: "Sam Lee" });
  assert.equal(t.den.calls.find((c) => c.path === "/oauth/token")!.body.client_id, PARTNER.id);
  const services = (await t.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services.map((s: { name: string; duration_minutes: number }) => [s.name, s.duration_minutes]), [["Emergency", 15], ["Scale and polish", 30]]);
  assert.deepEqual((await t.bizplug.call("GET", "/v1/staff", { token })).json.staff.map((s: { name: string }) => s.name), ["Sam Lee"]);
  const without = instance();
  assert.match((await without.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, client_id: "", client_secret: "" } } })).json.error.message, /no Dentally partner credentials/);
});

test("credentials Dentally stops accepting ask for a reconnect; an access token that ended early is renewed once; a disconnected token never opens again", async () => {
  const t = instance();
  const token = await t.connect();
  t.den.state.tokens.clear();
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 200, "401: a new access token, then the call again");
  assert.equal(t.den.calls.filter((c) => c.path === "/oauth/token").length, 2);
  t.den.state.tokens.clear();
  t.den.state.clients.clear();
  const r = await t.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  t.den.state.clients.set(CLIENT.id, CLIENT.secret);
  t.den.state.granted.clear();
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401, "the practice's access withdrawn (403)");
  assert.equal((await t.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await t.bizplug.call("GET", "/v1/status", { token })).status, 401);
});
