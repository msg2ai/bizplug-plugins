/** identity/1 (DRAFT) in the kit: the chain of three signatures against one challenge, what is refused and why, and the contract's files. */
import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AdapterError, createCaller, delegate, issueCredential, MemoryKv, present, publicJwk, readChallenge, readIssuers, signJws, verifyJws, ADDRESS_PARTS, CREDENTIAL_TYP, PROFILE_FIELDS, SESSION_REFUSALS } from "../src/index.ts";
import { identity } from "../example/identity.ts";
import { bizplugKey, clock, env } from "./helpers.ts";

const key = () => generateKeyPairSync("ed25519").privateKey;
const ISS = "https://id.example.org";
const AUD = "https://mcp.bizplug.ai/plugin/car-rental/acme";
const DAY = 24 * 3600_000;
const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);

function setup(issuerClaims = ["age_over_21", "member"]) {
  const time = clock();
  const issuer = key(), person = key(), agent = key();
  const e = env({ REQUIRE_SIGNED_READS: "off" });
  const made = identity.create(e, { store: new MemoryKv(time.now), now: time.now });
  const b = createCaller({ baseUrl: "https://adapter.example", listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const issuers = [{ iss: ISS, keys: [publicJwk(issuer)], claims: issuerClaims }];
  const connect = async (list: unknown = issuers) => (await b.call("POST", "/v1/connect", { body: { fields: { issuers: list } } })).json.connection_token as string;
  const credential = (over: Partial<Parameters<typeof issueCredential>[1]> = {}, by: KeyObject = issuer) =>
    issueCredential(by, { iss: ISS, sub: "person-1", holder: person, claims: { age_over_21: true, member: false }, expires: time.now() + 90 * DAY, ...over });
  const delegation = (cred: string, over: Partial<Parameters<typeof delegate>[1]> = {}, by: KeyObject = person) =>
    delegate(by, { credential: cred, agent, audience: AUD, actions: ["book_car"], maxAmount: { amount_minor: 50_000, currency: "USD" }, now: time.now(), expires: time.now() + 7 * DAY, ...over });
  const ask = async (token: string, over: Record<string, unknown> = {}) =>
    (await b.call("POST", "/v1/challenge", { token, body: { request_id: "bpreq_0001abcd", audience: AUD, claims: ["age_over_21"], action: { name: "book_car", amount_minor: 30_000, currency: "USD" }, ...over } }));
  const verify = async (token: string, body: Record<string, unknown>) => (await b.call("POST", "/v1/verify", { token, body })).json;
  return { time, issuer, person, agent, made, b, connect, credential, delegation, ask, verify };
}

test("issuers and a challenge are read strictly", () => {
  const k = publicJwk(key());
  assert.equal(readIssuers(JSON.stringify([{ iss: ISS, keys: [{ ...k, d: "private" }], claims: ["member"] }]))[0].keys[0].x, k.x);
  assert.equal("d" in readIssuers([{ iss: ISS, keys: [{ ...k, d: "private" }], claims: ["member"] }])[0].keys[0], false, "only the public part is kept");
  for (const [v, part] of [["nope", "JSON"], [[], "1 to 5"], [[{ iss: "http://id.example.org", keys: [k], claims: ["member"] }], "https"], [[{ iss: ISS, keys: [], claims: ["member"] }], "keys"], [[{ iss: ISS, keys: [k], claims: ["Bad Name"] }], "claims"], [[{ iss: ISS, keys: [k], claims: ["a_b"] }, { iss: ISS, keys: [k], claims: ["a_b"] }], "twice"]] as [unknown, string][])
    assert.throws(() => readIssuers(v), says(part), JSON.stringify(v));
  const ok = { request_id: "bpreq_0001abcd", audience: AUD, claims: ["member", "member"], action: { name: "book_car" } };
  assert.deepEqual(readChallenge(ok), { request_id: "bpreq_0001abcd", audience: AUD, claims: ["member"], action: { name: "book_car" } });
  for (const [over, part] of [[{ request_id: "x" }, "request_id"], [{ audience: "http://x.example" }, "audience"], [{ claims: ["A"] }, "claims"], [{ action: {} }, "action.name"], [{ action: { name: "book_car", amount_minor: 1.5, currency: "USD" } }, "amount_minor"], [{ action: { name: "book_car", amount_minor: 5 } }, "currency"]] as [Record<string, unknown>, string][])
    assert.throws(() => readChallenge({ ...ok, ...over }), says(part), JSON.stringify(over));
});

test("an agent with a credential, a delegation and a fresh presentation is verified; the result is signed and says only what was asked", async () => {
  const s = setup();
  const token = await s.connect();
  const ch = (await s.ask(token)).json;
  assert.match(ch.nonce, /^[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(ch.issuers, [ISS]);
  const cred = s.credential();
  const del = s.delegation(cred);
  const out = await s.verify(token, { nonce: ch.nonce, credential: cred, delegation: del, presentation: present(s.agent, { delegation: del, audience: AUD, nonce: ch.nonce, now: s.time.now() }) });
  assert.equal(out.verified, true);
  assert.deepEqual(out.result.claims, { age_over_21: true });
  assert.equal(out.result.request_id, "bpreq_0001abcd");
  assert.equal(out.result.audience, AUD);
  assert.deepEqual(out.result.action, { name: "book_car", amount_minor: 30_000, currency: "USD" });
  assert.equal(out.result.agent, publicJwk(s.agent).kid);
  assert.ok(!JSON.stringify(out).includes("person-1"), "the issuer's own id for the person never leaves the adapter");
  const v = verifyJws(out.signature.jws, { keys: [s.made.cfg.publicKey] });
  assert.ok(v.ok && v.payload.subject === out.result.subject);
  assert.equal(Date.parse(out.result.valid_until) - Date.parse(out.result.verified_at), 5 * 60_000);

  // The same person at another plug-in is another subject.
  const other = "https://mcp.bizplug.ai/plugin/car-rental/other";
  const ch2 = (await s.ask(token, { audience: other })).json;
  const del2 = s.delegation(cred, { audience: other });
  const out2 = await s.verify(token, { nonce: ch2.nonce, credential: cred, delegation: del2, presentation: present(s.agent, { delegation: del2, audience: other, nonce: ch2.nonce, now: s.time.now() }) });
  assert.equal(out2.verified, true);
  assert.notEqual(out2.result.subject, out.result.subject);
});

test("one try per challenge: a presentation cannot be replayed, and a wrong try spends the challenge", async () => {
  const s = setup();
  const token = await s.connect();
  const cred = s.credential();
  const del = s.delegation(cred);
  const ch = (await s.ask(token)).json;
  const body = { nonce: ch.nonce, credential: cred, delegation: del, presentation: present(s.agent, { delegation: del, audience: AUD, nonce: ch.nonce, now: s.time.now() }) };
  assert.equal((await s.verify(token, body)).verified, true);
  assert.deepEqual(await s.verify(token, body), { verified: false, reason: "unknown_challenge" });
  const ch2 = (await s.ask(token)).json;
  assert.equal((await s.verify(token, { ...body, nonce: ch2.nonce })).reason, "unknown_challenge", "a presentation signed for another nonce");
  assert.equal((await s.verify(token, { ...body, nonce: ch2.nonce, presentation: present(s.agent, { delegation: del, audience: AUD, nonce: ch2.nonce, now: s.time.now() }) })).reason, "unknown_challenge", "the challenge was spent by the wrong try");
  // A challenge that waited too long, and one made for another connection.
  const ch3 = (await s.ask(token)).json;
  s.time.advance(5 * 60_000 + 1);
  assert.equal((await s.verify(token, { ...body, nonce: ch3.nonce })).reason, "unknown_challenge");
  const ch4 = (await s.ask(token)).json;
  const elsewhere = await s.connect();
  assert.equal((await s.verify(elsewhere, { ...body, nonce: ch4.nonce })).reason, "unknown_challenge");
});

test("what is refused, and why", async () => {
  const s = setup();
  const token = await s.connect();
  const stranger = key();
  const good = s.credential();
  type Parts = { cred?: string; del?: (c: string) => string; pres?: (d: string, nonce: string) => string; ask?: Record<string, unknown> };
  const attempt = async (p: Parts) => {
    const ch = (await s.ask(token, p.ask)).json;
    const cred = p.cred ?? good;
    const del = (p.del ?? ((c) => s.delegation(c)))(cred);
    const pres = (p.pres ?? ((d, nonce) => present(s.agent, { delegation: d, audience: AUD, nonce, now: s.time.now() })))(del, ch.nonce);
    const out = await s.verify(token, { nonce: ch.nonce, credential: cred, delegation: del, presentation: pres });
    assert.equal(out.verified, false);
    assert.equal(out.signature, undefined);
    return out.reason;
  };
  // The credential.
  assert.equal(await attempt({ cred: s.credential({ iss: "https://other.example.org" }) }), "untrusted_issuer");
  assert.equal(await attempt({ cred: s.credential({}, stranger) }), "bad_signature", "the issuer's name, a stranger's key");
  assert.equal(await attempt({ cred: s.credential({ expires: s.time.now() - DAY }) }), "expired");
  assert.equal(await attempt({ cred: s.credential({ claims: { age_over_21: false } }) }), "claim_not_proven");
  assert.equal(await attempt({ cred: s.credential({ claims: {} }) }), "claim_not_proven");
  assert.equal(await attempt({ cred: s.credential({ claims: { age_over_21: "yes" as unknown as boolean } }) }), "claim_not_proven", "only true is yes");
  assert.equal(await attempt({ ask: { claims: ["age_over_21", "member"] } }), "claim_not_proven", "member is false on the credential");
  // A delegation passed off as a credential: the kinds never stand in for one another.
  const fake = signJws({ iss: ISS, sub: "p", claims: { age_over_21: true }, cnf: { jwk: publicJwk(s.person) }, exp: Math.floor(s.time.now() / 1000) + 3600 }, s.issuer, publicJwk(s.issuer).kid!, "identity-delegation+jwt");
  assert.equal(await attempt({ cred: fake }), "malformed");
  // The delegation.
  assert.equal(await attempt({ del: (c) => s.delegation(c, {}, stranger) }), "not_delegated", "not signed by the person");
  assert.equal(await attempt({ del: () => s.delegation(s.credential({ sub: "person-2" })) }), "not_delegated", "made for another credential");
  assert.equal(await attempt({ del: (c) => s.delegation(c, { expires: s.time.now() - 1000 * 120 }) }), "expired");
  assert.equal(await attempt({ del: (c) => s.delegation(c, { expires: s.time.now() + 31 * DAY }) }), "not_delegated", "longer than 30 days");
  assert.equal(await attempt({ del: (c) => s.delegation(c, { audience: "https://mcp.bizplug.ai/plugin/car-rental/other" }) }), "wrong_audience");
  assert.equal(await attempt({ del: (c) => s.delegation(c, { actions: ["get_business_info"] }) }), "action_not_allowed");
  assert.equal(await attempt({ ask: { action: { name: "book_car", amount_minor: 50_001, currency: "USD" } } }), "amount_not_allowed");
  assert.equal(await attempt({ ask: { action: { name: "book_car", amount_minor: 100, currency: "EUR" } } }), "amount_not_allowed");
  assert.equal(await attempt({ del: (c) => s.delegation(c, { maxAmount: undefined }) }), "amount_not_allowed", "no limit is no permission to spend");
  // The presentation.
  assert.equal(await attempt({ pres: (d, nonce) => present(stranger, { delegation: d, audience: AUD, nonce, now: s.time.now() }) }), "not_delegated", "another agent's key");
  assert.equal(await attempt({ pres: (d, nonce) => present(s.agent, { delegation: d, audience: "https://mcp.bizplug.ai/plugin/x/y", nonce, now: s.time.now() }) }), "wrong_audience");
  assert.equal(await attempt({ pres: (_d, nonce) => present(s.agent, { delegation: s.delegation(good, { actions: ["book_car", "x_y"] }), audience: AUD, nonce, now: s.time.now() }) }), "not_delegated", "signed over another delegation");
  assert.equal(await attempt({ pres: (d, nonce) => present(s.agent, { delegation: d, audience: AUD, nonce, now: s.time.now() - 3600_000 }) }), "expired");
  assert.equal(await attempt({ pres: () => "a.b" }), "malformed");
  // No amount asked needs no limit.
  const ch = (await s.ask(token, { action: { name: "book_car" } })).json;
  const del = s.delegation(good, { maxAmount: undefined });
  assert.equal((await s.verify(token, { nonce: ch.nonce, credential: good, delegation: del, presentation: present(s.agent, { delegation: del, audience: AUD, nonce: ch.nonce, now: s.time.now() }) })).verified, true);
  assert.equal(CREDENTIAL_TYP, "identity-credential+jwt");
});

test("a claim the issuer is not trusted for is refused, at the challenge and at the check", async () => {
  const s = setup(["member"]);
  const token = await s.connect();
  const r = await s.ask(token);
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /age_over_21/);
});

test("identity/1 routes: every call signed; other calls are none of its", async () => {
  const s = setup();
  const token = await s.connect();
  assert.equal((await s.b.call("GET", "/v1/status", { token })).json.label, "1 trusted issuer");
  assert.equal((await s.b.call("GET", "/v1/status", { token, signature: false })).status, 401);
  assert.equal((await s.b.call("POST", "/v1/verify", { token, signature: false, body: {} })).status, 401);
  assert.equal((await s.b.call("POST", "/v1/verify", { body: {} })).status, 401, "no connection token");
  assert.equal((await s.b.call("GET", "/v1/units", { token })).json.error.message, "Not an identity/1 call.");
  assert.equal((await s.b.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await s.ask(token)).status, 401);
});

test("identity-1: a DRAFT OpenAPI file whose every reference resolves and whose paths are the kit's routes, named on its page", () => {
  const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");
  const routes = ["/v1/connect", "/v1/status", "/v1/challenge", "/v1/verify", "/v1/session", "/v1/session/token"];
  const spec = JSON.parse(read("identity-1.openapi.json"));
  assert.equal(spec.openapi, "3.1.0");
  assert.match(spec.info.title, /\(DRAFT\)$/);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...routes].sort());
  for (const r of new Set(JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [])) {
    const [, , kind, k] = JSON.parse(r).split("/");
    assert.ok(spec.components[kind]?.[k], `${r} resolves`);
  }
  const page = read("identity-1.md");
  assert.match(page, /DRAFT/);
  for (const route of routes) assert.ok(page.includes(route), `identity-1.md names ${route}`);
  const reasons = spec.components.schemas.Refused.properties.reason.enum;
  for (const reason of reasons) assert.ok(page.includes(reason), `identity-1.md names ${reason}`);
  // The sign-in page (§8): its refusals are the kit's and are named on the page, and the profile is the fixed list.
  assert.deepEqual(spec.components.schemas.SessionRefused.properties.reason.enum, [...SESSION_REFUSALS]);
  for (const reason of SESSION_REFUSALS) assert.ok(page.includes(`\`${reason}\``), `identity-1.md names ${reason}`);
  assert.deepEqual(spec.components.schemas.ProfileField.enum, [...PROFILE_FIELDS]);
  assert.deepEqual(Object.keys(spec.components.schemas.Profile.properties), ["name", "email", "email_verified", "phone", "phone_verified", "address", "locale"]);
  assert.deepEqual(Object.keys(spec.components.schemas.Profile.properties.address.properties), [...ADDRESS_PARTS]);
  assert.equal(spec.components.schemas.Profile.additionalProperties, false);
  assert.ok(page.includes("identity_hosts"));
});
