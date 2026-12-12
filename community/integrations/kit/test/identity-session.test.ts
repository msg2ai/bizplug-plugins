/** identity/1's sign-in page (DRAFT, §8) in the kit: a session, a one-time code, a signed result with the profile fields asked, and what is refused. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, MemoryKv, PROFILE_FIELDS, SESSION_CODE_MS, SESSION_MS, cleanProfile, createCaller, pageOnHosts, readSession, verifyJws, type IdentitySessions, type Kv } from "../src/index.ts";
import { guildAdapter, type Proof } from "../example/identity-signin.ts";
import { identity } from "../example/identity.ts";
import { bizplugKey, clock, env } from "./helpers.ts";

const AUD = "https://mcp.bizplug.ai/plugin/car-rental/acme";
const BACK = "https://www.bizplug.ai/oauth/return?state=abc";
const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);

/** A store that remembers everything written to it, to see what an adapter keeps. */
function watched(inner: Kv) {
  const written: string[] = [];
  const store: Kv = { durable: inner.durable, kind: inner.kind, get: (k) => inner.get(k), delete: (k) => inner.delete(k), set: (k, v, t) => (written.push(k, v), inner.set(k, v, t)), add: (k, v, t) => (written.push(k, v), inner.add(k, v, t)) };
  return { store, written };
}

function setup(options: Parameters<typeof guildAdapter>[0] = {}) {
  const time = clock();
  const { store, written } = watched(new MemoryKv(time.now));
  let sessions!: IdentitySessions<null, Proof>;
  const made = guildAdapter({ ...options, made: (_k, s) => (sessions = s) }).create(env(), { store, now: time.now });
  const b = createCaller({ baseUrl: "https://adapter.example", listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now, contract: "identity/1" });
  const connect = async () => (await b.call("POST", "/v1/connect", { body: { fields: { key: "demo-key" } } })).json.connection_token as string;
  const open = (token: string, over: Record<string, unknown> = {}) => b.call("POST", "/v1/session", { token, body: { request_id: "bpreq_0001abcd", audience: AUD, claims: [], profile: ["name", "email"], return_url: BACK, ...over } });
  /** The person signs in on the page and is sent back: the one-time code from the address they are sent to. */
  const signIn = async (id: string, proof: Proof) => new URL((await sessions.finish(id, proof))!).searchParams.get("code")!;
  const token = (t: string, code: unknown) => b.call("POST", "/v1/session/token", { token: t, body: { code } });
  return { time, made, b, connect, open, signIn, token, written, sessions: () => sessions };
}

test("a session request is read strictly, and the profile is a fixed list", () => {
  const ok = { request_id: "bpreq_0001abcd", audience: AUD, claims: ["member", "member"], profile: ["email", "name", "email"], return_url: BACK };
  assert.deepEqual(readSession(ok), { request_id: "bpreq_0001abcd", audience: AUD, claims: ["member"], profile: ["name", "email"], return_url: BACK });
  assert.deepEqual(readSession({ request_id: "bpreq_0001abcd", audience: AUD, return_url: BACK }).profile, [], "nothing asked is nothing shared");
  for (const [over, part] of [[{ request_id: "x" }, "request_id"], [{ audience: "http://x.example" }, "audience"], [{ claims: ["A"] }, "claims"], [{ profile: ["birthdate"] }, "profile"], [{ profile: ["photo"] }, "profile"], [{ profile: "name" }, "profile"], [{ return_url: "http://www.bizplug.ai/x" }, "return_url"], [{ return_url: "https://www.bizplug.ai/x?code=1" }, "code or error"]] as [Record<string, unknown>, string][])
    assert.throws(() => readSession({ ...ok, ...over }), says(part), JSON.stringify(over));
  assert.equal(readSession({ ...ok, return_url: "http://localhost:3000/back" }, true).return_url, "http://localhost:3000/back", "http on localhost, for a developer's machine only");
  assert.deepEqual([...PROFILE_FIELDS], ["name", "email", "phone", "address", "locale"]);
});

