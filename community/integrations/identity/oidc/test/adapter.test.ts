/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in provider (helpers.ts).
 * Every call here is signed the way BizPlug signs it; a person's browser is a plain GET.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SESSION_CODE_MS, SESSION_MS, pageOnHosts, verifyJws } from "../../../kit/src/index.ts";
import { challengeOf, checkIdToken, outside, profileOf, scopesFor } from "../src/system.ts";
import { AUDIENCE, BASE, CLIENT, FIELDS, ISSUER, PEOPLE, makeApp, strangerKey } from "./helpers.ts";

const refusal = (reason: string) => ({ verified: false, reason });

test("connect: an issuer, a client id and its secret; the provider's own document is read before a token is made", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json), ["connection_token", "label"]);
  assert.equal(r.json.label, "OpenID Connect: id.example.org");
  const token = r.json.connection_token as string;
  assert.match(token, /^oid_[A-Za-z0-9_-]+$/);
  assert.ok(!token.includes(CLIENT.secret) && !r.text.includes(CLIENT.secret), "the secret is sealed in the token and said nowhere");
  assert.deepEqual(app.system.calls.map((c) => [c.method, c.url]), [["GET", `${ISSUER}/.well-known/openid-configuration`]], "the issuer's own path, then /.well-known/openid-configuration");
  assert.deepEqual((await app.bizplug.call("GET", "/v1/status", { token })).json, { ok: true, label: "OpenID Connect: id.example.org", billing: { state: "free" } });
  assert.ok(app.written.length > 0 && app.written.every((entry) => !entry.includes("identity-")), "connecting keeps nothing but which signatures were used");
  for (const fields of [{}, { ...FIELDS, issuer: "" }, { ...FIELDS, issuer: "http://id.example.org/realms/main" }, { ...FIELDS, issuer: "https://10.0.0.8/realms/main" }, { ...FIELDS, issuer: "https://localhost/realms/main" }, { ...FIELDS, issuer: "https://id.example.org:8443/realms/main" }, { ...FIELDS, issuer: "https://user:pw@id.example.org/realms/main" }, { ...FIELDS, issuer: `${ISSUER}?x=1` }, { ...FIELDS, issuer: "https://id.example.org/other" }, { ...FIELDS, client_id: "" }, { ...FIELDS, client_secret: "" }, { ...FIELDS, client_secret: "line\nbreak" }, { ...FIELDS, claims: "Not A Claim" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.deepEqual([no.status, no.json.error.code], [400, "invalid_request"], JSON.stringify(fields));
    assert.ok(!no.text.includes(CLIENT.secret));
  }
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false })).status, 401);
});

test("connect: an issuer spelled with a closing slash more or less is the provider's own spelling; another issuer in the document is refused", async () => {
  const slashed = makeApp({ provider: ({ issuer: "https://tenant.id.example.org/" }) });
  const token = await slashed.connect({ issuer: "https://tenant.id.example.org" });
  assert.equal(slashed.system.calls[0].url, "https://tenant.id.example.org/.well-known/openid-configuration");
  const out = (await slashed.signIn(token)).answer;
  assert.equal(out.result.issuer, "https://tenant.id.example.org/", "as the ID token spells it");
  const lying = makeApp({ provider: ({ doc: (d) => ({ ...d, issuer: "https://someone-else.example" }) }) });
  const r = await lying.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.deepEqual([r.status, /another issuer/.test(r.json.error.message)], [400, true]);
});

