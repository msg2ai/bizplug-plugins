/** lead/1 (DRAFT) in the kit: a lead read strictly, one lead per lead id, a matched record left as it was, nothing read back, and the contract's files. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AdapterError, createCaller, createKit, createLeadApp, json, leadMark, loadKitConfig, MemoryKv, readLead, type Kit, type Lead } from "../src/index.ts";
import { Cardfile, cardfileAdapter } from "../example/lead.ts";
import { NOW, bizplugKey, clock, env } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const LEAD = {
  lead_id: "bplead_0001abcd",
  customer: { name: "Sara Khan", email: "Sara@newco.example", phone: "+974 3300 4400" },
  company: "NewCo",
  source: "Harbour Dental plug-in in ChatGPT: asked for a call back",
  message: "I would like a quote for two implants.\r\nMornings are <b>best</b>.",
  consent: { statement: "Send my name, email, phone and message to Harbour Dental so they can contact me.", confirmed_at: "2027-03-01T11:59:30Z" },
};

function setup() {
  const time = clock();
  const cardfile = new Cardfile();
  let kit!: Kit<{ key: string }>;
  const store = new MemoryKv(time.now);
  const made = cardfileAdapter({ cardfile, made: (k) => (kit = k) }).create(env({ REQUIRE_SIGNED_READS: "off" }), { store, now: time.now });
  const b = createCaller({ baseUrl: "https://adapter.example", listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now, contract: "lead/1" });
  const connect = async () => (await b.call("POST", "/v1/connect", { body: { fields: { key: "demo-key" } } })).json.connection_token as string;
  return { time, cardfile, kit, store, made, b, connect };
}

test("a lead is read strictly: every field the contract names and no other, nothing cut, plain text only", () => {
  const lead = readLead(LEAD, NOW);
  assert.deepEqual(lead, { ...LEAD, message: "I would like a quote for two implants.\nMornings are best .", consent: { ...LEAD.consent } });
  assert.deepEqual(Object.keys(readLead({ ...LEAD, company: undefined, customer: { name: "Sara Khan", email: "sara@newco.example" } }, NOW)), ["lead_id", "customer", "source", "message", "consent"]);
  const long = (n: number) => "x".repeat(n);
  for (const [over, part] of [
    [{ lead_id: "short" }, "lead_id"],
    [{ lead_id: "bplead 0001abcd" }, "lead_id"],
    [{ customer: { name: "", email: "sara@newco.example" } }, "customer.name"],
    [{ customer: { name: "Sara", email: "not an email" } }, "customer.email"],
    [{ customer: { name: long(121), email: "sara@newco.example" } }, "at most 120"],
    [{ customer: { name: "Sara", email: "sara@newco.example", phone: 97433004400 } }, "customer.phone"],
    [{ customer: { name: "Sara", email: "sara@newco.example", job_title: "CTO" } }, "customer.job_title"],
    [{ company: long(121) }, "company"],
    [{ company: 7 }, "company"],
    [{ source: "" }, "source"],
    [{ source: long(121) }, "source"],
    [{ message: " " }, "message"],
    [{ message: long(2001) }, "message"],
    [{ message: ["a"] }, "message"],
    [{ consent: undefined }, "consent.statement"],
    [{ consent: { statement: long(301), confirmed_at: LEAD.consent.confirmed_at } }, "consent.statement"],
    [{ consent: { statement: "Yes.", confirmed_at: "yesterday" } }, "confirmed_at"],
    [{ consent: { statement: "Yes.", confirmed_at: "2027-03-01" } }, "confirmed_at"],
    [{ consent: { statement: "Yes.", confirmed_at: "2027-03-01T13:00:00Z" } }, "within the last 24 hours"],
    [{ consent: { statement: "Yes.", confirmed_at: "2027-02-27T12:00:00Z" } }, "within the last 24 hours"],
    [{ owner: "someone" }, "owner"],
    [{ fields: { stage: "won" } }, "fields"],
  ] as [Record<string, unknown>, string][]) assert.throws(() => readLead({ ...LEAD, ...over }, NOW), says(part), JSON.stringify(over).slice(0, 80));
  assert.equal(readLead({ ...LEAD, consent: { statement: "Yes.", confirmed_at: "2027-03-01T14:00:00+02:00" } }, NOW).consent.confirmed_at, "2027-03-01T12:00:00Z");
  assert.equal(leadMark(lead), leadMark({ ...lead, customer: { ...lead.customer, email: "SARA@NEWCO.EXAMPLE" } }), "the email's case aside");
  assert.notEqual(leadMark(lead), leadMark({ ...lead, message: "Something else." }));
  assert.ok(!leadMark(lead).includes("ara"));
});

test("one lead id, one lead: a new person is created, and a repeat answers the same and writes nothing", async () => {
  const s = setup();
  const token = await s.connect();
  const first = await s.b.call("POST", "/v1/lead", { token, body: LEAD });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json, { state: "received", lead_id: LEAD.lead_id, reference: s.cardfile.cards[0].id, record: "created" });
  const again = await s.b.call("POST", "/v1/lead", { token, body: LEAD });
  assert.deepEqual(again.json, first.json);
  assert.deepEqual([s.cardfile.cards.length, s.cardfile.cards[0].messages.length], [1, 1]);
  const other = await s.b.call("POST", "/v1/lead", { token, body: { ...LEAD, message: "Something else." } });
  assert.deepEqual([other.status, other.json.error.message], [400, "This lead_id was already sent with other details."]);
  assert.equal(s.cardfile.cards[0].messages.length, 1);
  // Another connection's lead of the same id is its own.
  const elsewhere = await s.b.call("POST", "/v1/lead", { token: await s.connect(), body: { ...LEAD, customer: { name: "Omar Aziz", email: "omar@other.example" } } });
  assert.equal(elsewhere.json.record, "created");
  assert.equal(s.cardfile.cards.length, 2);
});

test("a person who is already there is matched, whatever the email's case: the message is added and no field changes", async () => {
  const s = setup();
  const token = await s.connect();
  await s.b.call("POST", "/v1/lead", { token, body: LEAD });
  const card = { ...s.cardfile.cards[0], messages: undefined };
  const second = await s.b.call("POST", "/v1/lead", { token, body: { ...LEAD, lead_id: "bplead_0002abcd", customer: { name: "S. Khan-Aziz", email: "SARA@newco.example", phone: "+974 5500 6600" }, message: "And a second question." } });
  assert.deepEqual([second.json.record, second.json.reference], ["matched", card.id]);
  assert.equal(s.cardfile.cards.length, 1);
  assert.deepEqual({ ...s.cardfile.cards[0], messages: undefined }, card, "the name and phone the business holds are kept");
  assert.equal(s.cardfile.cards[0].messages.length, 2);
});

test("nothing of a lead is kept by the kit, and nothing is read back", async () => {
  const s = setup();
  const token = await s.connect();
  const r = await s.b.call("POST", "/v1/lead", { token, body: LEAD });
  const kept = JSON.stringify([...((s.store as unknown as { map?: Map<string, unknown> }).map ?? new Map()).entries()]);
  assert.match(kept, /made:/, "the answer is kept, under a name");
  for (const word of ["Sara", "newco", "implants", "3300", LEAD.lead_id]) assert.ok(!kept.toLowerCase().includes(word.toLowerCase()) && !JSON.stringify(Object.keys(r.json)).includes(word), word);
  for (const [m, path] of [["GET", "/v1/lead"], ["GET", `/v1/lead/${LEAD.lead_id}`], ["GET", `/v1/lead/${r.json.reference}`], ["DELETE", `/v1/lead/${LEAD.lead_id}`], ["GET", "/v1/leads"], ["POST", "/v1/lookup"], ["GET", "/v1/directory"]] as ["GET" | "POST" | "DELETE", string][]) {
    const no = await s.b.call(m, path, { token, ...(m === "POST" ? { body: { reference: "1", verifier: { email: "sara@newco.example" } } } : {}) });
    assert.deepEqual([no.status, no.json.error.message], [404, "Not a lead/1 call."], `${m} ${path}`);
  }
});

test("lead/1 routes: every call signed, a token alone opens nothing, and an odd lead is refused before the system is asked", async () => {
  const s = setup();
  const token = await s.connect();
  assert.equal((await s.b.call("GET", "/v1/status", { token })).json.label, "Cardfile");
  assert.equal((await s.b.call("GET", "/v1/status", { token, signature: false })).status, 401);
  assert.equal((await s.b.call("POST", "/v1/lead", { token, signature: false, body: LEAD })).status, 401);
  assert.equal((await s.b.call("POST", "/v1/lead", { body: LEAD })).status, 401, "no token");
  assert.equal((await s.b.call("POST", "/v1/connect", { body: { fields: { key: "nope" } } })).status, 400);
  assert.equal((await s.b.call("POST", "/v1/lead", { token, body: { ...LEAD, stage: "won" } })).status, 400);
  assert.equal((await s.b.call("POST", "/v1/lead", { token, body: { ...LEAD, message: "x".repeat(70_000) } })).status, 400, "larger than a body may be");
  assert.equal(s.cardfile.cards.length, 0);
});

test("a system that fails: nothing certain is said twice, and the lead can be sent again", async () => {
  const time = clock();
  const cfg = loadKitConfig(env(), { id: "lead-test", tokenPrefix: "ldt" });
  const kit = createKit<{ key: string }>(cfg, { store: new MemoryKv(time.now), now: time.now });
  const calls: Lead[] = [];
  let fail: "refused" | "silent" | "odd" | null = "refused";
  const handle = createLeadApp<{ key: string }>(kit, {
    status: async () => json(200, { ok: true }),
    async deliver(_conn, lead) {
      calls.push(lead);
      if (fail === "refused") throw new AdapterError("unavailable", "The system takes no leads now.");
      if (fail === "silent") throw new AdapterError("upstream_unavailable", "The system did not answer in time.");
      if (fail === "odd") return { reference: "a reference with spaces", record: "created" };
      return { reference: "p-1", record: "created" };
    },
  });
  const b = createCaller({ baseUrl: "https://adapter.example", listing: cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle, now: time.now, contract: "lead/1" });
  const token = kit.tokens.issue({ id: kit.tokens.newId(), key: "k" });
  const send = () => b.call("POST", "/v1/lead", { token, body: LEAD });
  assert.equal((await send()).status, 409, "certainly nothing was made");
  fail = "silent";
  assert.equal((await send()).status, 503, "and so it may be sent again at once");
  assert.equal(calls.length, 2);
  const waiting = await send();
  assert.deepEqual([waiting.status, waiting.json.error.message], [503, "This lead is being sent; try again shortly."], "the system did not say whether it made anything: not asked again yet");
  assert.equal(calls.length, 2);
  time.advance(2 * 60_000 + 1);
  fail = "odd";
  assert.equal((await send()).status, 503, "an answer that is not a reference is not passed on");
  time.advance(2 * 60_000 + 1);
  fail = null;
  assert.deepEqual((await send()).json, { state: "received", lead_id: LEAD.lead_id, reference: "p-1", record: "created" });
  assert.equal(calls.length, 4);
});

test("lead-1: a DRAFT OpenAPI file whose every reference resolves and whose paths are the kit's routes, named on its page", () => {
  const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");
  const routes = ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/lead"];
  const spec = JSON.parse(read("lead-1.openapi.json"));
  assert.equal(spec.openapi, "3.1.0");
  assert.match(spec.info.title, /\(DRAFT\)$/);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...routes].sort());
  for (const r of new Set(JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [])) {
    const [, , kind, k] = JSON.parse(r).split("/");
    assert.ok(spec.components[kind]?.[k], `${r} resolves`);
  }
  const page = read("lead-1.md");
  assert.match(page, /DRAFT, not served/);
  assert.match(page, /BizPlug does not call `lead\/1` yet/);
  for (const route of routes) assert.ok(page.includes(route), `lead-1.md names ${route}`);
  const s = spec.components.schemas;
  for (const field of [...Object.keys(s.LeadRequest.properties), ...Object.keys(s.LeadAnswer.properties), ...s.LeadAnswer.properties.record.enum]) assert.ok(page.includes(`\`${field === "consent" ? "consent.statement" : field}\``), `lead-1.md names ${field}`);
  // What the kit reads is what the file says a lead may carry, and no call reads anything back.
  assert.deepEqual(Object.keys(s.LeadRequest.properties), ["lead_id", "customer", "company", "source", "message", "consent"]);
  assert.equal(s.LeadRequest.additionalProperties, false);
  assert.deepEqual(Object.entries(spec.paths).flatMap(([p, v]) => Object.keys(v as object).map((m) => `${m} ${p}`)).filter((x) => x.startsWith("get ")), ["get /v1/status"]);
});