test("cleanProfile: only the fields asked, each as its kind; nothing else about a person passes", () => {
  const raw = {
    name: { given: " Ana <b>Maria</b> ", family: "Li", middle: "X" }, email: "ana@example.org", email_verified: "true", phone: "+1 (425) 555-1212", phone_verified: true,
    address: { line1: "1 Mill Lane", line2: "", city: "Porto", region: "Norte", postal_code: "4000-001", country: "PT", formatted: "1 Mill Lane\nPorto" }, locale: "pt_PT",
    birthdate: "1990-04-02", picture: "https://img.example/a.jpg", document_number: "X123", gender: "f",
  };
  assert.deepEqual(cleanProfile(raw, PROFILE_FIELDS), {
    name: { given: "Ana Maria", family: "Li" }, email: "ana@example.org", email_verified: false, phone: "+14255551212", phone_verified: true,
    address: { line1: "1 Mill Lane", city: "Porto", region: "Norte", postal_code: "4000-001", country: "PT" }, locale: "pt-PT",
  });
  assert.deepEqual(cleanProfile(raw, ["email"]), { email: "ana@example.org", email_verified: false }, "only true is verified, and only what was asked comes back");
  assert.deepEqual(cleanProfile(raw, []), {});
  assert.deepEqual(cleanProfile({ name: "Ana Li", email: "not an address", phone: "555-1212", address: "1 Mill Lane", locale: "x" }, PROFILE_FIELDS), {}, "what does not read as its kind is left out");
  assert.deepEqual(cleanProfile({ email: "a@b.example", phone: "+1 604 555 1234;ext=5678", name: { family: "Li" } }, PROFILE_FIELDS), { name: { family: "Li" }, email: "a@b.example", email_verified: false });
  assert.deepEqual(cleanProfile(null, PROFILE_FIELDS), {});
  assert.equal(cleanProfile({ name: { given: "x".repeat(500) } }, ["name"]).name!.given!.length, 100);
});

test("a person signs in on the page; the code is exchanged for a signed result with the fields asked and shared", async () => {
  const s = setup();
  const t = await s.connect();
  const opened = await s.open(t, { claims: ["member"], profile: ["name", "email", "phone"] });
  assert.equal(opened.status, 200, opened.text);
  assert.match(opened.json.id, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(opened.json.url, `https://adapter.example/signin/${opened.json.id}`);
  assert.equal(Date.parse(opened.json.expires_at) - s.time.now(), SESSION_MS);
  const shown = await s.made.handle(new Request(opened.json.url));
  assert.match(await shown.text(), /mcp\.bizplug\.ai asks for: member, name, email, phone/);

  // The person shares the name and the email, and refuses the phone.
  const back = await s.sessions().finish(opened.json.id, { member: "m-100", share: ["name", "email"] });
  const to = new URL(back!);
  assert.equal(to.origin + to.pathname, "https://www.bizplug.ai/oauth/return");
  assert.equal(to.searchParams.get("state"), "abc", "the return address keeps what it had");
  const out = (await s.token(t, to.searchParams.get("code"))).json;
  assert.equal(out.verified, true);
  assert.deepEqual(Object.keys(out.result), ["kind", "contract", "node_id", "request_id", "audience", "subject", "issuer", "claims", "profile", "verified_at", "valid_until"]);
  assert.deepEqual(out.result.profile, { name: { given: "Ana", family: "Li" }, email: "ana@guild.example", email_verified: true }, "a refused field is absent");
  assert.deepEqual(out.result.claims, { member: true });
  assert.deepEqual([out.result.kind, out.result.contract, out.result.node_id, out.result.request_id, out.result.audience, out.result.issuer], ["identity_result", "identity/1", "identity-signin-example", "bpreq_0001abcd", AUD, "https://guild.example"]);
  assert.equal(Date.parse(out.result.valid_until) - Date.parse(out.result.verified_at), 5 * 60_000);
  assert.ok(!JSON.stringify(out).includes("m-100") && !JSON.stringify(out).includes("1990"), "the provider's own id and what was not asked never leave the adapter");
  const v = verifyJws(out.signature.jws, { keys: [s.made.cfg.publicKey] });
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(out.result));

  // The same person at the same plug-in is the same subject; at another plug-in, another.
  const again = (await s.token(t, await s.signIn((await s.open(t)).json.id, { member: "m-100", share: [] }))).json;
  assert.equal(again.result.subject, out.result.subject);
  assert.deepEqual(again.result.profile, {});
  const other = (await s.token(t, await s.signIn((await s.open(t, { audience: "https://mcp.bizplug.ai/plugin/car-rental/other" })).json.id, { member: "m-100", share: [] }))).json;
  assert.notEqual(other.result.subject, out.result.subject);
  // Nothing about the person was written to the store in clear, and a session's entries are sealed.
  const kept = s.written.join("\n");
  for (const word of ["ana@guild.example", "m-100", "Ana", "bpreq_0001abcd", "bizplug.ai"]) assert.ok(!kept.includes(word), `${word} is not in the store in clear`);
});