test("connect: every address in the provider's document is untrusted; no redirect is followed and a large answer is not read", async () => {
  const bad = (doc: (d: Record<string, unknown>) => Record<string, unknown>) => makeApp({ provider: ({ doc }) }).bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  for (const [name, value] of [["authorization_endpoint", "http://id.example.org/authorize"], ["authorization_endpoint", "javascript:alert(1)"], ["token_endpoint", "https://127.0.0.1/token"], ["token_endpoint", "https://id.example.org:444/token"], ["jwks_uri", "https://localhost/keys"], ["jwks_uri", undefined], ["userinfo_endpoint", "ftp://id.example.org/u"], ["response_types_supported", ["id_token"]], ["code_challenge_methods_supported", ["plain"]], ["token_endpoint_auth_methods_supported", ["private_key_jwt"]], ["id_token_signing_alg_values_supported", ["HS256", "none"]]] as [string, unknown][]) {
    const r = await bad((d) => ({ ...d, [name]: value }));
    assert.deepEqual([r.status, r.json.error.code], [400, "invalid_request"], `${name}: ${String(value)}`);
  }
  const moved = makeApp({ provider: ({ on: () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/.well-known/openid-configuration" } }) }) });
  const r = await moved.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.deepEqual([r.status, r.json.error.code, moved.system.calls.length], [503, "upstream_unavailable", 1], "the redirect is not followed");
  const huge = makeApp({ provider: ({ on: () => new Response(JSON.stringify({ issuer: ISSUER, pad: "x".repeat(300_000) }), { headers: { "content-type": "application/json" } }) }) });
  assert.equal((await huge.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).status, 503);
  const html = makeApp({ provider: ({ on: () => new Response("<html>hello</html>", { headers: { "content-type": "text/html" } }) }) });
  assert.equal((await html.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).status, 400);
  const down = makeApp({ provider: ({ on: () => { throw new Error(`secret ${CLIENT.secret}`); } }) });
  const d = await down.bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  assert.ok(d.status === 503 && !d.text.includes("secret"));
});

test("a person signs in at the provider; BizPlug's code is exchanged for a signed result with the fields asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const s = await app.signIn(token, "ana", { session: { claims: ["member"], profile: ["name", "email", "phone", "address", "locale"] } });

  // The page is on the adapter's own host, and forwards to the provider with PKCE, state and nonce.
  assert.equal(s.opened.url, `${BASE}/session/${s.opened.id}`);
  assert.equal(pageOnHosts(s.opened.url, ["oidc.adapter.example"]), true);
  assert.equal(Date.parse(s.opened.expires_at) - app.time.now(), SESSION_MS);
  assert.equal(s.page.status, 302);
  const q = new URL(s.authorizeAt).searchParams;
  assert.equal(s.authorizeAt.split("?")[0], `${ISSUER}/authorize`);
  assert.deepEqual([q.get("response_type"), q.get("client_id"), q.get("redirect_uri"), q.get("scope"), q.get("code_challenge_method")], ["code", CLIENT.id, `${BASE}/callback`, "openid profile email phone address", "S256"]);
  assert.match(q.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.get("nonce")!, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(q.get("state")!.startsWith(`${s.opened.id}.`));
  assert.ok(!s.authorizeAt.includes(CLIENT.secret) && !s.authorizeAt.includes("bizplug.ai"), "neither the secret nor the plug-in is named to the provider's page");
  assert.match(s.page.headers.get("set-cookie")!, /^bp_signin_[A-Za-z0-9_-]{8}=[A-Za-z0-9_-]+; Max-Age=600; Path=\/; HttpOnly; SameSite=Lax; Secure$/);

  // Back from the provider: to BizPlug's return address, with a code of the adapter's own.
  assert.equal(s.back.status, 302);
  assert.equal(s.returned.origin + s.returned.pathname, "https://www.bizplug.ai/oauth/return");
  assert.equal(s.returned.searchParams.get("state"), "bp1");
  assert.match(s.code!, /^[A-Za-z0-9_-]{32}$/);
  assert.ok(!s.callback.includes(s.code!), "not the provider's code");

  // The token call: the secret goes to the token endpoint only, as Basic, with the PKCE verifier.
  const tokenCalls = app.system.to("/token");
  assert.equal(tokenCalls.length, 1);
  const [id, secret] = Buffer.from(tokenCalls[0].headers.authorization.slice(6), "base64").toString().split(":");
  assert.deepEqual([decodeURIComponent(id), decodeURIComponent(secret.replace(/\+/g, " "))], [CLIENT.id, CLIENT.secret]);
  const form = new URLSearchParams(tokenCalls[0].body);
  assert.deepEqual([form.get("grant_type"), form.get("redirect_uri"), form.has("client_secret")], ["authorization_code", `${BASE}/callback`, false]);
  assert.equal(challengeOf(form.get("code_verifier")!), q.get("code_challenge"));
  for (const c of app.system.calls.filter((c) => c !== tokenCalls[0])) assert.ok(!JSON.stringify(c).includes(CLIENT.secret) && !JSON.stringify(c).includes(Buffer.from(CLIENT.secret).toString("base64").slice(0, 12)), c.url);

  // The result.
  const out = s.answer;
  assert.equal(out.verified, true);
  assert.deepEqual(out.result.profile, {
    name: { given: "Ana", family: "Li" }, email: "ana@example.org", email_verified: true, phone: "+14255550100", phone_verified: false,
    address: { line1: "1 Mill Lane", line2: "Flat 2", city: "Porto", region: "Norte", postal_code: "4000-001", country: "Portugal" }, locale: "pt-PT",
  });
  assert.deepEqual(out.result.claims, { member: true });
  assert.deepEqual([out.result.kind, out.result.contract, out.result.node_id, out.result.request_id, out.result.audience, out.result.issuer], ["identity_result", "identity/1", "oidc", "bpreq_0001abcd", AUDIENCE, ISSUER]);
  assert.equal(Date.parse(out.result.valid_until) - Date.parse(out.result.verified_at), 5 * 60_000);
  const v = verifyJws(out.signature.jws, { keys: [app.cfg.publicKey] });
  assert.ok(v.ok && JSON.stringify(v.payload) === JSON.stringify(out.result), "signed with the adapter's key");
  // Nothing else the provider holds is passed on, and its own id for the person stays here.
  for (const word of ["1990", "birthdate", "picture", "8841", "gender", "female", "Ana Li"]) assert.ok(!JSON.stringify(out).includes(word), word);
});

test("a provider that takes the secret in the body only is sent it there; on a developer's machine a provider may be on localhost", async () => {
  const app = makeApp({ provider: { auth: ["client_secret_post"] } });
  const s = await app.signIn(await app.connect());
  assert.equal(s.answer.verified, true);
  const call = app.system.to("/token")[0];
  const form = new URLSearchParams(call.body);
  assert.deepEqual([call.headers.authorization, form.get("client_id"), form.get("client_secret")], [undefined, CLIENT.id, CLIENT.secret]);
  assert.equal(outside("http://localhost:8080/realms/main", true)?.port, "8080");
  for (const [url, local] of [["http://localhost:8080/realms/main", false], ["http://id.example.org/", true], ["http://192.168.1.4/", true], ["https://id.example.org:8443/", true], ["file:///etc/passwd", true]] as [string, boolean][]) assert.equal(outside(url, local), null, url);
});

test("the subject is one person at one plug-in for one client: another plug-in or another business cannot match it", async () => {
  const app = makeApp();
  const token = await app.connect();
  const first = (await app.signIn(token)).answer.result.subject as string;
  assert.match(first, /^[A-Za-z0-9_-]{22}$/);
  assert.equal((await app.signIn(token)).answer.result.subject, first, "the same person again");
  assert.equal((await app.signIn(await app.connect())).answer.result.subject, first, "and after the business connected again");
  assert.notEqual((await app.signIn(token, "bo")).answer.result.subject, first, "another person");
  assert.notEqual((await app.signIn(token, "ana", { session: { audience: "https://mcp.bizplug.ai/plugin/car-rental/other" } })).answer.result.subject, first, "another plug-in");
  // Another deployment's key gives another subject for the same person, client and plug-in.
  const elsewhere = makeApp();
  assert.notEqual((await elsewhere.signIn(await elsewhere.connect())).answer.result.subject, first);
});

test("profile: asked field by field; a field the person refuses, or the provider does not hold, is absent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const none = await app.signIn(token, "ana", { session: { profile: [] } });
  assert.equal(new URL(none.authorizeAt).searchParams.get("scope"), "openid", "nothing asked: nothing requested of the provider");
  assert.deepEqual(none.answer.result.profile, {});
  assert.equal(app.system.to("/userinfo").length, 1);
  const email = await app.signIn(token, "ana", { session: { profile: ["email"] } });
  assert.equal(new URL(email.authorizeAt).searchParams.get("scope"), "openid email");
  assert.deepEqual(email.answer.result.profile, { email: "ana@example.org", email_verified: true });
  // The person does not agree to share the email on the provider's page.
  const refused = await app.signIn(token, "ana", { session: { profile: ["name", "email", "locale"] }, at: { refuse: ["email"] } });
  assert.deepEqual(refused.answer.result.profile, { name: { given: "Ana", family: "Li" }, locale: "pt-PT" });
  // A person the provider holds one whole name for, and an address that is not verified.
  const bo = await app.signIn(token, "bo", { session: { profile: ["name", "email", "phone"] } });
  assert.deepEqual(bo.answer.result.profile, { email: "bo@example.org", email_verified: false }, "a single name is not split by guessing");
  // A provider that puts the claims in the ID token instead, and one that does not say it supports the phone scope.
  const inToken = makeApp({ provider: ({ claimsIn: "id_token", doc: (d) => ({ ...d, userinfo_endpoint: undefined, scopes_supported: ["openid", "profile", "email"] }) }) });
  const t2 = await inToken.connect();
  const s2 = await inToken.signIn(t2, "ana", { session: { profile: ["name", "phone"] } });
  assert.equal(new URL(s2.authorizeAt).searchParams.get("scope"), "openid profile");
  assert.deepEqual(s2.answer.result.profile, { name: { given: "Ana", family: "Li" } });
  assert.equal(inToken.system.to("/userinfo").length, 0);
  // UserInfo about somebody else is not used (Core §5.3.2).
  app.system.state.tamper = { userinfoSub: "u-0007" };
  assert.deepEqual((await app.signIn(token, "ana")).answer.result.profile, {});
  // A UserInfo answer that is signed (application/jwt) is not read: the sign-in goes on with the ID token alone.
  const signedInfo = makeApp({ provider: { on: (c) => (c.url.endsWith("/userinfo") ? new Response("a.b.c", { headers: { "content-type": "application/jwt" } }) : undefined) } });
  const s3 = await signedInfo.signIn(await signedInfo.connect());
  assert.deepEqual([s3.answer.verified, s3.answer.result.profile], [true, {}]);
  assert.deepEqual(scopesFor(["locale", "address"]), ["openid", "profile", "address"]);
  assert.deepEqual(profileOf({ given_name: "A", birthdate: "1990-04-02", address: "1 Mill Lane" }), { name: { given: "A", family: undefined }, email: undefined, email_verified: undefined, phone: undefined, phone_verified: undefined, locale: undefined });
});

test("an ID token that is not this sign-in's is refused, and nothing is signed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const now = Math.floor(app.time.now() / 1000);
  const cases: [string, import("./helpers.ts").Tamper, string][] = [
    ["a nonce that is not this sign-in's", { claims: { nonce: "another" } }, "wrong_session"],
    ["no nonce", { claims: { nonce: undefined } }, "wrong_session"],
    ["another client's token", { claims: { aud: "someone-else" } }, "wrong_audience"],
    ["an audience beside this client", { claims: { aud: [CLIENT.id, "someone-else"] } }, "wrong_audience"],
    ["another authorized party", { claims: { azp: "someone-else" } }, "wrong_audience"],
    ["expired", { claims: { exp: now - 3600, iat: now - 3900 } }, "expired"],
    ["issued long ago", { claims: { iat: now - 3600 } }, "expired"],
    ["issued in the future", { claims: { iat: now + 3600, exp: now + 7200 } }, "expired"],
    ["no expiry", { claims: { exp: undefined } }, "malformed"],
    ["another issuer", { claims: { iss: "https://id.example.org/realms/other" } }, "untrusted_issuer"],
    ["a stranger's key under the provider's key id", { key: strangerKey }, "bad_signature"],
    ["a key the provider does not publish", { key: strangerKey, kid: "rsa-9" }, "bad_signature"],
    ["no key id while the provider publishes several", { kid: null }, "bad_signature"],
    ["not signed", { alg: "none" }, "bad_signature"],
    ["signed with the client's secret", { alg: "HS256" }, "bad_signature"],
    ["no subject", { claims: { sub: undefined } }, "malformed"],
    ["no ID token", { tokenBody: { access_token: "x", token_type: "Bearer" } }, "malformed"],
    ["not a token", { tokenBody: { id_token: "a.b" } }, "malformed"],
    ["an encrypted token", { tokenBody: { id_token: "a.b.c.d.e" } }, "malformed"],
  ];
  for (const [name, tamper, reason] of cases) {
    app.system.state.tamper = tamper;
    assert.deepEqual((await app.signIn(token)).answer, refusal(reason), name);
  }
  // The same provider, answering rightly again, with each signature this adapter reads.
  for (const alg of ["RS256", "ES256", "PS256"]) {
    app.system.state.tamper = { alg };
    assert.equal((await app.signIn(token)).answer.verified, true, alg);
  }
  // A token signed with an algorithm the provider's document does not name.
  assert.equal(checkIdToken("a.b.c", [], { issuer: ISSUER, clientId: CLIENT.id, nonce: "n", now: app.time.now(), algs: ["RS256"] }).ok, false);
});

test("one code, one try: used twice, too late, by another connection; and a provider that will not take its own code", async () => {
  const app = makeApp();
  const token = await app.connect();
  const s = await app.signIn(token);
  assert.equal(s.answer.verified, true);
  assert.deepEqual((await app.exchange(token, s.code)).json, refusal("unknown_session"), "BizPlug's code a second time");
  assert.equal(app.system.to("/token").length, 1, "and the provider is not asked again");
  assert.deepEqual((await app.browse(s.callback, s.cookie)).status, 404, "the provider's answer a second time");

  const other = await app.connect();
  const w = await app.walk(token);
  assert.deepEqual((await app.exchange(other, w.code)).json, refusal("unknown_session"));
  assert.equal((await app.exchange(token, w.code)).json.verified, true, "another connection's try did not spend it");

  const late = await app.walk(token);
  app.time.advance(SESSION_CODE_MS + 1);
  assert.deepEqual((await app.exchange(token, late.code)).json, refusal("unknown_session"));

  // The provider answers the token call with invalid_grant (its own code expired, or was used).
  const w2 = await app.walk(token);
  app.system.forget(new URL(w2.callback).searchParams.get("code")!);
  assert.deepEqual((await app.exchange(token, w2.code)).json, refusal("provider_refused"));
  // The provider is down at the token call: 503, and the code is spent.
  const w3 = await app.walk(token);
  app.system.state.tamper = { tokenStatus: 500 };
  assert.equal((await app.exchange(token, w3.code)).status, 503);
  app.system.state.tamper = {};
  assert.deepEqual((await app.exchange(token, w3.code)).json, refusal("unknown_session"));
  // A secret the provider does not know.
  const wrong = await app.connect({ client_secret: "not the secret" });
  assert.deepEqual((await app.signIn(wrong)).answer, refusal("provider_refused"));
});

test("a session ends by itself, and a disconnected business has none", async () => {
  const app = makeApp();
  const token = await app.connect();
  const opened = (await app.open(token)).json;
  app.time.advance(SESSION_MS);
  const page = await app.browse(opened.url);
  assert.deepEqual([page.status, page.headers.get("location")], [404, null], "an expired session forwards nowhere");
  // Expired between the provider and the way back.
  const o2 = (await app.open(token)).json;
  const p2 = await app.browse(o2.url);
  const cb = app.system.authorize(p2.headers.get("location")!, "ana");
  app.time.advance(SESSION_MS);
  assert.equal((await app.browse(cb, p2.headers.get("set-cookie")!.split(";")[0])).status, 404);
  assert.equal((await app.browse(`${BASE}/session/${"x".repeat(32)}`)).status, 404);
  assert.equal((await app.browse(`${BASE}/session/short`)).status, 404);
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.open(token)).status, 401);
});

