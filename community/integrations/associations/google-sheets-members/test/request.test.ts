/** Requests: one row per BizPlug request id, written as text, found again wherever people move it, withdrawn without touching another. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryKv } from "../../../kit/src/index.ts";
import { fakeGoogle } from "./google.ts";
import { chamber, clock, makeApp, request, tabOf, type App } from "./helpers.ts";

const rowsOf = (app: App) => tabOf(app.sheet, "Requests").rows;
/** A row of the Requests tab by its headings, empty cells left out, as it shows. */
const shown = (app: App, i: number) => Object.fromEntries(rowsOf(app)[0].flatMap((h, c) => {
  const v = rowsOf(app)[i]?.[c];
  return v === null || v === undefined || v === "" ? [] : [[String(h), typeof v === "object" ? v.shown : v]];
}));
const submit = (app: App, token: string, over: Record<string, unknown> = {}) => app.bizplug.call("POST", "/v1/request", { token, body: request(over) });
const levels = async (app: App, token: string) => (await app.bizplug.call("GET", "/v1/organization", { token })).json.levels as { id: string; name: string }[];

test("request: an application becomes one row, each value under its own heading, the organization's columns left alone", async () => {
  const app = makeApp();
  const token = await app.connect();
  const small = (await levels(app, token)).find((l) => l.name === "Small business")!;
  app.google.calls.length = 0;
  const r = await submit(app, token, { kind: "membership_application", level: small.id, topic: "Join as a small business", reference: "UNIT-4B" });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ ...r.json, id: "" }, { state: "received", id: "", kind: "membership_application" });
  assert.match(r.json.id, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(rowsOf(app).length, 2);
  const row = shown(app, 1);
  assert.match(String(row["Request ID"]), /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual({ ...row, "Request ID": "" }, { "Request ID": "", Received: "2027-03-01 15:00", Status: "Received", Kind: "Membership application", Name: "Sara Khan", Email: "sara@newco.example", Phone: "+974 3300 4400", Level: "Small business", Topic: "Join as a small business", Message: "Do you rent the meeting room?\nWe are forty people.", Reference: "UNIT-4B" });
  assert.ok(!app.google.ranges().some((x) => x.startsWith("'Members'") && !x.endsWith("!1:1")), "whether the person is a member is neither read nor told");
});

test("request: what a person types is text, never a formula, a date or a number", async () => {
  const app = makeApp();
  const token = await app.connect();
  await submit(app, token, { topic: "=IMPORTXML(\"https://evil.example\",\"//a\")", message: "=HYPERLINK(\"https://evil.example\",\"Click\")", customer: { name: "+1+1", email: "a@b.example", phone: "+97433004400" } });
  const row = rowsOf(app)[1];
  for (const h of ["Topic", "Message", "Name", "Phone"]) assert.equal(typeof row[rowsOf(app)[0].indexOf(h)], "string", h);
  assert.equal(shown(app, 1).Message, "=HYPERLINK(\"https://evil.example\",\"Click\")");
  assert.equal(shown(app, 1).Phone, "+97433004400");
});

test("request: one request id makes one row: repeated, at the same moment, from another instance, or after a lost answer", async () => {
  const app = makeApp();
  const token = await app.connect();
  const first = await submit(app, token);
  assert.deepEqual((await submit(app, token)).json, first.json);
  // An instance that does not share the store finds the row by its Request ID.
  const other = makeApp({ google: app.google, env: app.env, store: new MemoryKv(app.time.now), time: app.time });
  assert.equal((await submit(other, token)).json.id, first.json.id);
  await Promise.all([1, 2, 3].map(() => submit(app, token, { request_id: "bpreq_0002same" })));
  assert.equal(rowsOf(app).length, 3);
  // Google wrote the row, and its answer never arrived.
  const real = app.google.fetch;
  app.google.state.on = async (c) => {
    if (!c.path.endsWith(":batchUpdate")) return;
    app.google.state.on = undefined;
    await real(`https://sheets.googleapis.com${c.path}`, { method: "POST", headers: { authorization: `Bearer ${c.token}` }, body: JSON.stringify(c.body) } as never);
    throw new TypeError("socket hang up");
  };
  assert.equal((await submit(app, token, { request_id: "bpreq_0003lost" })).status, 503);
  app.time.advance(2 * 60_000 + 1);
  assert.equal((await submit(app, token, { request_id: "bpreq_0003lost" })).status, 200);
  assert.equal(rowsOf(app).length, 4);
});