test("one code, one try; a session and its code end by themselves; another connection's token opens neither", async () => {
  const s = setup();
  const t = await s.connect();
  const code = await s.signIn((await s.open(t)).json.id, { member: "m-100", share: ["name"] });
  assert.equal((await s.token(t, code)).json.verified, true);
  assert.deepEqual((await s.token(t, code)).json, { verified: false, reason: "unknown_session" }, "a code used twice");
  for (const bad of [undefined, "", "x", 5, "a".repeat(32)]) assert.equal((await s.token(t, bad)).json.reason, "unknown_session", String(bad));

  // Another connection cannot exchange the code, and its try does not spend it.
  const elsewhere = await s.connect();
  const code2 = await s.signIn((await s.open(t)).json.id, { member: "m-100", share: [] });
  assert.equal((await s.token(elsewhere, code2)).json.reason, "unknown_session");
  assert.equal((await s.token(t, code2)).json.verified, true);

  // The code waits 2 minutes, the page 10.
  const code3 = await s.signIn((await s.open(t)).json.id, { member: "m-100", share: [] });
  s.time.advance(SESSION_CODE_MS + 1);
  assert.equal((await s.token(t, code3)).json.reason, "unknown_session", "a code that waited too long");
  const late = (await s.open(t)).json;
  s.time.advance(SESSION_MS);
  assert.equal(await s.sessions().get(late.id), null);
  assert.equal(await s.sessions().finish(late.id, { member: "m-100", share: [] }), null, "a page that waited too long gives no code");
  assert.equal((await s.made.handle(new Request(late.url))).status, 404);

  // A person is sent back once: a second finish, or a finish after giving up, gives nothing.
  const once = (await s.open(t)).json;
  assert.ok(await s.sessions().finish(once.id, { member: "m-100", share: [] }));
  assert.equal(await s.sessions().finish(once.id, { member: "m-200", share: [] }), null);
  assert.equal(await s.sessions().get(once.id), null);
  const gaveUp = (await s.open(t)).json;
  const to = new URL((await s.sessions().cancel(gaveUp.id))!);
  assert.deepEqual([to.searchParams.get("error"), to.searchParams.get("code"), to.searchParams.get("state")], ["access_denied", null, "abc"]);
  assert.equal(await s.sessions().finish(gaveUp.id, { member: "m-100", share: [] }), null);
  assert.equal(await s.sessions().get("nope"), null);
});

test("a claim is proven only by yes; one the provider cannot prove is refused when the page is asked for", async () => {
  const s = setup();
  const t = await s.connect();
  const no = (await s.token(t, await s.signIn((await s.open(t, { claims: ["member"] })).json.id, { member: "m-200", share: ["name"] }))).json;
  assert.deepEqual(no, { verified: false, reason: "claim_not_proven" }, "and nothing is signed");
  const r = await s.open(t, { claims: ["age_over_21"] });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /age_over_21/);
  const gone = (await s.token(t, await s.signIn((await s.open(t)).json.id, { member: "m-999", share: [] }))).json;
  assert.deepEqual(gone, { verified: false, reason: "provider_refused" });
});