test("the way back is taken only from the browser that started, for the sign-in that was started", async () => {
  const app = makeApp();
  const token = await app.connect();
  const start = async () => {
    const opened = (await app.open(token)).json;
    const page = await app.browse(opened.url);
    return { opened, cookie: page.headers.get("set-cookie")!.split(";")[0], callback: app.system.authorize(page.headers.get("location")!, "ana") };
  };
  const a = await start();
  const b = await start();
  assert.equal((await app.browse(a.callback)).status, 400, "no cookie: another browser");
  assert.equal((await app.browse(a.callback, b.cookie)).status, 400, "another sign-in's cookie");
  const swapped = new URL(a.callback);
  swapped.searchParams.set("state", `${a.opened.id}.${new URL(b.callback).searchParams.get("state")!.split(".")[1]}`);
  assert.equal((await app.browse(swapped.toString(), a.cookie)).status, 400, "another sign-in's state");
  for (const state of ["", "x", `${a.opened.id}`, `${a.opened.id}.short`]) {
    const u = new URL(a.callback);
    u.searchParams.set("state", state);
    assert.equal((await app.browse(u.toString(), a.cookie)).status, 400, state);
  }
  // None of those spent the sign-in.
  const ok = await app.browse(a.callback, a.cookie);
  assert.equal(ok.status, 302);
  assert.equal((await app.exchange(token, new URL(ok.headers.get("location")!).searchParams.get("code"))).json.verified, true);
});

