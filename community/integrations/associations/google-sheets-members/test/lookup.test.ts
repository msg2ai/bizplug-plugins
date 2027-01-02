/** Look-ups: by the member number and the email on record, status only, every miss the same in what is said and what is asked. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_FOUND } from "../../../kit/src/index.ts";
import { col, makeApp, member, tabOf, type App } from "./helpers.ts";

const ask = (app: App, token: string, reference: string, email: string) => app.bizplug.call("POST", "/v1/lookup", { token, body: { reference, verifier: { email } } });
const MISS = JSON.stringify(NOT_FOUND);

test("lookup: state, level and renewal date, nothing else", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.deepEqual((await ask(app, token, "1001", " OPS@acme.example ")).json, { found: true, kind: "membership", reference: "1001", state: "active", level: "Corporate", renewal_due: "2027-06-30" });
  assert.deepEqual((await ask(app, token, "1002", "hello@dune.example")).json, { found: true, kind: "membership", reference: "1002", state: "lapsed", level: "Small business", renewal_due: "2026-12-31" });
  // The number as the member has it on paper: the cell holds 42 and shows 00042.
  assert.deepEqual((await ask(app, token, "00042", "desk@bayside.example")).json, { found: true, kind: "membership", reference: "00042", state: "pending_renewal" });
});

test("lookup: of everybody only the member numbers are read, of one member only what is answered and checked", async () => {
  const app = makeApp();
  const token = await app.connect();
  await ask(app, token, "1001", "ops@acme.example");
  const cell = (h: string, row: string) => `'Members'!${String.fromCharCode(65 + col(h))}${row}`;
  assert.deepEqual(app.google.ranges().filter((r) => !/!1:1$/.test(r)), [`${cell("Member number", "1")}:C`, ...["Member number", "Email", "Status", "Level", "Renewal due"].map((h) => cell(h, "2"))]);
});

test("lookup: an unknown number, a wrong email and too many tries: one answer, byte for byte, after the same questions to Google", async () => {
  const app = makeApp();
  const token = await app.connect();
  await app.bizplug.call("GET", "/v1/status", { token });
  const asked = async (reference: string, email: string) => {
    app.google.calls.length = 0;
    const r = await ask(app, token, reference, email);
    return { text: r.text, calls: app.google.calls.map((c) => [c.method, c.path, c.query.getAll("ranges").length, c.query.get("fields")]) };
  };
  const right = await asked("1001", "ops@acme.example");
  const wrong = await asked("1001", "guess@else.example");
  const unknown = await asked("9999", "ops@acme.example");
  assert.equal(wrong.text, MISS);
  assert.equal(unknown.text, MISS);
  assert.equal(right.calls.length, 2);
  // How long the answer takes says nothing about whether a number exists.
  assert.deepEqual(wrong.calls, right.calls);
  assert.deepEqual(unknown.calls, right.calls);
  for (let i = 0; i < 3; i++) await asked("1001", "guess@else.example");
  const sixth = await asked("1001", "ops@acme.example");
  assert.equal(sixth.text, MISS);
  assert.deepEqual(sixth.calls, [], "refused before Google is asked");
});

test("lookup: two members with one number match nobody; an empty email matches nobody; a broken formula is not an email", async () => {
  const app = makeApp();
  const rows = tabOf(app.sheet, "Members").rows;
  rows.push(member({ "Member number": "1001", Email: "ops@acme.example", Status: "Active" }), member({ "Member number": "2001", Status: "Active" }), member({ "Member number": "2002", Email: "#N/A", Status: "Active" }));
  const token = await app.connect();
  assert.equal((await ask(app, token, "1001", "ops@acme.example")).text, MISS);
  assert.equal((await ask(app, token, "2001", "a@b.example")).text, MISS);
  assert.equal((await ask(app, token, "2002", "n@a.example")).text, MISS);
});

test("lookup: rows sorted between the two reads never answer about another member", async () => {
  const app = makeApp();
  const token = await app.connect();
  const g = tabOf(app.sheet, "Members");
  // Somebody sorts the list just as Acme's row is about to be read: Hidden Holdings stands there now.
  app.google.state.on = (c) => {
    if (!c.query.get("fields")?.includes("effectiveValue")) return;
    app.google.state.on = undefined;
    [g.rows[1], g.rows[3]] = [g.rows[3], g.rows[1]];
  };
  assert.deepEqual((await ask(app, token, "1001", "ops@acme.example")).json, { found: true, kind: "membership", reference: "1001", state: "active", level: "Corporate", renewal_due: "2027-06-30" });
});

test("lookup: the organization's own status words, and a membership told from its renewal date", async () => {
  const app = makeApp();
  const g = tabOf(app.sheet, "Members");
  g.rows[1][col("Status")] = "معلق";
  const token = await app.connect({ "w:معلق": "active" });
  assert.equal((await ask(app, token, "1001", "ops@acme.example")).json.state, "active");
  const dates = makeApp();
  tabOf(dates.sheet, "Members").rows[0][col("Status")] = "Remarks";
  const t = await dates.connect();
  assert.equal((await ask(dates, t, "1001", "ops@acme.example")).json.state, "active");
  assert.equal((await ask(dates, t, "1002", "hello@dune.example")).json.state, "lapsed");
  assert.equal((await ask(dates, t, "1005", "s@suspended.example")).json.state, "none", "no date: nothing is claimed");
});

test("lookup: a number typed in Arabic digits, or shown with a thousands comma, is the number the member has", async () => {
  const app = makeApp();
  const rows = tabOf(app.sheet, "Members").rows;
  rows.push(member({ "Member number": "٢٠٥٠", Email: "a@arabic.example", Status: "Active" }), member({ "Member number": { v: 12345, shown: "12,345" }, Email: "c@comma.example", Status: "Active" }));
  const token = await app.connect();
  assert.equal((await ask(app, token, "2050", "a@arabic.example")).json.found, true);
  assert.equal((await ask(app, token, "12345", "c@comma.example")).json.found, true);
});

test("lookup: headings in the organization's words, numbers with letters, and what is not a reference", async () => {
  const app = makeApp();
  const g = tabOf(app.sheet, "Members");
  g.title = "Our people";
  g.rows[0][col("Member number")] = "Membership no.";
  g.rows[0][col("Email")] = "E-mail address";
  g.rows.push(member({ "Member number": " hc-2027/17 ", Email: "new@member.example", Status: "Active" }));
  const token = await app.connect();
  assert.equal((await ask(app, token, "HC-2027/17", "new@member.example")).json.found, true);
  assert.equal((await app.bizplug.call("GET", "/v1/organization", { token })).json.lookup.reference_label, "Membership no.");
  assert.equal((await ask(app, token, "=1+1", "a@b.example")).status, 400);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { last_name: "Khan" } } })).status, 400);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "a@b.example" } }, signature: false })).status, 401);
});
