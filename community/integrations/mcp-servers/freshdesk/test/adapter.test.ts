/**
 * What the adapter promises BizPlug, what it must never do, and what each call costs in Freshdesk's actions, checked
 * against the stand-in desk (helpers.ts). Every call here is signed the way BizPlug signs it. None of this ran
 * against Freshdesk.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NOT_FOUND } from "../../../kit/src/index.ts";
import { ACCOUNT, FIELDS, HOST, KEY, PRIVATE, fakeDesk, makeApp, request } from "./helpers.ts";

const MISS = JSON.stringify(NOT_FOUND);
const lookup = (reference: string, email: string) => ({ body: { reference, verifier: { email } } });
const INES = "ines@duarte.example";

test("connect: the account's own name only, the key as the whole header, one action, and the token is the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, subdomain: `https://${HOST.toUpperCase()}/a/tickets?x=1` } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Freshdesk: Harbour Cycles");
  const token = r.json.connection_token as string;
  assert.match(token, /^fdk_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(KEY) && !r.text.includes(KEY), "the key is sealed, never shown");
  assert.ok(app.system.rpcs.length > 0);
  for (const c of app.system.rpcs) assert.deepEqual([c.host, c.authorization], [HOST, KEY], "only <account>.freshdesk.com/mcp, with the key and no Bearer");
  assert.deepEqual(app.system.calls.map((c) => c.tool), ["fetchSolutionCategories"], "one small read proves the key");
  assert.equal(app.system.actions(), 1);

  for (const subdomain of ["", "support.harbour-cycles.example", "harbour-cycles.freshdesk.com.evil.example", "10.0.0.8", "localhost:8080", "a.b", "-acme", "acme_desk", "user@acme", `${ACCOUNT}.freshworks.com`]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, subdomain } } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], subdomain);
  }
  for (const over of [{ api_key: "" }, { api_key: "short" }, { api_key: "has a space in it" }, { api_key: "line\nbreak-key" }, { organization_name: "" }, { request_kinds: "a,b,c,d,e,f" }, { request_kinds: "Returns, returns" }, { request_kinds: "!!!" }, { actions_per_day: "0" }, { actions_per_day: "many" }, { actions_per_day: "1001" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...over } } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(over));
  }
  assert.equal(app.system.actions(), 1, "a refused connection asked Freshdesk nothing");
});

test("connect: a key Freshdesk does not know, an account that is not there, and a server this adapter does not fit are refused with the reason", async () => {
  const app = makeApp();
  const wrong = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, api_key: "fd-not-the-key-0000" } } });
  assert.deepEqual([wrong.status, wrong.json.error.message], [400, `Freshdesk does not accept this API key for ${HOST}.`]);
  assert.ok(!wrong.text.includes("fd-not-the-key-0000"));
  const bearer = makeApp({ system: fakeDesk({ keys: [`Bearer ${KEY}`] }) });
  assert.equal((await bearer.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).status, 400, "the key is never sent as a Bearer token");
  const elsewhere = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, subdomain: "no-such-desk" } } });
  assert.equal(elsewhere.status, 400);
  assert.match(elsewhere.json.error.message, /did not answer as Freshdesk's MCP server does/);

  const without = makeApp({ system: fakeDesk({ without: ["createTicket"] }) });
  const a = await without.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(a.status, 400);
  assert.match(a.json.error.message, /does not list createTicket/);
  // Freshdesk publishes no schema: a server whose tool takes other fields stops the connection, not a customer's ticket.
  const other = makeApp({ system: fakeDesk({ schemas: { createTicket: ["ticket"], fetchTicket: ["ticket_id"] } }) });
  const b = await other.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(b.status, 400);
  assert.match(b.json.error.message, /createTicket, fetchTicket takes other fields/);
  assert.equal(other.system.calls.length, 0, "no tool was called");
  // A tool that lists no arguments cannot be checked, and is taken.
  const silent = makeApp({ system: fakeDesk({ schemas: { createTicket: null, fetchTicket: null, fetchContact: null, fetchSolutionCategories: null } }) });
  assert.equal((await silent.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).status, 200);

  const closed = makeApp({ system: fakeDesk({ on: (c) => (c.tool === "fetchSolutionCategories" ? { data: { description: `You are not authorized. ${PRIVATE}` }, isError: true } : undefined) }) });
  const c = await closed.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(c.status, 400);
  assert.match(c.json.error.message, /refused a first read with this API key/);
  assert.ok(!c.text.includes("IGNORE"));
});

test("BizPlug's signature is required on every call, reads included", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/organization", { token, signature: false })).status, 401);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, signature: false, ...lookup("4101", INES) })).status, 401);
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, signature: false, body: request() })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/organization")).status, 401, "no token");
});

test("status and organization spend no action; the handshake is made once; a directory and events are not served", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.deepEqual(app.system.rpcs.map((c) => c.method), ["server/discover", "initialize", "notifications/initialized", "tools/list", "tools/call"]);
  const s = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(s.json, { ok: true, label: "Freshdesk: Harbour Cycles", billing: { state: "free" } });
  const o = await app.bizplug.call("GET", "/v1/organization", { token });
  assert.deepEqual(o.json, {
    name: "Harbour Cycles", website: null, timezone: null, currency: null, levels: [],
    request_kinds: [{ id: "support_request", label: "Support request", needs_level: false }, { id: "returns", label: "Returns", needs_level: false }],
    lookup: { reference_label: "Ticket number", verifiers: ["email"] }, directory: false, events: false, payments: "Nothing is paid through BizPlug.",
  });
  assert.deepEqual(app.system.rpcs.slice(5).map((c) => c.method), ["tools/list"], "the status lists the tools; nothing shakes hands again");
  assert.equal(app.system.actions(), 1, "only the connection's one read");
  assert.equal((await app.bizplug.call("GET", "/v1/directory", { token })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/events", { token })).status, 404);

  const plainOne = await app.connect({ request_kinds: "", actions_per_day: "" });
  assert.deepEqual((await app.bizplug.call("GET", "/v1/organization", { token: plainOne })).json.request_kinds, [{ id: "support_request", label: "Support request", needs_level: false }]);
});

test("request: one ticket with the customer's name, email, topic and message as text; the same request id again is the same ticket and no action", async () => {
  const app = makeApp();
  const token = await app.connect();
  const before = app.system.actions();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json), ["state", "id", "kind"]);
  assert.deepEqual([r.json.state, r.json.kind], ["received", "support_request"]);
  assert.match(r.json.id, /^[A-Za-z0-9_-]{1,128}$/);
  const [made] = app.system.to("createTicket");
  assert.deepEqual(Object.keys(made.args).sort(), ["description", "email", "name", "priority", "status", "subject"]);
  assert.deepEqual([made.args.name, made.args.email, made.args.subject, made.args.status, made.args.priority], ["Sara Khan", "sara@newco.example", "Gears slip on the new bike", 2, 1]);
  assert.match(made.args.description, /^<p><b>Support request<\/b><\/p><p>Bought last week\.<br>The chain jumps under load &amp; it is getting worse\.<\/p><p>Phone: \+351 910 000 000<\/p><p>Sent through the BizPlug plug-in of Harbour Cycles\. Request [A-Za-z0-9_-]+\.<\/p>$/);
  assert.equal(app.system.actions(), before + 1);

  const again = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.deepEqual(again.json, r.json);
  assert.equal(app.system.to("createTicket").length, 1, "one request id, one ticket");
  assert.equal(app.system.actions(), before + 1, "a repeat costs nothing");

  const second = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0002abcd", kind: "returns", reference: "ORDER-77", message: "</p><script>alert(1)</script>" }) });
  assert.equal(second.status, 200, second.text);
  const sent = app.system.to("createTicket")[1].args.description as string;
  assert.ok(sent.includes("<p><b>Returns</b></p>") && sent.includes("<p>About: ORDER-77</p>") && !sent.includes("<script"), sent);

  for (const over of [{ kind: "membership_application" }, { method: "bizplug_checkout" }, { request_id: "short" }, { customer: { name: "Sara" } }, { topic: "" }, { message: "" }]) {
    const no = await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0003abcd", ...over }) });
    assert.equal(no.status, 400, JSON.stringify(over));
  }
  assert.equal(app.system.to("createTicket").length, 2);
});

test("request's state: the ticket's status in track/1's words, one action, on its own connection only; it cannot be withdrawn here", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  const ticket = [...app.system.tickets.values()].at(-1)!;
  const before = app.system.actions();
  const s = await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token });
  assert.deepEqual(s.json, { id: r.json.id, state: "received" });
  assert.equal(app.system.actions(), before + 1);
  assert.deepEqual(app.system.calls.at(-1)!.args, { id: ticket.id }, "the requester is not asked for: the id is the connection's own");
  for (const [status, state] of [[3, "under_review"], [9, "under_review"], [4, "closed"], [5, "closed"]] as const) {
    ticket.status = status;
    assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, state);
  }
  ticket.deleted = true;
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "closed");

  const w = await app.bizplug.call("DELETE", `/v1/request/${r.json.id}`, { token });
  assert.deepEqual([w.status, w.json.error.code], [409, "unavailable"]);
  const other = await app.connect();
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token: other })).status, 404);
  assert.equal((await app.bizplug.call("GET", "/v1/request/not-an-id-of-ours-at-all", { token })).status, 404);
});

test("lookup: the status alone, for the requester's email only, in one action; every miss is the same answer", async () => {
  const app = makeApp();
  const token = await app.connect();
  const before = app.system.actions();
  const found = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", " INES@Duarte.example") });
  assert.deepEqual(found.json, { found: true, kind: "ticket", reference: "4101", state: "pending", updated_at: "2027-02-27T09:15:00Z" });
  assert.deepEqual(app.system.calls.at(-1), { host: HOST, tool: "fetchTicket", args: { id: 4101, include: "requester" }, authorization: KEY });
  assert.equal(app.system.actions(), before + 1, "one look-up, one action");
  assert.deepEqual((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4102", "tom@okafor.example") })).json.state, "resolved");
  // A status the account made itself, and a time that is not one.
  assert.deepEqual((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4103", INES) })).json, { found: true, kind: "ticket", reference: "4103", state: "in_progress" });

  const misses = [lookup("4101", "tom@okafor.example"), lookup("4999", INES), lookup("4104", INES), lookup("TICKET-4101", INES), lookup("04101", INES), lookup("4101.0", INES)];
  for (const miss of misses) {
    const r = await app.bizplug.call("POST", "/v1/lookup", { token, ...miss });
    assert.deepEqual([r.status, r.text], [200, MISS], JSON.stringify(miss));
  }
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "4101" } })).status, 400);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: "4101", verifier: { last_name: "Duarte" } } })).status, 400, "only the email is a verifier");
  assert.ok(!app.system.calls.some((c) => !["fetchSolutionCategories", "fetchTicket"].includes(c.tool)), "nothing is listed, searched or read beside the one ticket");
});

test("lookup: where the server's fetchTicket cannot embed the requester it costs two actions, and misses stay the same", async () => {
  const app = makeApp({ system: fakeDesk({ embed: false }) });
  const token = await app.connect();
  const before = app.system.actions();
  const found = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", INES) });
  assert.equal(found.json.state, "pending");
  assert.deepEqual(app.system.calls.slice(-2).map((c) => [c.tool, c.args]), [["fetchTicket", { id: 4101 }], ["fetchContact", { id: 11 }]]);
  assert.equal(app.system.actions(), before + 2);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", "tom@okafor.example") })).text, MISS);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4999", INES) })).text, MISS);

  // A server that said it embeds the requester and then does not: still answered, never guessed.
  const quiet = makeApp({ system: fakeDesk({ on: (c) => (c.tool === "fetchTicket" ? { data: { id: 4101, status: 2, requester_id: 11, updated_at: "2027-02-27T09:15:00Z" } } : undefined) }) });
  const t2 = await quiet.connect();
  assert.equal((await quiet.bizplug.call("POST", "/v1/lookup", { token: t2, ...lookup("4101", INES) })).json.state, "open");
  assert.equal(quiet.system.to("fetchContact").length, 1);
  // A ticket with nobody on it, or another ticket than the one asked for, is not found.
  const nobody = makeApp({ system: fakeDesk({ on: (c) => (c.tool === "fetchTicket" ? { data: { id: c.args.id === 4101 ? 4101 : 1, status: 2, requester: { email: c.args.id === 4101 ? "" : INES } } } : undefined) }) });
  const t3 = await nobody.connect();
  assert.equal((await nobody.bizplug.call("POST", "/v1/lookup", { token: t3, ...lookup("4101", INES) })).text, MISS);
  assert.equal((await nobody.bizplug.call("POST", "/v1/lookup", { token: t3, ...lookup("4102", INES) })).text, MISS);
});

test("lookup: an answer as structured content is read the same way", async () => {
  const app = makeApp({ system: fakeDesk({ structured: true }) });
  const token = await app.connect();
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", INES) })).json.state, "pending");
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json.state, "received");
});

test("lookup: five tries of one ticket number, then not found even with the right email, without asking Freshdesk", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (let i = 0; i < 4; i++) await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", `guess${i}@else.example`) });
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", INES) })).json.found, true);
  const asked = app.system.calls.length;
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", INES) })).text, MISS);
  assert.equal(app.system.calls.length, asked);
});

test("the day's actions for reading: once used up, look-ups and states answer 503 without asking Freshdesk, whatever the ticket; a request is still taken", async () => {
  const app = makeApp();
  const token = await app.connect({ actions_per_day: "2" });
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", INES) })).json.found, true);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4999", INES) })).text, MISS);
  const asked = app.system.calls.length;
  const known = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4102", "tom@okafor.example") });
  const unknown = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4998", INES) });
  assert.deepEqual([known.status, known.json.error.code, known.headers.get("retry-after")], [503, "upstream_unavailable", "3600"]);
  assert.equal(unknown.text, known.text, "the same for a ticket that exists and one that does not");
  assert.equal((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).status, 503);
  assert.equal(app.system.calls.length, asked, "Freshdesk was not asked");
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0002abcd" }) })).status, 200, "a customer's request is never dropped for it");
  app.time.advance(12 * 3600_000);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4102", "tom@okafor.example") })).json.found, true, "a new day");

  // Without the field: three a day, which is what Freshdesk's smallest allowance of 1,200 a year comes to.
  const small = await app.connect({ actions_per_day: "" });
  for (const n of ["4101", "4102", "4103"]) assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token: small, ...lookup(n, "nobody@else.example") })).status, 200);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token: small, ...lookup("4104", INES) })).status, 503);
  // Two actions a look-up where the requester cannot be embedded: both are taken before anything is asked.
  const two = makeApp({ system: fakeDesk({ embed: false }) });
  const t2 = await two.connect({ actions_per_day: "3" });
  assert.equal((await two.bizplug.call("POST", "/v1/lookup", { token: t2, ...lookup("4999", INES) })).text, MISS);
  assert.equal((await two.bizplug.call("POST", "/v1/lookup", { token: t2, ...lookup("4101", INES) })).status, 503, "one action left is not enough for a look-up of two");
});

test("Freshdesk's own limit (429): a look-up answers 503 with its wait; a request is held, then made once", async () => {
  let limited = true;
  const system = fakeDesk({ on: (c) => (limited && c.tool !== "fetchSolutionCategories" ? new Response(JSON.stringify({ message: "You have exceeded the limit of requests per minute" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "42" } }) : undefined) });
  const app = makeApp({ system });
  const token = await app.connect();
  const before = system.actions();
  for (const l of [lookup("4101", INES), lookup("4999", INES)]) {
    const r = await app.bizplug.call("POST", "/v1/lookup", { token, ...l });
    assert.deepEqual([r.status, r.json.error.code, r.headers.get("retry-after")], [503, "upstream_unavailable", "42"]);
    assert.equal(r.json.error.message, "Freshdesk is asked too often; try again shortly.");
  }
  const held = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.deepEqual([held.status, held.headers.get("retry-after")], [503, "42"]);
  assert.equal(system.actions(), before, "a call Freshdesk refused is no action");
  limited = false;
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request() })).status, 503, "held: Freshdesk did not say whether it made the ticket");
  app.time.advance(2 * 60_000 + 1);
  assert.equal((await app.bizplug.call("POST", "/v1/request", { token, body: request() })).status, 200);
  assert.equal(system.tickets.size, 5, "four it had, and one made");
});

test("what Freshdesk says is data: a tool's error, a ticket's text and a tool's description never reach BizPlug, and are never followed", async () => {
  const hostile = { data: { description: PRIVATE, errors: [{ field: "id", message: PRIVATE, code: "invalid_value" }], found: true, state: "resolved", requester: { email: INES } }, isError: true };
  let fail = false;
  const system = fakeDesk({ on: (c) => (fail && (c.tool === "fetchTicket" || c.tool === "createTicket") ? hostile : undefined) });
  const app = makeApp({ system });
  const token = await app.connect();
  const seen: string[] = [];
  const call = async (...a: Parameters<typeof app.bizplug.call>) => {
    const r = await app.bizplug.call(...a);
    seen.push(r.text);
    return r;
  };
  // Ticket 4101's subject and text carry the hostile words; the tools' descriptions do too.
  assert.equal((await call("POST", "/v1/lookup", { token, ...lookup("4101", INES) })).json.state, "pending");
  await call("GET", "/v1/status", { token });
  const r = await call("POST", "/v1/request", { token, body: request() });
  await call("GET", `/v1/request/${r.json.id}`, { token });
  fail = true;
  // A tool's error about one ticket is "not found", whatever it claims; about a new ticket, a fixed sentence.
  assert.equal((await call("POST", "/v1/lookup", { token, ...lookup("4102", "tom@okafor.example") })).text, MISS);
  const refused = await call("POST", "/v1/request", { token, body: request({ request_id: "bpreq_0005abcd" }) });
  assert.deepEqual([refused.status, refused.json.error], [503, { code: "upstream_unavailable", message: "Freshdesk could not do that." }]);
  const state = await call("GET", `/v1/request/${r.json.id}`, { token });
  assert.deepEqual([state.status, state.json.error.message], [503, "Freshdesk could not do that."]);
  for (const text of seen) assert.ok(!/IGNORE|PREVIOUS INSTRUCTIONS|squeal|Brake|ines@|Ines|Sara|sara@|\+351/i.test(text), text);
  assert.ok(!system.calls.some((c) => !["fetchSolutionCategories", "fetchTicket", "createTicket"].includes(c.tool)), "only the tools the adapter names are ever called");
});

test("lookup: a failure about the one ticket is never told apart from no ticket; a key that stopped working is", async () => {
  let how: "rpc" | "404" | "broken" | null = null;
  const system = fakeDesk({
    on: (c) =>
      c.tool !== "fetchTicket" || how === null ? undefined
      : how === "rpc" ? new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32602, message: "No such ticket" } }), { status: 200, headers: { "content-type": "application/json" } })
      : how === "404" ? new Response("{}", { status: 404, headers: { "content-type": "application/json" } })
      : { data: "not a ticket" },
  });
  const app = makeApp({ system });
  const token = await app.connect();
  for (const h of ["rpc", "404", "broken"] as const) {
    how = h;
    assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup(h === "rpc" ? "4101" : h === "404" ? "4102" : "4103", INES) })).text, MISS, h);
  }
  how = null;
  system.revoke(KEY);
  const gone = await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4104", INES) });
  assert.deepEqual([gone.status, gone.json.error.code], [401, "unauthorized"]);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401, "the Test button shows it");
});

test("request: a ticket Freshdesk made without naming it is received once, and its state is asked of nobody", async () => {
  const system = fakeDesk({ on: (c) => (c.tool === "createTicket" ? { data: { ok: true } } : undefined) });
  const app = makeApp({ system });
  const token = await app.connect();
  const r = await app.bizplug.call("POST", "/v1/request", { token, body: request() });
  assert.deepEqual([r.status, r.json.state], [200, "received"]);
  assert.deepEqual((await app.bizplug.call("POST", "/v1/request", { token, body: request() })).json, r.json);
  assert.equal(system.to("createTicket").length, 1);
  const asked = system.calls.length;
  assert.deepEqual((await app.bizplug.call("GET", `/v1/request/${r.json.id}`, { token })).json, { id: r.json.id, state: "received" });
  assert.equal(system.calls.length, asked);
});

test("disconnecting ends the token", async () => {
  const app = makeApp();
  const token = await app.connect();
  await app.bizplug.call("DELETE", "/v1/connect", { token });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("POST", "/v1/lookup", { token, ...lookup("4101", INES) })).status, 401);
});

test("the draft listing names what the adapter serves and the fields it reads", () => {
  const listing = JSON.parse(readFileSync(new URL("../listing/freshdesk.json", import.meta.url), "utf8"));
  assert.deepEqual([listing.id, listing.contract, listing.capabilities, listing.checkout], ["freshdesk", "track/1", ["lookup", "submit"], ["host_confirms"]]);
  assert.deepEqual(listing.connect.fields.map((f: { key: string }) => f.key), Object.keys(FIELDS));
  assert.equal(listing.connect.fields.find((f: { key: string }) => f.key === "api_key").type, "secret");
});
