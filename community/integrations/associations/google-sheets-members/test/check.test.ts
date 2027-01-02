/** The check page: what an organization is told about its own spreadsheet before it connects it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, type Report } from "../src/check.ts";
import { resolve, type Choices } from "../src/convention.ts";
import { book, grid, serial, type Cell } from "./google.ts";
import { MEMBER_HEADINGS, SHEET_ID, chamber, col, makeApp, member, tabOf, words, type App } from "./helpers.ts";

const TODAY = "2027-03-01";
/** The report for a spreadsheet, without Google: the cells as the Sheets API would give them. */
function report(edit: (b: ReturnType<typeof chamber>) => void = () => undefined, o: { choices?: Choices; words?: Record<string, string>; currency?: string } = {}): Report {
  const b = chamber();
  edit(b);
  const tabs = b.grids.map((g) => ({ id: g.id, title: g.title, headings: g.rows[0].map((c) => String(c ?? "")) }));
  const found = resolve(tabs, o.choices ?? {});
  const value = (c: Cell | undefined, shown: boolean) => (c && typeof c === "object" ? (shown ? c.shown : c.v) : (c ?? undefined));
  const read = (shown: boolean) => ({
    zone: b.timeZone,
    rows: Math.max(...b.grids.map((g) => g.rows.length)),
    has: (key: string) => (found.map.heads as Record<string, string>)[key] !== undefined,
    at: (key: string, row: number) => {
      const tab = b.grids.find((g) => g.id === found.map.tabs[key.startsWith("level_") ? "levels" : key.startsWith("event_") ? "events" : key.startsWith("request_") ? "requests" : "members"]);
      const at = tab?.rows[0].findIndex((h) => h === (found.map.heads as Record<string, string>)[key]) ?? -1;
      return at < 0 ? undefined : value(tab!.rows[row]?.[at], shown);
    },
  });
  return inspect({ title: b.title, zone: b.timeZone, tabs }, found, read(false), read(true), { words: o.words ?? {}, today: TODAY, now: Date.parse("2027-03-01T12:00:00Z"), currency: o.currency ?? "QAR" });
}
const says = (r: Report, pattern: RegExp) => r.findings.filter((f) => pattern.test(f.text));
const rows = (b: ReturnType<typeof chamber>, title = "Members") => tabOf(b, title).rows;

test("a good spreadsheet: every part on, nothing to put right but what is really odd", () => {
  const r = report();
  assert.deepEqual(r.parts.map((p) => [p.key, p.on]), [["lookup", true], ["directory", true], ["events", true], ["requests", true]]);
  assert.match(r.parts[0].says, /5 members/);
  assert.match(r.parts[1].says, /2 members/);
  assert.match(r.parts[2].says, /3 coming up/);
  assert.deepEqual(r.findings.filter((f) => f.weight === "fix").map((f) => f.text), [`Dues of 10.005 cannot be shown exactly in QAR ("Odd", row 4 of "Levels"): the level is shown without them.`]);
});

test("each column of the members' tab is public, for look-ups, or never read, and the page says which", () => {
  const r = report();
  const use = Object.fromEntries(r.columns.map((c) => [c.heading, c.use]));
  assert.deepEqual(r.columns.map((c) => c.letter), MEMBER_HEADINGS.map((_, i) => String.fromCharCode(65 + i)));
  for (const h of ["Company", "Category", "About", "Website", "Public email", "Public phone"]) assert.equal(use[h], "public", h);
  for (const h of ["Member number", "Email", "Status", "Level", "Renewal due"]) assert.equal(use[h], "lookup", h);
  assert.equal(use["List in directory"], "choice");
  for (const h of ["Joined", "Home address", "Notes"]) assert.equal(use[h], "never", h);
  assert.deepEqual(r.otherTabs, ["Budget 2027"]);
});