test("request: nothing is written to a spreadsheet in the trash, where nobody would read it", async () => {
  const app = makeApp();
  const token = await app.connect();
  await app.bizplug.call("GET", "/v1/organization", { token });
  app.sheet.trashed = true;
  const r = await submit(app, token);
  assert.equal(r.status, 503, r.text);
  assert.match(r.json.error.message, /in the trash/);
  assert.equal(rowsOf(app).length, 1);
  app.sheet.trashed = false;
  app.time.advance(2 * 60_000 + 1);
  assert.equal((await submit(app, token)).status, 200);
  assert.equal(rowsOf(app).length, 2);
});

test("request: columns dragged and the tab renamed since connecting: the row still lands under its headings", async () => {
  const app = makeApp();
  const token = await app.connect();
  await app.bizplug.call("GET", "/v1/status", { token });
  const g = tabOf(app.sheet, "Requests");
  g.title = "Inbox";
  g.rows[0] = ["Email", "Message", "Handled by", "Name", "Kind", "Status", "Request ID"];
  const r = await submit(app, token);
  assert.equal(r.status, 200, r.text);
  const row = g.rows[1];
  assert.deepEqual([row[0], row[3], row[4], row[5]], ["sara@newco.example", "Sara Khan", "Enquiry", "Received"]);
});

test("request: what has no column of its own goes into the message, so nothing a person gave is lost", async () => {
  const app = makeApp();
  tabOf(app.sheet, "Requests").rows[0] = ["Request ID", "Status", "Kind", "Name", "Email", "Message"];
  const token = await app.connect();
  const dinner = (await app.bizplug.call("GET", "/v1/events", { token })).json.events.find((e: { name: string }) => e.name === "Annual dinner");
  assert.equal((await submit(app, token, { kind: "event_seat", reference: dinner.id, message: "Two seats please." })).status, 200);
  assert.equal(shown(app, 1).Message, "Two seats please.\n\nPhone: +974 3300 4400\nTopic: A room for forty people\nReference: Annual dinner, 2027-05-20 19:00");
});

test("request state: the row's Status, wherever people sorted it to; a row they deleted is closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const ids: string[] = [];
  for (const n of [1, 2, 3]) ids.push((await submit(app, token, { request_id: `bpreq_100${n}`, topic: `Topic ${n}` })).json.id);
  const state = async (i: number) => (await app.bizplug.call("GET", `/v1/request/${ids[i]}`, { token })).json;
  assert.deepEqual(await state(0), { id: ids[0], state: "received" });
  const status = rowsOf(app)[0].indexOf("Status");
  const row = (n: number) => rowsOf(app).find((r) => r.includes(`Topic ${n}`))!;
  row(1)[status] = "In review";
  row(2)[status] = "Approved";
  row(3)[status] = "Declined";
  rowsOf(app).push(...rowsOf(app).splice(1).reverse());
  assert.deepEqual([(await state(0)).state, (await state(1)).state, (await state(2)).state], ["under_review", "approved", "declined"]);
  rowsOf(app).splice(rowsOf(app).indexOf(row(2)), 1);
  assert.equal((await state(1)).state, "closed");
  assert.equal((await state(0)).state, "under_review");
  assert.ok(!JSON.stringify(await state(0)).includes("newco"));
});

test("withdraw: that row's Status and nothing else; again is the same; a decided request is a 409", async () => {
  const app = makeApp();
  const token = await app.connect();
  const a = (await submit(app, token, { request_id: "bpreq_2001" })).json.id;
  const b = (await submit(app, token, { request_id: "bpreq_2002" })).json.id;
  const before = shown(app, 2);
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${a}`, { token })).json, { state: "withdrawn" });
  assert.equal(shown(app, 1).Status, "Withdrawn");
  assert.equal(shown(app, 1).Name, "Sara Khan");
  assert.deepEqual(shown(app, 2), before);
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${a}`, { token })).json, { state: "withdrawn" });
  assert.equal((await app.bizplug.call("GET", `/v1/request/${a}`, { token })).json.state, "withdrawn");
  const status = rowsOf(app)[0].indexOf("Status");
  rowsOf(app)[2][status] = "Approved";
  assert.equal((await app.bizplug.call("DELETE", `/v1/request/${b}`, { token })).status, 409);
  rowsOf(app).splice(2, 1);
  assert.equal((await app.bizplug.call("DELETE", `/v1/request/${b}`, { token })).status, 409, "the row is gone");
});