test("a person who says no, or an answer that is not the provider's, goes back without a code", async () => {
  const app = makeApp();
  const token = await app.connect();
  const denied = await app.walk(token, "ana", { at: { deny: true } });
  assert.deepEqual([denied.back.status, denied.returned.searchParams.get("error"), denied.code, denied.returned.searchParams.get("state")], [302, "access_denied", null, "bp1"]);
  assert.equal(app.system.to("/token").length, 0);
  assert.equal((await app.browse(denied.callback, denied.cookie)).status, 404, "and the session is over");
  // RFC 9207: the answer names another provider.
  const mixed = await app.walk(token, "ana", { at: { iss: "https://attacker.example" } });
  assert.deepEqual([mixed.returned.searchParams.get("error"), mixed.code], ["access_denied", null]);
  // A provider that always names itself: an answer that does not is not its own.
  const strict = makeApp({ provider: ({ iss: true }) });
  const t2 = await strict.connect();
  assert.equal((await strict.signIn(t2)).answer.verified, true);
  const opened = (await strict.open(t2)).json;
  const page = await strict.browse(opened.url);
  const cb = new URL(strict.system.authorize(page.headers.get("location")!, "ana"));
  cb.searchParams.delete("iss");
  const back = await strict.browse(cb.toString(), page.headers.get("set-cookie")!.split(";")[0]);
  assert.equal(new URL(back.headers.get("location")!).searchParams.get("error"), "access_denied");
});

