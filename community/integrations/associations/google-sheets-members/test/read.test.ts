/** What anyone may read: the organization, its directory and its events. And what happens while people edit the spreadsheet. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { serial, type Cell } from "./google.ts";
import { MEMBER_HEADINGS, chamber, col, makeApp, member, tabOf, type App } from "./helpers.ts";

const names = (r: { json: { listings: { name: string }[] } }) => r.json.listings.map((l) => l.name);
const directory = (app: App, token: string, query = "") => app.bizplug.call("GET", `/v1/directory${query}`, { token });
/** A column of a tab taken out and put somewhere else, as dragging it does. */
const drag = (rows: Cell[][], from: number, to: number) => rows.forEach((r) => {
  while (r.length <= Math.max(from, to)) r.push(null);
  r.splice(to, 0, ...r.splice(from, 1));
});

test("organization: levels, dues exact or null, the spreadsheet's time zone, what can be asked for", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/organization", { token: await app.connect() });
  assert.equal(r.status, 200, r.text);
  const ids = r.json.levels.map((l: { id: string }) => l.id);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9._:-]{1,64}$/);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(r.json, {
    name: "Harbour Chamber",
    website: "https://harbourchamber.example/",
    timezone: "Asia/Qatar",
    currency: "QAR",
    levels: [
      { id: ids[0], name: "Corporate", description: "50 staff or more.", dues: { amount: 450000, currency: "QAR", period: "Yearly" }, open_to_applications: false },
      { id: ids[1], name: "Small business", description: "Up to 49 staff.", dues: { amount: 180050, currency: "QAR", period: "Yearly" }, open_to_applications: true },
      { id: ids[2], name: "Odd", dues: null, open_to_applications: true },
    ],
    request_kinds: [
      { id: "membership_application", label: "Membership application", needs_level: true },
      { id: "enquiry", label: "Enquiry", needs_level: false },
      { id: "event_seat", label: "Seat at an event", needs_level: false, needs_reference: true, reference_label: "Event", reference_from: "events" },
    ],
    lookup: { reference_label: "Member number", verifiers: ["email"] },
    directory: true,
    events: true,
    payments: "The organization invoices dues itself; nothing is paid through BizPlug.",
  });
});

test("organization: nothing is offered that cannot be done", async () => {
  const sheet = chamber();
  sheet.grids = sheet.grids.filter((g) => g.title === "Members");
  const app = makeApp({ sheet });
  const token = await app.connect({ currency: "" });
  const r = await app.bizplug.call("GET", "/v1/organization", { token });
  assert.deepEqual([r.json.levels, r.json.request_kinds, r.json.events, r.json.currency], [[], [], false, null]);
  assert.equal((await app.bizplug.call("GET", "/v1/events", { token })).status, 404);
  // Every level closed: no applications. Every event closed or past: no seats.
  const shut = makeApp();
  tabOf(shut.sheet, "Levels").rows.slice(1).forEach((row) => (row[4] = false));
  tabOf(shut.sheet, "Events").rows.slice(1).forEach((row) => (row[5] = false));
  const kinds = (await shut.bizplug.call("GET", "/v1/organization", { token: await shut.connect() })).json.request_kinds;
  assert.deepEqual(kinds.map((k: { id: string }) => k.id), ["enquiry"]);
});

test("directory: ticked and running members, published columns only; no other column is even read", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await directory(app, token);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(names(r), ["Acme Trading", "Bayside Law"], "Dune lapsed, Hidden did not tick, Suspended is suspended");
  const [acme, bayside] = r.json.listings;
  assert.match(acme.id, /^m_[A-Za-z0-9_-]{22}$/);
  assert.deepEqual({ ...acme, id: "" }, { id: "", name: "Acme Trading", category: "Logistics", description: "Freight forwarding across the Gulf.", website: "https://acme.example/", email: "info@acme.example", phone: "+974 4400 2200" });
  assert.deepEqual({ ...bayside, id: "" }, { id: "", name: "Bayside Law", category: "Legal", phone: "97444003300" });
  assert.deepEqual(r.json.categories, [{ id: "logistics", label: "Logistics", count: 1 }, { id: "legal", label: "Legal", count: 1 }]);
  for (const secret of ["ops@acme.example", "1001", "00042", "Villa 9", "Late payer", "Corporate"]) assert.ok(!r.text.includes(secret), secret);
  // Of the whole spreadsheet: headings, and these eight columns.
  const read = app.google.ranges().filter((x) => !/!1:1$/.test(x)).sort();
  assert.deepEqual(read, ["Status", "List in directory", "Company", "Category", "About", "Website", "Public email", "Public phone"].map((h) => `'Members'!${String.fromCharCode(65 + col(h))}1:${String.fromCharCode(65 + col(h))}`).sort());
});

