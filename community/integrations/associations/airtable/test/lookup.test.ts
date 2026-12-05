/** Look-ups: by Member number and the email on record, status-level only, every miss the same, limited. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_FOUND } from "../../../kit/src/index.ts";
import { makeApp } from "./helpers.ts";

const ask = (reference: string, email: string) => ({ body: { reference, verifier: { email } } });

test("lookup: state, level and renewal date; nothing else", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1001", " OPS@acme.example ") });
  assert.deepEqual(r.json, { found: true, kind: "membership", reference: "1001", state: "active", level: "Corporate", renewal_due: "2027-06-30" });
  assert.deepEqual((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1002", "hello@dune.example") })).json, { found: true, kind: "membership", reference: "1002", state: "lapsed", level: "Small business" });
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1004", "desk@bayside.example") })).json.state, "pending_renewal");
  const call = app.airtable.to("listRecords").at(-1)!;
  assert.equal(call.body.filterByFormula, 'TRIM(({Member number}&""))="1004"');
  assert.deepEqual(call.body.fields.sort(), ["Email", "Level", "Member number", "Renewal due", "Status"]);
});

test("lookup: an unknown number, a wrong email and too many tries answer the same, byte for byte", async () => {
  const app = makeApp();
  const token = await app.connect();
  const same = JSON.stringify(NOT_FOUND);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("9999", "ops@acme.example") })).text, same);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1001", "guess@else.example") })).text, same);
  for (let i = 0; i < 4; i++) await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1001", "guess@else.example") });
  // The sixth try of that reference: refused before Airtable is asked, even with the right email.
  const before = app.airtable.calls.length;
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1001", "ops@acme.example") })).text, same);
  assert.equal(app.airtable.calls.length, before);
  // A reference that could break out of the formula is refused by track/1's own rule.
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask('1" & TRUE() & "', "x@y.example") })).status, 400);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1001", "ops@acme.example"), signature: false })).status, 401);
});

test("lookup: two members with one number match nobody", async () => {
  const app = makeApp();
  app.airtable.data.tables[0].records.push({ id: "rec00000000000099", createdTime: "2026-01-10T09:00:00.000Z", fields: { "Member number": "1001", Email: "ops@acme.example", Status: "Active" } });
  const token = await app.connect();
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...ask("1001", "ops@acme.example") })).text, JSON.stringify(NOT_FOUND));
});