test("a yes-or-no claim: only one the business trusts its provider for, and only when the provider says true", async () => {
  const app = makeApp();
  const token = await app.connect();
  assert.deepEqual((await app.signIn(token, "ana", { session: { claims: ["member"] } })).answer.result.claims, { member: true });
  assert.deepEqual((await app.signIn(token, "bo", { session: { claims: ["member"] } })).answer, refusal("claim_not_proven"));
  app.system.state.tamper = { claims: { member: "true" } };
  assert.deepEqual((await app.signIn(token, "ana", { session: { claims: ["member"] } })).answer, refusal("claim_not_proven"), "only true is yes");
  app.system.state.tamper = {};
  const r = await app.open(token, { claims: ["age_over_21"] });
  assert.deepEqual([r.status, /age_over_21/.test(r.json.error.message)], [400, true]);
  const trustsNothing = await app.connect({ claims: "" });
  assert.equal((await app.open(trustsNothing, { claims: ["member"] })).status, 400);
  assert.deepEqual((await app.signIn(trustsNothing)).answer.result.claims, {});
});

test("what is kept: for a sign-in's minutes, sealed, and nothing about the person", async () => {
  const app = makeApp();
  const token = await app.connect();
  const s = await app.signIn(token, "ana", { session: { profile: ["name", "email", "phone", "address", "locale"] } });
  assert.equal(s.answer.verified, true);
  const kept = app.written.join("\n");
  const providerCode = new URL(s.callback).searchParams.get("code")!;
  const q = new URL(s.authorizeAt).searchParams;
  for (const [what, text] of Object.entries({ "the secret": CLIENT.secret, "the client id": CLIENT.id, "the provider's code": providerCode, "the nonce": q.get("nonce")!, "the state": q.get("state")!.split(".")[1], "the issuer": "id.example.org", "the plug-in": "bizplug.ai", "BizPlug's code": s.code!, "the session id": s.opened.id }))
    assert.ok(!kept.includes(text), `${what} is not in the store in clear`);
  for (const value of Object.values(PEOPLE.ana).flatMap((v) => (typeof v === "string" && v.length >= 6 ? [v] : []))) assert.ok(!kept.includes(value), value);
  // After the exchange the session's entries are gone: only "this was used" marks are left, which end by themselves.
  assert.equal(await app.kit.secrets.get(app.written.find((k) => k.includes("identity-code"))!.replace(/^oidc:/, "")), null);
  assert.equal(await app.kit.secrets.get(app.written.find((k) => k.includes("identity-page"))!.replace(/^oidc:/, "")), null);
});

