/** Connecting an Airtable base: the token and the base checked, the convention resolved against the schema, sealed; signatures; status. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { readOverrides, resolve, literal } from "../src/convention.ts";
import { BASE_ID, FIELDS, OTHER_BASE, TOKEN, base, fakeAirtable, makeApp } from "./helpers.ts";

test("connect: token and base checked, the mapping sealed into the token, the token never answered", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Airtable: Harbour Chamber CRM (directory on)");
  assert.match(r.json.connection_token, /^air_/);
  assert.ok(!r.text.includes(TOKEN));
  assert.deepEqual(app.airtable.calls.map((c) => `${c.method} ${c.path}`), ["GET /v0/meta/bases", `GET /v0/meta/bases/${BASE_ID}/tables`]);
  assert.equal(app.airtable.calls[0].token, TOKEN, "sent as Authorization: Bearer");
  const named = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, organization_name: "Harbour Chamber of Commerce" } } });
  assert.equal(named.json.label, "Airtable: Harbour Chamber of Commerce (directory on)");
});

test("connect: refused for a wrong token, a malformed or foreign base, a missing table or field, a bad override", async () => {
  const app = makeApp();
  const no = async (fields: Record<string, string>, message?: RegExp) => {
    const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    assert.equal(r.status, 400, `${JSON.stringify(fields)}: ${r.text}`);
    if (message) assert.match(r.json.error.message, message);
  };
  await no({ token: "" }, /personal access token/);
  await no({ token: "pat wrong" });
  await no({ token: "patUnknown" }, /refused this personal access token/);
  await no({ base_id: "app123" }, /base_id/);
  await no({ base_id: "appNotGivenToTok1" }, /cannot open that base/);
  await no({ base_id: OTHER_BASE }, /No table is called "Members"/);
  await no({ field_names: "members_table = People" }, /No table is called "People"/);
  await no({ field_names: "number = Membership no" }, /no field is called "Membership no"/);
  await no({ field_names: "colour = Red" }, /not "key = Name"/);
  await no({ website: "http://harbourchamber.example" }, /https/);
  await no({ currency: "riyal" }, /three-letter/);
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
  assert.equal((await app.stranger.call("POST", "/v1/connect", { body: { fields: FIELDS } })).status, 401);
});

test("convention: defaults, overrides by key, the directory only with a checkbox opt-in, requests only with their table", () => {
  const tables = base().tables.map(({ records: _r, ...t }) => t);
  const names = { members: "Members", levels: "Levels", requests: "Requests" };
  const m = resolve(tables, names, {});
  assert.equal(m.members, "tblMembers0000001");
  assert.equal(m.requests, "tblRequests000001");
  assert.equal(m.fields.listed, "List in directory");
  assert.equal(m.fields.public_email, "Public email");
  assert.equal(m.fields.request_level, "Level");
  // Overriding: the directory name taken from another field; case does not matter.
  assert.equal(resolve(tables, names, readOverrides("company = about\n").fields).fields.company, "About");
  // An opt-in that is not a checkbox is refused; without one there is no directory at all.
  assert.throws(() => resolve(tables, names, { listed: "Company" }), /checkbox/);
  const noOptIn = tables.map((t) => (t.name === "Members" ? { ...t, fields: t.fields.filter((x) => x.name !== "List in directory") } : t));
  const r = resolve(noOptIn, names, {});
  assert.equal(r.fields.listed, undefined);
  assert.equal(r.fields.company, undefined, "no directory field is kept without the opt-in");
  // Without a Requests table (or its Request ID), no requests.
  const noReq = resolve(tables.filter((t) => t.name !== "Requests"), names, {});
  assert.equal(noReq.requests, undefined);
  assert.equal(noReq.fields.request_status, undefined);
  // A field that holds record ids cannot be the level's name.
  const linked = tables.map((t) => (t.name === "Members" ? { ...t, fields: t.fields.map((x) => (x.name === "Level" ? { ...x, type: "multipleRecordLinks" } : x)) } : t));
  assert.throws(() => resolve(linked, names, {}), /record ids/);
  assert.deepEqual(readOverrides("number = No.; email=E-mail"), { tables: {}, fields: { number: "No.", email: "E-mail" } });
  assert.deepEqual(readOverrides("members_table = People\nlevels_table = None; requests_table=Enquiries"), { tables: { members: "People", levels: "None", requests: "Enquiries" }, fields: {} });
});

test("formula literals: refused, never escaped, when a value could break out of the string", () => {
  assert.equal(literal("1001"), '"1001"');
  assert.throws(() => literal('1" & TRUE() & "'));
  assert.throws(() => literal("a\\b"));
  assert.throws(() => literal("a\nb"));
});

test("status: the token checked again; a revoked token is 401 and asks to connect again; disconnecting ends the token", async () => {
  const app = makeApp();
  const token = await app.connect();
  const s = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(s.json, { ok: true, label: "Airtable: Harbour Chamber CRM (directory on)", billing: { state: "free" } });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token, signature: false })).status, 401);
  assert.equal((await app.stranger.call("GET", "/v1/status", { token })).status, 401);
  const other = makeApp();
  const t2 = await other.connect();
  other.airtable.tokens.delete(TOKEN);
  const revoked = await other.bizplug.call("GET", "/v1/organization", { token: t2 });
  assert.equal(revoked.status, 401);
  assert.match(revoked.json.error.message, /connect again/);
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
});

test("organization: levels from the Levels table, dues exact in minor units or null, what can be asked for", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/organization", { token: await app.connect() });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, {
    name: "Harbour Chamber CRM",
    website: "https://harbourchamber.example/",
    timezone: null,
    currency: "QAR",
    levels: [
      { id: "rec00000000000101", name: "Corporate", description: "50 staff or more.", dues: { amount: 450000, currency: "QAR", period: "Yearly" }, open_to_applications: false },
      { id: "rec00000000000102", name: "Small business", description: "Up to 49 staff.", dues: { amount: 180050, currency: "QAR", period: "Yearly" }, open_to_applications: true },
      { id: "rec00000000000103", name: "Odd", dues: null, open_to_applications: true },
    ],
    request_kinds: [{ id: "membership_application", label: "Membership application", needs_level: true }, { id: "enquiry", label: "Enquiry", needs_level: false }],
    lookup: { reference_label: "Member number", verifiers: ["email"] },
    directory: true,
    events: false,
    payments: "The organization invoices dues itself; nothing is paid through BizPlug.",
  });
  // No currency given: no dues at all, never a guess from Airtable's currency symbol.
  const none = makeApp();
  const t = await none.connect({ currency: "" });
  assert.ok((await none.bizplug.call("GET", "/v1/organization", { token: t })).json.levels.every((l: { dues: unknown }) => l.dues === null));
  assert.equal((await app.bizplug.call("GET", "/v1/events", { token: await app.connect() })).status, 404);
});

test("upstream: Airtable's rate limit and errors are 503, never a guess", async () => {
  let limited = false;
  const app = makeApp({ airtable: fakeAirtable({ on: (c) => (limited && c.path.includes("listRecords") ? new Response(JSON.stringify({ error: { type: "RATE_LIMIT_REACHED", message: "Rate limit exceeded" } }), { status: 429 }) : undefined) }) });
  const token = await app.connect();
  limited = true;
  const r = await app.bizplug.call("GET", "/v1/organization", { token });
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
});

test("config: Airtable's address by default, https only", () => {
  const env = makeApp().env;
  assert.equal(loadConfig(env).api, "https://api.airtable.com");
  assert.throws(() => loadConfig({ ...env, AIRTABLE_API_BASE: "http://api.airtable.com" }), /https/);
});