test("directory: only a ticked box lists a member, never a word", async () => {
  const app = makeApp();
  const rows = tabOf(app.sheet, "Members").rows;
  for (const v of ["yes", "TRUE", "x", 1, "true"] as Cell[]) rows.push(member({ Company: `Says ${v}`, Status: "Active", "List in directory": v }));
  rows.push(member({ Company: "Ticked", Status: "Active", "List in directory": true }), member({ Status: "Active", "List in directory": true }));
  assert.deepEqual(names(await directory(app, await app.connect())), ["Acme Trading", "Bayside Law", "Ticked"]);
});

test("directory: search, category, pages; names in any script; two members with one name are two listings", async () => {
  const app = makeApp();
  const rows = tabOf(app.sheet, "Members").rows;
  const more = (n: number, over: Record<string, Cell>) => rows.push(member({ "Member number": 5000 + n, Status: "Active", "List in directory": true, ...over }));
  for (let i = 0; i < 45; i++) more(i, { Company: `Member ${String(i).padStart(2, "0")}`, Category: "Retail" });
  more(90, { Company: "شركة الخليج", Category: "الشحن" });
  more(91, { Company: "Twin", Category: "Retail" });
  more(92, { Company: "Twin", Category: "Retail" });
  const token = await app.connect();
  assert.deepEqual(names(await directory(app, token, "?q=freight")), ["Acme Trading"]);
  assert.deepEqual(names(await directory(app, token, "?q=gulf%20freight")), ["Acme Trading"]);
  assert.deepEqual(names(await directory(app, token, `?q=${encodeURIComponent("الخليج")}`)), ["شركة الخليج"]);
  assert.deepEqual(names(await directory(app, token, "?q=nobody")), []);
  assert.deepEqual(names(await directory(app, token, "?category=legal")), ["Bayside Law"]);
  const all = await directory(app, token);
  assert.deepEqual([all.json.total, all.json.pages, all.json.listings.length], [50, 3, 20]);
  const arabic = all.json.categories.find((c: { label: string }) => c.label === "الشحن");
  assert.match(arabic.id, /^[A-Za-z0-9._:-]{1,64}$/, "an id the contract can carry");
  assert.deepEqual(names(await directory(app, token, `?category=${arabic.id}`)), ["شركة الخليج"]);
  const twins = (await directory(app, token, "?q=twin")).json.listings;
  assert.equal(new Set(twins.map((t: { id: string }) => t.id)).size, 2);
  assert.equal((await directory(app, token, "?page=3")).json.listings.length, 10);
  assert.equal((await directory(app, token, "?page=0")).status, 400);
});

test("directory: read at most once in five minutes, once for many calls at a time; unticking takes effect at the next reading", async () => {
  const app = makeApp();
  const token = await app.connect();
  await Promise.all(Array.from({ length: 6 }, () => directory(app, token)));
  const reads = app.google.asked().length;
  assert.ok(reads <= 3, `${reads} calls for six questions`);
  await directory(app, token, "?q=acme");
  assert.equal(app.google.asked().length, reads);
  tabOf(app.sheet, "Members").rows[1][col("List in directory")] = false;
  app.time.advance(5 * 60_000 + 1);
  assert.deepEqual(names(await directory(app, token)), ["Bayside Law"]);
});

test("without a Status column a membership runs until its renewal date, in the spreadsheet's time zone", async () => {
  const app = makeApp();
  const g = tabOf(app.sheet, "Members");
  const s = col("Status");
  g.rows.forEach((r) => r.splice(s, 1));
  const due = g.rows[0].indexOf("Renewal due");
  // Now is 1 March 2027, 15:00 in Doha. Acme until June, Dune ended in December, Bayside's last day is today.
  g.rows[4][due] = serial("2027-03-01");
  const token = await app.connect();
  assert.deepEqual(names(await directory(app, token)), ["Acme Trading", "Bayside Law"], "Suspended Co has no date: not listed");
  // 21:30 UTC is after midnight in Doha: Bayside's membership ended yesterday.
  app.time.advance(9.5 * 3600_000);
  assert.deepEqual(names(await directory(app, token)), ["Acme Trading"]);
});

