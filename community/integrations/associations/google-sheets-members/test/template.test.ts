/** The ready-made spreadsheet, and what the check page adds to one of the organization's own when asked. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FIELDS, TABS, fieldsOf, type TabKey } from "../src/convention.ts";
import { book, grid } from "./google.ts";
import { SHEET_ID, chamber, col, makeApp, request, tabOf, words, type App } from "./helpers.ts";

/** Asks for a ready-made spreadsheet: ends on the check page. */
async function make(app: App, form: Record<string, string> = { name: "Gulf Rowing Club", zone: "Asia/Qatar" }) {
  const s = await app.start();
  const out = await s.b.go(`/connect/google?${new URLSearchParams({ attempt: s.attempt, use: "new", ...form })}`);
  if (!out.location) return { ...s, out, check: out, made: undefined };
  const check = await s.b.go(app.google.authorize(out.location));
  return { ...s, out, check, made: [...app.google.books.values()].find((b) => b.id.startsWith("made-by")) };
}

test("a ready-made spreadsheet: the four tabs, every column explained, boxes and lists where they belong, nobody in it", async () => {
  const app = makeApp();
  const { check, made, out } = await make(app);
  assert.equal(new URL(out.location!).searchParams.get("trigger_onepick"), null, "nothing to pick");
  assert.equal(check.status, 200, words(check.text));
  assert.equal(made!.title, "Gulf Rowing Club");
  assert.equal(made!.timeZone, "Asia/Qatar");
  assert.deepEqual(made!.grids.map((g) => g.title), Object.values(TABS));
  for (const [key, title] of Object.entries(TABS)) {
    const g = tabOf(made!, title);
    const fields = fieldsOf(key as TabKey);
    assert.deepEqual(g.rows[0], fields.map((f) => f.name));
    assert.equal(g.rows.length, 1, "no made-up members");
    assert.equal(g.frozen, 1);
    fields.forEach((f, i) => {
      assert.equal(g.meta.get(`0,${i}`)?.note, f.help, f.key);
      // At Google's usual 100 pixels "Open to applications" and a date with its time were cut off.
      assert.ok(g.widths[i] >= f.name.length * 7 + 16 && g.widths[i] >= (f.kind === "time" ? 120 : 100), `${f.key} is ${g.widths[i]} wide`);
      const below = g.meta.get(`1,${i}`);
      if (f.kind === "tick") assert.equal(below?.dataValidation.condition.type, "BOOLEAN", f.key);
      if (f.kind === "choice") assert.deepEqual(below?.dataValidation.condition.values.map((v: { userEnteredValue: string }) => v.userEnteredValue), f.words);
      // A phone number and a member number keep their zeros and their plus sign.
      if (["number", "public_phone"].includes(f.key)) assert.equal(below?.userEnteredFormat.numberFormat.type, "TEXT");
    });
  }
  assert.match(check.text, new RegExp(`https://docs\\.google\\.com/spreadsheets/d/${made!.id}/edit`));
});

test("the ready-made spreadsheet connects as it is, and works once it is filled in", async () => {
  const app = makeApp();
  const { b, attempt, made, state } = await make(app);
  const done = await b.go(`/connect/finish?attempt=${attempt}&currency=QAR`);
  assert.equal(done.status, 302, words(done.text));
  const token = (await app.bizplug.call("POST", "/v1/connect/token", { body: { code: new URL(done.location!).searchParams.get("code"), state } })).json.connection_token;
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).json.label, "Google Sheets: Gulf Rowing Club (directory, events, requests)");
  assert.equal((await app.bizplug.call("GET", "/v1/directory", { token })).json.total, 0);
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request() })).status, 200);
  const g = tabOf(made!, "Members");
  const at = (h: string) => g.rows[0].indexOf(h);
  g.rows.push(g.rows[0].map(() => null));
  Object.entries({ "Member number": "0007", Email: "cox@rowing.example", Status: "Active", Company: "Dhow Rowers", "List in directory": true }).forEach(([h, v]) => (g.rows[1][at(h)] = v));
  app.time.advance(6 * 60_000);
  assert.equal((await app.bizplug.call("GET", "/v1/directory", { token })).json.listings[0].name, "Dhow Rowers");
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "0007", verifier: { email: "cox@rowing.example" } } })).json.state, "active");
});

test("a ready-made spreadsheet needs a name and a time zone, asked before Google", async () => {
  const app = makeApp();
  for (const [form, says] of [[{ name: "", zone: "Asia/Qatar" }, /name/], [{ name: "Club", zone: "" }, /time zone/], [{ name: "Club", zone: "Mars/Olympus" }, /time zone/]] as const) {
    const { out } = await make(app, form);
    assert.equal(out.status, 400);
    assert.match(words(out.text), says);
  }
  assert.equal(app.google.calls.length, 0);
});

test("one spreadsheet per sign-in, also when filling it in did not work the first time", async () => {
  const app = makeApp();
  app.google.state.on = (c) => (c.path.endsWith(":batchUpdate") ? Response.json({ error: { code: 500 } }, { status: 500 }) : undefined);
  const { b, attempt, check } = await make(app);
  app.google.state.on = undefined;
  assert.match(words(check.text), /Add it for me|Try again/);
  const added = await b.go(`/connect/add?attempt=${attempt}&part=all`);
  assert.equal(added.status, 200, words(added.text));
  assert.equal([...app.google.books.keys()].filter((id) => id.startsWith("made-by")).length, 1);
  assert.equal((await b.go(`/connect/finish?attempt=${attempt}`)).status, 302);
});