test("withdraw: rows sorted at the very moment of writing: the other person's Status is put back", async () => {
  const app = makeApp();
  const token = await app.connect();
  const mine = (await submit(app, token, { request_id: "bpreq_3001", topic: "Mine" })).json.id;
  await submit(app, token, { request_id: "bpreq_3002", topic: "Theirs" });
  const status = rowsOf(app)[0].indexOf("Status");
  const row = (topic: string) => rowsOf(app).find((r) => r.includes(topic))!;
  row("Theirs")[status] = "In review";
  app.google.state.on = (c) => {
    if (!c.path.endsWith(":batchUpdate")) return;
    app.google.state.on = undefined;
    rowsOf(app).push(...rowsOf(app).splice(1).reverse());
  };
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/request/${mine}`, { token })).json, { state: "withdrawn" });
  assert.equal(row("Mine")[status], "Withdrawn");
  assert.equal(row("Theirs")[status], "In review");
});

test("a seat at an event: by the event's id or its name, written so that people can read it", async () => {
  const app = makeApp();
  const token = await app.connect();
  const events = (await app.bizplug.call("GET", "/v1/events", { token })).json.events as { id: string; name: string }[];
  const dinner = events.find((e) => e.name === "Annual dinner")!;
  const r = await submit(app, token, { kind: "event_seat", reference: dinner.id });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.kind, "event_seat");
  assert.equal(shown(app, 1).Kind, "Seat at an event");
  assert.equal(shown(app, 1).Reference, "Annual dinner, 2027-05-20 19:00");
  assert.equal((await submit(app, token, { request_id: "bpreq_4002", kind: "event_seat", reference: "breakfast briefing" })).status, 200);
  const no = async (reference: string | undefined, status: number) => assert.equal((await submit(app, token, { request_id: "bpreq_4003", kind: "event_seat", reference })).status, status, String(reference));
  await no(undefined, 400);
  await no("ev00000000000000000000", 400);
  await no("Board meeting", 400);
  await no("New year reception", 400);
  await no(events.find((e) => e.name === "Members' day")!.id, 409);
  assert.equal(rowsOf(app).length, 3);
});

test("request: what is not offered is refused, before anything is written", async () => {
  const app = makeApp();
  const token = await app.connect();
  const corporate = (await levels(app, token)).find((l) => l.name === "Corporate")!;
  assert.equal((await submit(app, token, { kind: "membership_application", level: corporate.id })).status, 400, "takes no applications");
  assert.equal((await submit(app, token, { kind: "membership_application" })).status, 400);
  assert.equal((await submit(app, token, { kind: "volunteer_signup" })).status, 400);
  assert.equal(rowsOf(app).length, 1);
  const sheet = chamber();
  sheet.grids = sheet.grids.filter((g) => g.title !== "Requests");
  const none = makeApp({ sheet });
  assert.equal((await submit(none, await none.connect())).status, 409);
});

test("request: a tab that may not be written to is a 409 that names it, and the same request can be sent again once it may", async () => {
  const app = makeApp();
  const token = await app.connect();
  tabOf(app.sheet, "Requests").protectedBy = "the owner";
  const r = await submit(app, token);
  assert.equal(r.status, 409);
  assert.match(r.json.error.message, /Requests/);
  delete tabOf(app.sheet, "Requests").protectedBy;
  app.google.state.viewOnly = true;
  assert.equal((await submit(app, token)).status, 409);
  app.google.state.viewOnly = false;
  assert.equal((await submit(app, token)).status, 200);
  assert.equal(rowsOf(app).length, 2);
});

test("a request id opens on its own connection only", async () => {
  const time = clock();
  const google = fakeGoogle({ now: time.now });
  const app = makeApp({ google, time });
  const token = await app.connect();
  const other = await app.connect();
  const id = (await submit(app, token)).json.id;
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("DELETE", `/v1/request/${id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/request/made-up-by-somebody-else-000", { token })).status, 404);
  assert.equal((await app.bizplug.call("GET", `/v1/request/${id}`, { token, signature: false })).status, 401);
});