test("problems are named with their rows, as the spreadsheet numbers them", () => {
  const r = report((b) => {
    rows(b).push(
      member({ "Member number": 1001, Email: "twin@acme.example", Status: "Active" }),
      member({ "Member number": 1007, Status: "Active" }),
      member({ "Member number": 1008, Email: "one@a.example, two@a.example", Status: "Active" }),
      member({ Email: "nonumber@a.example", Status: "Active" }),
      member({ "Member number": "عضو ١", Email: "x@a.example", Status: "Active" }),
      member({ "Member number": 1010, Email: "d@a.example", Status: "Active", "Renewal due": "30/06/2027" }),
    );
  });
  assert.match(says(r, /same member number/)[0].text, /1001 .*rows 2 and 7/);
  assert.match(says(r, /no email/)[0].text, /row 8/);
  assert.match(says(r, /one email address/)[0].text, /row 9/);
  assert.match(says(r, /no member number/)[0].text, /row 10/);
  assert.match(says(r, /letters A to Z/)[0].text, /row 11/);
  assert.match(says(r, /not a date/)[0].text, /row 12/);
  assert.match(says(r, /not a date/)[0].text, /Format/);
});

test("many rows are counted, not all listed", () => {
  const r = report((b) => {
    for (let i = 0; i < 40; i++) rows(b).push(member({ "Member number": 7000 + i, Status: "Active" }));
  });
  assert.match(says(r, /no email/)[0].text, /rows 7, 8, 9, 10, 11 and 35 more/);
});

test("yes typed as a word lists nobody, and the page says how to turn it into a box", () => {
  const r = report((b) => {
    rows(b).slice(1).forEach((row) => (row[col("List in directory")] = "Yes"));
  });
  assert.match(says(r, /ticked box/)[0].text, /rows 2, 3, 4, 5 and 6/);
  assert.match(says(r, /ticked box/)[0].text, /Insert, Checkbox/);
  assert.match(r.parts[1].says, /[Nn]obody/);
});

test("ticked, but not shown: without a name, or with a membership that is not running", () => {
  const r = report((b) => rows(b).push(member({ "Member number": 1007, Email: "a@b.example", Status: "Active", "List in directory": true })));
  assert.match(says(r, /no name in "Company"/)[0].text, /row 7/);
  // Dune lapsed and Suspended Co: as it should be, said as a note.
  assert.equal(says(r, /not running/)[0].weight, "note");
  assert.match(says(r, /not running/)[0].text, /rows 3 and 6/);
});

test("a website or a public email nobody can use is left out, and said", () => {
  const r = report((b) => {
    rows(b)[1][col("Website")] = "see Facebook";
    rows(b)[4][col("Public email")] = "ask reception";
  });
  assert.match(says(r, /web address/)[0].text, /row 2/);
  assert.match(says(r, /"Public email"/)[0].text, /row 5/);
});

test("status words nobody explained are asked about, with how many members have them; explained ones are not", () => {
  const edit = (b: ReturnType<typeof chamber>) => {
    rows(b)[1][col("Status")] = "معلق";
    rows(b)[3][col("Status")] = "معلق";
    rows(b)[4][col("Status")] = "Life member";
  };
  const r = report(edit);
  assert.deepEqual(r.words, [{ word: "معلق", count: 2, means: "" }, { word: "Life member", count: 1, means: "" }]);
  const said = report(edit, { words: { "معلق": "active", "life member": "active" } });
  assert.deepEqual(said.words.map((w) => w.means), ["active", "active"], "still there, to change it");
  assert.match(said.parts[1].says, /2 members/);
});

test("dues without a currency, dues as words, a public event without a date", () => {
  const r = report((b) => {
    rows(b, "Levels")[2][2] = "QAR 1,800";
    rows(b, "Events").push(["Autumn lunch", "in October", null, null, true, true]);
  }, { currency: "" });
  assert.match(says(r, /currency/)[0].text, /Levels/);
  assert.match(says(r, /plain number/)[0].text, /row 3/);
  assert.match(says(r, /Autumn lunch|not a date/)[0].text, /row 7/);
});