test("Add it for me: the missing tab is added beside the organization's own, which stay as they were", async () => {
  const sheet = chamber();
  sheet.grids = sheet.grids.filter((g) => !["Events", "Requests"].includes(g.title));
  const before = JSON.stringify(sheet.grids.map((g) => [g.id, g.title, g.rows]));
  const app = makeApp({ sheet });
  const s = await app.pick();
  assert.match(words(s.check.text), /There is no "Requests" tab/);
  const page = await s.b.go(`/connect/add?attempt=${s.attempt}&part=requests&currency=QAR`);
  assert.equal(page.status, 200);
  assert.ok(!page.path.includes("/connect/add"), "opened again, the page adds nothing");
  assert.match(page.text, /name="currency"[^>]*value="QAR"/, "what was filled in is still there");
  assert.deepEqual(tabOf(sheet, "Requests").rows[0], fieldsOf("requests").map((f) => f.name));
  assert.equal(JSON.stringify(sheet.grids.slice(0, 3).map((g) => [g.id, g.title, g.rows])), before);
  assert.ok(!sheet.grids.some((g) => g.title === "Events"), "only what was asked");
  // Asked twice (a double click): still one.
  await s.b.go(`/connect/add?attempt=${s.attempt}&part=requests`);
  assert.equal(sheet.grids.filter((g) => g.title === "Requests").length, 1);
});

test("Add it for me: the box for the directory goes to the right of the last column, over nothing", async () => {
  const sheet = book(SHEET_ID, "Small club", [grid("Members", [["Member number", "Email", "Status", "Company"], [1, "a@b.example", "Active", "Acme"]], { columnCount: 4 })]);
  const app = makeApp({ sheet });
  const s = await app.pick();
  const page = await s.b.go(`/connect/add?attempt=${s.attempt}&part=directory`);
  assert.equal(page.status, 200, words(page.text));
  const g = tabOf(sheet, "Members");
  assert.deepEqual(g.rows, [["Member number", "Email", "Status", "Company", "List in directory"], [1, "a@b.example", "Active", "Acme"]]);
  assert.equal(g.meta.get("1,4")?.dataValidation.condition.type, "BOOLEAN");
  assert.match(words(page.text), /nobody/i, "nobody is listed until a box is ticked");
});

test("Add it for me: a members' tab nobody has pointed out yet is not doubled", async () => {
  const sheet = book(SHEET_ID, "Club", [grid("Leden", [["Nr", "Naam"], [1, "Acme"]]), grid("Kas", [["Post"]])]);
  const app = makeApp({ sheet });
  const s = await app.pick();
  const page = await s.b.go(`/connect/add?attempt=${s.attempt}&part=directory`);
  assert.match(words(page.text), /Pick the tab your members are in/);
  assert.deepEqual(sheet.grids.map((g) => g.title), ["Leden", "Kas"]);
});

test("Add it for me: a column without a heading keeps what is in it", async () => {
  const sheet = book(SHEET_ID, "Small club", [grid("Members", [["Member number", "Email", "Status", "Company"], [1, "a@b.example", "Active", "Acme", "paid in cash"]])]);
  const app = makeApp({ sheet });
  const s = await app.pick();
  await s.b.go(`/connect/add?attempt=${s.attempt}&part=directory`);
  assert.deepEqual(tabOf(sheet, "Members").rows, [["Member number", "Email", "Status", "Company", "List in directory"], [1, "a@b.example", "Active", "Acme", null, "paid in cash"]]);
});

test("Add it for me: an Events tab without its Public box gets the box, not a second tab", async () => {
  const sheet = chamber();
  tabOf(sheet, "Events").rows.forEach((r) => r.splice(4, 1));
  const app = makeApp({ sheet });
  const s = await app.pick();
  const page = await s.b.go(`/connect/add?attempt=${s.attempt}&part=events`);
  assert.equal(page.status, 200, words(page.text));
  assert.equal(sheet.grids.filter((g) => g.title === "Events").length, 1);
  assert.deepEqual(tabOf(sheet, "Events").rows[0], ["Name", "Starts", "Ends", "Location", "Registration open", "Budget", "Public"]);
});

test("Add it for me, in a spreadsheet this person may only read: said, and nothing breaks", async () => {
  const sheet = chamber();
  sheet.grids = sheet.grids.filter((g) => g.title !== "Requests");
  const app = makeApp({ sheet });
  app.google.state.viewOnly = true;
  const s = await app.pick();
  const page = await s.b.go(`/connect/add?attempt=${s.attempt}&part=requests`);
  assert.equal(page.status, 400);
  assert.match(words(page.text), /edit/);
  assert.equal((await s.b.go(`/connect/finish?attempt=${s.attempt}`)).status, 302, "the rest still connects");
  assert.ok(FIELDS.length > 30 && col("Email") > 0);
});