test("the page is only ever on a host the adapter names", async () => {
  assert.equal(pageOnHosts("https://id.partner.example/s/1", ["id.partner.example"]), true);
  assert.equal(pageOnHosts("https://ID.partner.example/s/1", ["id.partner.example"]), true);
  for (const url of ["https://evil.example/s/1", "http://id.partner.example/s/1", "https://id.partner.example.evil.example/", "https://id.partner.example:8443/", "https://u:p@id.partner.example/", "javascript:alert(1)", 5]) assert.equal(pageOnHosts(url, ["id.partner.example"]), false, String(url));
  // An adapter that answers a page somewhere else: no session is opened.
  const astray = setup({ pageUrl: (_base, id) => `https://elsewhere.example/signin/${id}` });
  const r = await astray.open(await astray.connect());
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
  assert.equal(astray.written.filter((k) => k.includes("identity-page")).length, 0);
  for (const url of ["http://adapter.example/signin/x", "//adapter.example/x", "not a url", "https://adapter.example:8443/signin/x"]) {
    const x = setup({ pageUrl: () => url });
    assert.equal((await x.open(await x.connect())).status, 503, url);
  }
  // Hosts the adapter names itself (its listing's identity_hosts).
  const named = setup({ hosts: ["signin.partner.example"], pageUrl: (_base, id) => `https://signin.partner.example/${id}` });
  assert.equal((await named.open(await named.connect())).status, 200);
  const own = setup({ hosts: ["signin.partner.example"] });
  assert.equal((await own.open(await own.connect())).status, 503, "the adapter's own host is not allowed once others are named");
});

test("identity/1 session routes: every call signed; an adapter serves the door it has", async () => {
  const s = setup();
  const t = await s.connect();
  assert.equal((await s.b.call("POST", "/v1/session", { token: t, signature: false, body: {} })).status, 401);
  assert.equal((await s.b.call("POST", "/v1/session/token", { token: t, signature: false, body: {} })).status, 401);
  assert.equal((await s.b.call("POST", "/v1/session/token", { body: { code: "x" } })).status, 401, "no connection token");
  assert.equal((await s.b.call("GET", "/v1/session", { token: t })).json.error.message, "Not an identity/1 call.");
  // This adapter trusts no issuer for an agent's proof.
  const ch = await s.b.call("POST", "/v1/challenge", { token: t, body: { request_id: "bpreq_0001abcd", audience: AUD, claims: [], action: { name: "book_car" } } });
  assert.deepEqual([ch.status, ch.json.error.message], [404, "This connection checks no agent's proof."]);
  assert.equal((await s.b.call("POST", "/v1/verify", { token: t, body: { nonce: "x" } })).status, 404);
  assert.equal((await s.b.call("DELETE", "/v1/connect", { token: t })).status, 200);
  assert.equal((await s.open(t)).status, 401);

  // The adapter without a page (example/identity.ts) says so.
  const time = clock();
  const plainOne = identity.create(env(), { store: new MemoryKv(time.now), now: time.now });
  const b = createCaller({ baseUrl: "https://adapter.example", listing: plainOne.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: plainOne.handle, now: time.now });
  const k = { kty: "OKP", crv: "Ed25519", x: "A".repeat(43) };
  const token = (await b.call("POST", "/v1/connect", { body: { fields: { issuers: [{ iss: "https://id.example.org", keys: [k], claims: ["member"] }] } } })).json.connection_token;
  const none = await b.call("POST", "/v1/session", { token, body: { request_id: "bpreq_0001abcd", audience: AUD, return_url: BACK } });
  assert.deepEqual([none.status, none.json.error.message], [404, "This adapter has no sign-in page."]);
  assert.equal((await b.call("POST", "/v1/session/token", { token, body: { code: "x" } })).status, 404);
});