test("editing: columns dragged, columns added, the tab renamed: nothing to do, and never the wrong column", async () => {
  const app = makeApp();
  const token = await app.connect();
  const g = tabOf(app.sheet, "Members");
  const before = (await directory(app, token)).json;
  assert.equal(before.listings?.[0].description, "Freight forwarding across the Gulf.");
  // Notes is dragged to where About was: read by position, private notes would now be published.
  drag(g.rows, col("Notes"), col("About"));
  app.time.advance(5 * 60_000 + 1);
  const moved = await directory(app, token);
  assert.deepEqual(moved.json, before);
  assert.ok(!moved.text.includes("Late payer"));
  g.title = "Members (2027) – it's ours";
  g.rows.forEach((r, i) => r.unshift(i ? `row ${i}` : "New first column"));
  app.time.advance(5 * 60_000 + 1);
  assert.deepEqual((await directory(app, token)).json, before);
});

test("editing: a column dragged between reading the headings and reading the cells is noticed, not published", async () => {
  const app = makeApp();
  const token = await app.connect();
  const g = tabOf(app.sheet, "Members");
  app.google.state.on = (c) => {
    if (c.query.get("majorDimension") !== "COLUMNS") return;
    app.google.state.on = undefined;
    drag(g.rows, col("Notes"), col("About"));
  };
  const r = await directory(app, token);
  assert.equal(r.status, 200, r.text);
  assert.ok(!r.text.includes("Late payer"));
  assert.equal(r.json.listings[0].description, "Freight forwarding across the Gulf.");
});

test("editing: a published column that is renamed stops being shown; a needed one that is gone is named in the error", async () => {
  const app = makeApp();
  const token = await app.connect();
  const g = tabOf(app.sheet, "Members");
  // Renamed, it may now hold something else: it is left out until the organization connects again.
  g.rows[0][col("About")] = "Internal remarks";
  const r = await directory(app, token);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.listings[0].description, undefined);
  assert.equal(r.json.listings[0].website, "https://acme.example/");
  // Without the opt-in there is no directory: nobody is listed on a guess.
  g.rows[0][col("List in directory")] = "Newsletter";
  app.time.advance(5 * 60_000 + 1);
  const gone = await directory(app, token);
  assert.equal(gone.status, 503);
  assert.match(gone.json.error.message, /List in directory/);
  assert.match(gone.json.error.message, /Members/);
  // The Test button says it too.
  g.rows[0][col("Email")] = "Mailing";
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.equal(status.status, 503);
  assert.match(status.json.error.message, /Email/);
  g.rows[0][col("Email")] = "email ";
  g.rows[0][col("List in directory")] = "List in directory";
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 200, "put back, it works again at once");
});

test("editing: a heading that was put back works again within seconds, not when the five minutes are over", async () => {
  const app = makeApp();
  const token = await app.connect();
  const g = tabOf(app.sheet, "Members");
  const events = tabOf(app.sheet, "Events");
  g.rows[0][col("Company")] = "Firm";
  events.rows[0][0] = "Title";
  assert.match((await directory(app, token)).text, /no longer has a column called/);
  assert.match((await app.bizplug.call("GET", "/v1/events", { token })).text, /no longer has a column called/);
  g.rows[0][col("Company")] = "Company";
  events.rows[0][0] = "Name";
  const before = app.google.calls.length;
  for (let i = 0; i < 5; i++) await directory(app, token);
  assert.equal(app.google.calls.length, before, "asked again and again in the same seconds, Google is not");
  app.time.advance(16_000);
  assert.equal((await directory(app, token)).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/events", { token })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/organization", { token })).json.events, true);
});

