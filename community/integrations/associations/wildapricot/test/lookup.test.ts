/** Looking up a membership: the member ID and the email on record, status-level answers, and no way to test a reference. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_FOUND } from "../../../kit/src/index.ts";
import { instance } from "./helpers.ts";

test("lookup: the right member ID and email give the membership's state, level and renewal date, nothing else", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "  OPS@Acme.Example " } } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { found: true, kind: "membership", reference: "1001", state: "active", level: "Corporate", renewal_due: "2027-06-30" });
  for (const secret of ["Acme", "Omar", "QAR 50M", "Paid by bank", "+974"]) assert.ok(!r.text.includes(secret), `a lookup never shows "${secret}"`);
  const dds = await a.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "1002", verifier: { email: "hello@dds.example" } } });
  assert.deepEqual(dds.json, { found: true, kind: "membership", reference: "1002", state: "pending_renewal", level: "Small business" });
  const pat = await a.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "1007", verifier: { email: "pat@prospect.example" } } });
  assert.deepEqual(pat.json, { found: true, kind: "membership", reference: "1007", state: "none" });
});

test("lookup: an unknown ID, a wrong email, an archived contact and a malformed reference all answer the same", async () => {
  const a = instance();
  const token = await a.connect();
  const ask = (reference: string, email: string) => a.bizplug.call("POST", "/v1/lookup", { token, body: { reference, verifier: { email } } });
  const answers = [await ask("1001", "someone@else.example"), await ask("999999", "ops@acme.example"), await ask("1005", "a@archived.example"), await ask("M-1001", "ops@acme.example")];
  for (const r of answers) {
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, NOT_FOUND);
    assert.equal(r.text, answers[0].text, "byte for byte the same answer");
  }
  // Wild Apricot failing to find the contact (404) is not a different answer either.
  assert.ok(a.wa.apiCalls().some((c) => c.path === "/accounts/42/contacts/999999"));
});

test("lookup: the verifier is required; a reference and verifier are read as track/1 defines them", async () => {
  const a = instance();
  const token = await a.connect();
  const bad = async (body: unknown, why: RegExp) => {
    const r = await a.bizplug.call("POST", "/v1/lookup", { token, body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error.message, why);
  };
  await bad({ reference: "1001" }, /verifier is required/);
  await bad({ reference: "1001", verifier: { email: "not-an-email" } }, /verifier.email/);
  await bad({ reference: "1001", verifier: { postal_code: "12345" } }, /verifier must give email/);
  await bad({ reference: "1001", verifier: { password: "x" } }, /not a verifier/);
  await bad({ reference: "", verifier: { email: "a@b.example" } }, /reference/);
  assert.equal(a.wa.apiCalls().filter((c) => c.path.includes("/contacts/")).length, 0, "nothing asked of Wild Apricot");
});

test("lookup: five tries of one reference per 15 minutes, counted whatever the answer; then the same not-found, without asking Wild Apricot", async () => {
  const a = instance();
  const token = await a.connect();
  const ask = (email: string, reference = "1001") => a.bizplug.call("POST", "/v1/lookup", { token, body: { reference, verifier: { email } } });
  for (let i = 0; i < 4; i++) assert.deepEqual((await ask(`guess${i}@x.example`)).json, NOT_FOUND);
  assert.equal((await ask("ops@acme.example")).json.found, true, "the fifth try still answers");
  const before = a.wa.apiCalls().length;
  assert.deepEqual((await ask("ops@acme.example")).json, NOT_FOUND, "the sixth does not, even with the right email");
  assert.equal(a.wa.apiCalls().length, before, "Wild Apricot was not asked");
  // Another reference has its own count; after the window the reference may be tried again.
  assert.equal((await ask("hello@dds.example", "1002")).json.found, true);
  a.time.advance(15 * 60_000 + 1);
  assert.equal((await ask("ops@acme.example")).json.found, true);
});