test("identity/1 routes: every call signed; this adapter checks no agent's documents", async () => {
  const app = makeApp();
  const token = await app.connect();
  for (const [m, path] of [["GET", "/v1/status"], ["POST", "/v1/session"], ["POST", "/v1/session/token"]] as ["GET" | "POST", string][]) assert.equal((await app.bizplug.call(m, path, { token, signature: false, ...(m === "POST" ? { body: {} } : {}) })).status, 401, path);
  assert.equal((await app.bizplug.call("POST", "/v1/session", { body: {} })).status, 401, "no connection token");
  const ch = await app.bizplug.call("POST", "/v1/challenge", { token, body: { request_id: "bpreq_0001abcd", audience: AUDIENCE, claims: [], action: { name: "book_car" } } });
  assert.deepEqual([ch.status, ch.json.error.message], [404, "This connection checks no agent's proof."]);
  assert.equal((await app.browse(`${BASE}/callback`)).status, 400);
  assert.equal((await app.browse(`${BASE}/other`)).status, 404);
  // A provider that stopped answering as it did.
  const gone = makeApp({ provider: ({ on: (c) => (c.url.endsWith("openid-configuration") && gone.system.calls.length > 1 ? new Response("{}", { headers: { "content-type": "application/json" } }) : undefined) }) });
  const t = await gone.connect();
  assert.equal((await gone.bizplug.call("GET", "/v1/status", { token: t })).status, 503);
  assert.equal((await gone.open(t)).status, 400);
});
