/** The directory: only opted-in, active members, only fields that are Public, and never what a member restricted. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { instance } from "./helpers.ts";

test("directory: members of the chosen group with a running membership, Public fields only", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/directory", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.listings.map((l: { name: string }) => l.name), ["Acme Trading", "Doha Design Studio", "Jane Doe"], "not lapsed, not archived, not outside the group");
  const acme = r.json.listings[0];
  assert.match(acme.id, /^m_[A-Za-z0-9_-]{22}$/);
  assert.ok(!acme.id.includes("1001"), "a listing id is never the member id a lookup takes");
  assert.deepEqual({ ...acme, id: "x" }, { id: "x", name: "Acme Trading", category: "Logistics", description: "Freight forwarding across the Gulf .", website: "https://acme.example/", phone: "+974 4400 1001" });
  const text = r.text;
  for (const secret of ["ops@acme.example", "QAR 50M", "members only", "Paid by bank transfer", "2027-06-30", "Omar", "Haddad", "Corporate", "Hidden Corp", "Lapsed Co", "Archived Ltd"]) assert.ok(!text.includes(secret), `the directory never shows "${secret}"`);
  assert.deepEqual(r.json.categories, [{ id: "logistics", label: "Logistics", count: 1 }, { id: "design", label: "Design", count: 1 }, { id: "legal-services", label: "Legal services", count: 1 }]);
  assert.deepEqual([r.json.total, r.json.page, r.json.pages], [3, 1, 1]);
});

test("directory: a field a member restricted below Public is left out, whatever the field's own setting", async () => {
  const a = instance();
  const token = await a.connect();
  const dds = (await a.bizplug.call("GET", "/v1/directory", { token })).json.listings.find((l: { name: string }) => l.name === "Doha Design Studio");
  assert.equal(dds.phone, undefined, "the member restricted Phone to members");
  assert.equal(dds.website, "https://dds.example/");
  // An organization that makes Email Public shows it; one that makes Organization members-only shows the person's name only when public.
  const b = instance();
  b.wa.state.fields.find((f) => f.SystemCode === "Email")!.Access = "Public";
  b.wa.state.fields.find((f) => f.SystemCode === "Organization")!.Access = "Members";
  const t2 = await b.connect();
  const names = (await b.bizplug.call("GET", "/v1/directory", { token: t2 })).json.listings.map((l: { name: string; email?: string }) => `${l.name} <${l.email}>`);
  assert.deepEqual(names, ["Jane Doe <jane@doe.example>", "Lina Saleh <hello@dds.example>", "Omar Haddad <ops@acme.example>"]);
});

test("directory: search by words and by category, in pages, read once in ten minutes", async () => {
  const a = instance();
  const token = await a.connect();
  const ask = async (q: string) => (await a.bizplug.call("GET", `/v1/directory?${q}`, { token })).json;
  assert.deepEqual((await ask("q=logistics")).listings.map((l: { name: string }) => l.name), ["Acme Trading", "Jane Doe"], "category and description");
  assert.deepEqual((await ask("q=freight%20gulf")).listings.map((l: { name: string }) => l.name), ["Acme Trading"]);
  assert.deepEqual((await ask("category=design")).listings.map((l: { name: string }) => l.name), ["Doha Design Studio"]);
  assert.equal((await ask("q=nothing-like-this")).total, 0);
  const lists = a.wa.apiCalls().filter((c) => c.path === "/accounts/42/contacts").length;
  assert.equal(lists, 1, "the directory is kept ten minutes");
  a.time.advance(11 * 60_000);
  await ask("q=");
  assert.equal(a.wa.apiCalls().filter((c) => c.path === "/accounts/42/contacts").length, 2);
  assert.equal((await a.bizplug.call("GET", "/v1/directory?page=0", { token })).status, 400);
  assert.equal((await a.bizplug.call("GET", "/v1/directory?category=a%20b", { token })).status, 400);
  assert.deepEqual((await ask("page=2")).listings, []);
});

test("events: only Public upcoming events, without registration details", async () => {
  const a = instance();
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/events", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.events, [{ id: "501", name: "Breakfast briefing", start: "2027-03-10T07:30:00+03:00", end: "2027-03-10T09:00:00+03:00", location: "Harbour Hotel", registration_open: true }]);
});

test("organization: levels with their published dues in minor units, what can be asked, how to look up", async () => {
  const a = instance();
  const token = await a.connect();
  const o = (await a.bizplug.call("GET", "/v1/organization", { token })).json;
  assert.equal(o.name, "Harbour Chamber of Commerce");
  assert.equal(o.website, "https://harbourchamber.example");
  assert.equal(o.currency, "QAR");
  assert.deepEqual(o.levels[0], { id: "7", name: "Corporate", description: "For companies of 50 staff or more.", dues: { amount: 525050, currency: "QAR", period: "EveryNYears" }, open_to_applications: true });
  assert.equal(o.levels[2].open_to_applications, false);
  assert.deepEqual(o.request_kinds.map((k: { id: string }) => k.id), ["membership_application", "enquiry"]);
  assert.deepEqual(o.lookup.verifiers, ["email"]);
});