test("events: ticked and upcoming, soonest first, in the spreadsheet's time zone, the published columns only", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/events", { token });
  assert.equal(r.status, 200, r.text);
  for (const e of r.json.events) assert.match(e.id, /^[A-Za-z0-9][A-Za-z0-9 ._/#-]{0,62}[A-Za-z0-9]$/, "a person's request can carry it as its reference");
  assert.deepEqual(r.json.events.map((e: object) => ({ ...e, id: "" })), [
    { id: "", name: "Breakfast briefing", start: "2027-03-10T07:30:00+03:00", location: "Chamber office", registration_open: true },
    { id: "", name: "Members' day", start: "2027-04-02", registration_open: false },
    { id: "", name: "Annual dinner", start: "2027-05-20T19:00:00+03:00", end: "2027-05-20T23:00:00+03:00", location: "Harbour Hotel", registration_open: true },
  ]);
  assert.ok(!app.google.ranges().some((x) => /'Events'!G/.test(x)), "the Budget column is not read");
  // An event is shown until it is over, a day without a time until the day is over.
  app.time.advance(Date.parse("2027-04-02T18:00:00Z") - app.time.now());
  assert.deepEqual((await app.bizplug.call("GET", "/v1/events", { token })).json.events.map((e: { name: string }) => e.name), ["Members' day", "Annual dinner"]);
  app.time.advance(4 * 3600_000);
  assert.deepEqual((await app.bizplug.call("GET", "/v1/events", { token })).json.events.map((e: { name: string }) => e.name), ["Annual dinner"]);
});

test("events: at most ten; a start nobody can read is left out", async () => {
  const app = makeApp();
  const g = tabOf(app.sheet, "Events");
  for (let i = 1; i <= 15; i++) g.rows.push([`Talk ${i}`, serial("2027-06-01") + i, null, null, true, false]);
  g.rows.push(["Someday", "in the autumn", null, null, true, true]);
  const r = await app.bizplug.call("GET", "/v1/events", { token: await app.connect() });
  assert.equal(r.json.events.length, 10);
  assert.ok(!r.text.includes("Someday"));
});

test("a time zone of the spreadsheet's own (GMT-07:00) is understood; one nobody knows leaves times out, not wrong", async () => {
  const sheet = chamber();
  sheet.timeZone = "GMT-07:00";
  const app = makeApp({ sheet });
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/events", { token })).json.events[0].start, "2027-03-10T07:30:00-07:00");
  assert.equal((await app.bizplug.call("GET", "/v1/organization", { token })).json.timezone, "Etc/GMT+7");
  const odd = chamber();
  odd.timeZone = "Mars/Olympus";
  const other = makeApp({ sheet: odd });
  const t = await other.connect();
  assert.equal((await other.bizplug.call("GET", "/v1/organization", { token: t })).json.timezone, null);
  assert.deepEqual((await other.bizplug.call("GET", "/v1/events", { token: t })).json.events.map((e: { start: string }) => e.start), ["2027-03-10", "2027-04-02", "2027-05-20"], "the dates are still right");
});

test("Google's limit is a 503 with a time to wait; a hiccup is asked once more; another answer is never passed on", async () => {
  const app = makeApp();
  const token = await app.connect();
  const refuse = (status: number, times = 99) => (app.google.state.on = (c) => (c.to === "sheets" && times-- > 0 ? Response.json({ error: { code: status, message: "Quota exceeded for sheets.googleapis.com, project_number:1234567890", status: "X" } }, { status }) : undefined));
  refuse(429);
  const limited = await directory(app, token);
  assert.equal(limited.status, 503);
  assert.ok(Number(limited.headers.get("retry-after")) >= 30);
  assert.ok(!limited.text.includes("1234567890"));
  refuse(503, 1);
  assert.equal((await directory(app, token)).status, 200);
  app.time.advance(5 * 60_000 + 1);
  refuse(500);
  assert.equal((await directory(app, token)).status, 503);
  app.google.state.on = (c) => (c.to === "sheets" ? new Response("<html>Sorry</html>", { status: 200 }) : undefined);
  assert.equal((await directory(app, token)).status, 503);
});

test("a spreadsheet in the trash is not answered from, though Google still opens it; taken out again, all is as before", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.sheet.trashed = true;
  const said = await app.bizplug.call("GET", "/v1/status", { token });
  assert.equal(said.status, 503, said.text);
  assert.match(said.json.error.message, /in the trash/);
  app.time.advance(5 * 60_000 + 1);
  for (const path of ["/v1/organization", "/v1/directory", "/v1/events"]) assert.equal((await app.bizplug.call("GET", path, { token })).status, 503, path);
  const asked = await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "ops@acme.example" } } });
  assert.equal(asked.status, 503);
  assert.ok(!asked.text.includes("active"));
  app.sheet.trashed = false;
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.equal((await directory(app, token)).json.total, 2);
});

test("Drive says 'too often' with a 403: that is a time to wait, not a lost spreadsheet", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.google.state.on = (c) => (c.to === "drive" ? Response.json({ error: { code: 403, message: "User Rate Limit Exceeded", errors: [{ domain: "usageLimits", reason: "userRateLimitExceeded", message: "User Rate Limit Exceeded" }] } }, { status: 403 }) : undefined);
  const r = await app.bizplug.call("GET", "/v1/status", { token });
  assert.equal(r.status, 503, r.text);
  assert.ok(Number(r.headers.get("retry-after")) >= 30);
});

test("every call needs BizPlug's signature", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (const path of ["/v1/status", "/v1/organization", "/v1/directory", "/v1/events"]) {
    assert.equal((await app.bizplug.call("GET", path, { token, signature: false })).status, 401, path);
    assert.equal((await app.stranger.call("GET", path, { token })).status, 401, path);
  }
  assert.equal(app.google.calls.length, 0);
  assert.ok(MEMBER_HEADINGS.length > 10);
});