test("without a Status column the page says how a membership is told", () => {
  const r = report((b) => (rows(b)[0][col("Status")] = "Remarks"));
  assert.equal(says(r, /until its "Renewal due" date/)[0].weight, "note");
  assert.match(says(r, /no renewal date/)[0].text, /rows 4, 5 and 6/);
});

test("the preview is what BizPlug will get", async () => {
  const app = makeApp();
  const preview = report().preview.map(({ id: _, ...l }) => l);
  const got = (await app.bizplug.call("GET", "/v1/directory", { token: await app.connect() })).json.listings.map(({ id: _, ...l }: { id: string }) => l);
  assert.deepEqual(preview, got);
});

// ---------- the page itself ----------

const check = async (app: App, form: Record<string, string> = {}) => {
  const s = await app.pick();
  return { ...s, page: await s.b.go(`/connect/check?${new URLSearchParams({ attempt: s.attempt, ...form })}`) };
};

test("the page: the report in words, the settings kept, no script, and the owner's text never as markup", async () => {
  const app = makeApp();
  const g = tabOf(app.sheet, "Members");
  g.rows[0][col("Notes")] = `<img src=x onerror="alert(1)">`;
  g.rows[1][col("Company")] = `Acme "&<script>alert(1)</script>`;
  g.rows.push(member({ "Member number": 1007, Status: "Active" }));
  const { page } = await check(app, { currency: "QAR", website: "https://harbourchamber.example", name: `"><script>x</script>` });
  assert.equal(page.status, 200);
  assert.ok(!/<script|<img|onerror="/i.test(page.text), "nothing of the spreadsheet or the address is markup");
  const text = words(page.text);
  assert.match(text, /Harbour Chamber/);
  assert.match(text, /no email.*row 7/);
  assert.match(text, /Bayside Law/);
  assert.match(page.text, /name="currency"[^>]*value="QAR"/);
  assert.match(page.text, /name="website"[^>]*value="https:\/\/harbourchamber\.example"/);
  for (const secret of ["ops@acme.example", "Villa 9", "Late payer"]) assert.ok(!page.text.includes(secret), secret);
});

test("the page reads no column but the ones it uses, and nothing of it is kept", async () => {
  const app = makeApp();
  await check(app);
  const never = ["Joined", "Home address", "Notes"].map((h) => `'Members'!${String.fromCharCode(65 + col(h))}`);
  assert.ok(!app.google.ranges().some((r) => never.some((n) => r.startsWith(n)) || r.startsWith("'Budget") && !r.endsWith("!1:1")));
  const kept = JSON.stringify([...(app.store as unknown as { map: Map<string, unknown> }).map.entries()]);
  assert.ok(!kept.includes("Acme"));
});

test("choosing columns on the page: a heading in another language, kept short in the address", async () => {
  const app = makeApp();
  const g = tabOf(app.sheet, "Members");
  g.rows[0][col("Company")] = "اسم الشركة كما هو مسجل في السجل التجاري";
  const { page, b, attempt } = await check(app);
  assert.match(words(page.text), /"Company"/, "says what is missing");
  const option = /<option value="([^"]+)"[^>]*>[^<]*اسم الشركة/.exec(page.text)![1];
  assert.ok(encodeURIComponent(option).length < 30, option);
  const chosen = await b.go(`/connect/check?attempt=${attempt}&col_company=${encodeURIComponent(option)}`);
  assert.match(words(chosen.text), /Acme Trading/);
  assert.match(chosen.text, new RegExp(`<option value="${option}" selected`));
  const done = await b.go(`/connect/finish?attempt=${attempt}&col_company=${encodeURIComponent(option)}`);
  assert.equal(done.status, 302);
});

