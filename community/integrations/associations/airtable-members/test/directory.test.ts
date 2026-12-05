/** The directory: members who ticked the opt-in, with an active membership, the directory fields only. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeApp } from "./helpers.ts";

test("directory: listed and active members only, directory fields only, opaque ids", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/directory", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.listings.map((l: { name: string }) => l.name), ["Acme Trading", "Bayside Law"], "Dune Design lapsed, Hidden Holdings did not opt in, Quote Corp suspended");
  const acme = r.json.listings[0];
  assert.match(acme.id, /^m_[A-Za-z0-9_-]{22}$/);
  assert.deepEqual({ ...acme, id: undefined }, { id: undefined, name: "Acme Trading", category: "Logistics", description: "Freight forwarding across the Gulf.", website: "https://acme.example/", email: "info@acme.example", phone: "+974 4400 2200" });
  for (const secret of ["ops@acme.example", "1001", "Villa 9", "Late payer", "rec0000"]) assert.ok(!r.text.includes(secret), `never shows ${secret}`);
  // Only the directory fields were asked of Airtable: the member's email, number and private fields never left it.
  const asked = app.airtable.to("listRecords").find((c) => c.path.includes("tblMembers"))!;
  assert.deepEqual(asked.body.fields.sort(), ["About", "Category", "Company", "List in directory", "Public email", "Public phone", "Status", "Website"]);
  assert.match(asked.body.filterByFormula, /^AND\(\{List in directory\}, OR\(/);
  assert.deepEqual(r.json.categories, [{ id: "logistics", label: "Logistics", count: 1 }, { id: "legal", label: "Legal", count: 1 }]);
});

test("directory: search and category, pages, 10 minutes in memory, 404 without an opt-in field", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.deepEqual((await app.bizplug.call("GET", "/v1/directory?q=freight", { token })).json.listings.map((l: { name: string }) => l.name), ["Acme Trading"]);
  assert.deepEqual((await app.bizplug.call("GET", "/v1/directory?category=legal", { token })).json.listings.map((l: { name: string }) => l.name), ["Bayside Law"]);
  assert.equal((await app.bizplug.call("GET", "/v1/directory?q=nothing-like-it", { token })).json.total, 0);
  assert.equal((await app.bizplug.call("GET", "/v1/directory?page=0", { token })).status, 400);
  const before = app.airtable.to("tblMembers").length;
  await app.bizplug.call("GET", "/v1/directory", { token });
  assert.equal(app.airtable.to("tblMembers").length, before, "answered from memory");
  app.time.advance(11 * 60_000);
  await app.bizplug.call("GET", "/v1/directory", { token });
  assert.equal(app.airtable.to("tblMembers").length, before + 1);
  // A member who unticks the opt-in is gone at the next reading.
  app.airtable.data.tables[0].records[0].fields["List in directory"] = false;
  app.time.advance(11 * 60_000);
  assert.deepEqual((await app.bizplug.call("GET", "/v1/directory", { token })).json.listings.map((l: { name: string }) => l.name), ["Bayside Law"]);

  const none = makeApp();
  none.airtable.data.tables[0].fields = none.airtable.data.tables[0].fields.filter((f) => f.name !== "List in directory");
  const t = await none.connect();
  const r = await none.bizplug.call("GET", "/v1/directory", { token: t });
  assert.equal(r.status, 404);
  assert.equal((await none.bizplug.call("GET", "/v1/organization", { token: t })).json.directory, false);
});

test("directory: more than 100 members are read page after page", async () => {
  const app = makeApp();
  const members = app.airtable.data.tables[0];
  for (let i = 0; i < 230; i++) members.records.push({ id: `rec${String(5000 + i).padStart(14, "0")}`, createdTime: "2026-01-10T09:00:00.000Z", fields: { Company: `Member ${String(i).padStart(3, "0")}`, "Member number": String(5000 + i), Email: `m${i}@x.example`, Status: "Active", "List in directory": true } });
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/directory", { token });
  assert.equal(r.json.total, 232);
  assert.equal(r.json.pages, 12);
  assert.equal(app.airtable.to("tblMembers").length, 3, "three pages of 100");
});