test("a list with a Name column: one press adds the box, and the name is asked for right there, once", async () => {
  const sheet = book(SHEET_ID, "Club", [grid("Sheet1", [["Membership no.", "Name", "E-mail", "Status"], [1, "Acme", "a@b.example", "Active"]])]);
  const app = makeApp({ sheet });
  const { page, b, attempt } = await check(app);
  assert.equal(page.text.match(/name="col_company"/g)!.length, 1, "one question, not two that disagree");
  const directory = page.text.slice(page.text.indexOf("<dt>Directory"), page.text.indexOf("<dt>Events"));
  const name = /<option value="([^"]+)">Name</.exec(directory)![1];
  assert.ok(!/>(Membership no\.|E-mail)</.test(directory), "the two that open a look-up are not offered");
  const added = await b.go(`/connect/add?attempt=${attempt}&part=directory&col_company=${encodeURIComponent(name)}`);
  assert.match(words(added.text), /Nobody is in it yet/);
  tabOf(sheet, "Sheet1").rows[1][4] = true;
  const ready = await b.go(added.path);
  assert.match(words(ready.text), /1 member in it, for anyone to search: Acme/);
});

test("what is needed to go on is asked right under the problem, and nowhere else", async () => {
  const sheet = book(SHEET_ID, "Vereniging", [grid("Blad1", [["Nr", "Mail", "Toestand"], [1, "a@b.example", "Betaald"]]), grid("Blad2", [["x"]])]);
  const app = makeApp({ sheet });
  const { page, b, attempt } = await check(app);
  const top = (html: string) => html.slice(html.indexOf('role="alert"'), html.indexOf("What will work"));
  assert.match(top(page.text), /<select name="tab_members"/);
  assert.equal(page.text.match(/name="tab_members"/g)!.length, 1);
  const tabId = sheet.grids[0].id;
  const next = await b.go(`/connect/check?attempt=${attempt}&tab_members=${tabId}`);
  for (const name of ["col_number", "col_email", "col_status", "col_renewal_due"]) {
    assert.match(top(next.text), new RegExp(`<select name="${name}"`), name);
    assert.equal(next.text.match(new RegExp(`name="${name}"`, "g"))!.length, 1, name);
  }
  const value = (heading: string) => encodeURIComponent(new RegExp(`<option value="([^"]+)"[^>]*>${heading}<`).exec(next.text)![1]);
  const done = await b.go(`/connect/finish?attempt=${attempt}&tab_members=${tabId}&was_members=${tabId}&col_number=${value("Nr")}&col_email=${value("Mail")}&col_status=${value("Toestand")}`);
  assert.equal(done.status, 302, words(done.text));
});

test("a sheet that runs from right to left is drawn that way", async () => {
  const sheet = book(SHEET_ID, "الجمعية", [grid("الأعضاء", [["رقم العضوية", "البريد الإلكتروني", "الحالة"], [1, "a@b.example", "فعال"]], { rtl: true })]);
  assert.match((await check(makeApp({ sheet }))).page.text, /<div class="sheet" dir="rtl"/);
  assert.match((await check(makeApp())).page.text, /<div class="sheet" dir="ltr"/);
});

test("nobody can ask yet: said so, not as a count of none", () => {
  const r = report((b) => rows(b).slice(1).forEach((row) => (row[col("Email")] = null)));
  assert.match(r.parts[0].says, /^Nobody can ask/);
});

test("Connect with something missing stays on the page and says what, with what was filled in", async () => {
  const app = makeApp();
  tabOf(app.sheet, "Members").rows[0][col("Email")] = "Contact";
  const s = await app.pick();
  const no = await s.b.go(`/connect/finish?attempt=${s.attempt}&currency=qar&website=nonsense`);
  assert.equal(no.status, 400);
  assert.match(words(no.text), /Email/);
  tabOf(app.sheet, "Members").rows[0][col("Email")] = "Email";
  const web = await s.b.go(`/connect/finish?attempt=${s.attempt}&currency=riyal&website=nonsense`);
  assert.match(words(web.text), /three-letter/);
  assert.match(words(web.text), /https address/);
  assert.match(web.text, /value="nonsense"/);
  assert.equal((await s.b.go(`/connect/finish?attempt=${s.attempt}&currency=qar`)).status, 302);
  assert.ok(serial(TODAY) > 0);
});
