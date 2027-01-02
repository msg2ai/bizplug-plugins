/** Connecting: BizPlug's signed state, Google's sign-in with its file picker, the check page, the connection token. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryKv } from "../../../kit/src/index.ts";
import { createGoogleSheets } from "../src/app.ts";
import { AUTHORIZE, CLIENT_ID, DRIVE_FILE, SPREADSHEET, book, grid } from "./google.ts";
import { BASE, RETURN, SHEET_ID, chamber, makeApp, tabOf, words } from "./helpers.ts";

test("the start page: opened by BizPlug's signed state only, once, for this browser, with the two ways to begin", async () => {
  const app = makeApp();
  const s = await app.start();
  assert.equal(s.page.status, 200);
  assert.match(words(s.page.text), /Pick my spreadsheet/);
  assert.match(words(s.page.text), /Make me a ready-made one/);
  assert.match(s.page.headers.get("set-cookie")!, /HttpOnly; Secure; SameSite=Lax/);
  assert.match(s.page.headers.get("content-security-policy")!, /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(s.page.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await app.start(undefined, s.state)).page.status, 400, "the same link a second time");
  assert.equal((await app.start(undefined, "nonsense")).page.status, 400);
  assert.equal((await app.start(undefined, app.stranger.state(RETURN))).page.status, 400, "signed by someone else");
  const evil = "https://evil.example/return";
  assert.equal((await app.browser().go(`/connect?state=${encodeURIComponent(app.bizplug.state(evil))}&return_url=${encodeURIComponent(evil)}`)).status, 400);
});

test("on to Google: the picker inside the sign-in, for spreadsheets only, and access to the picked file only", async () => {
  const app = makeApp();
  const s = await app.pick();
  const q = new URL(s.authorize).searchParams;
  assert.equal(new URL(s.authorize).origin + new URL(s.authorize).pathname, AUTHORIZE);
  assert.deepEqual(Object.fromEntries(["client_id", "scope", "redirect_uri", "response_type", "access_type", "prompt", "trigger_onepick", "mimetypes", "code_challenge_method"].map((k) => [k, q.get(k)])), {
    client_id: CLIENT_ID, scope: DRIVE_FILE, redirect_uri: `${BASE}/oauth/callback`, response_type: "code", access_type: "offline", prompt: "consent", trigger_onepick: "true", mimetypes: SPREADSHEET, code_challenge_method: "S256",
  });
  assert.equal(q.get("allow_multiple"), null, "one file");
  assert.ok(!s.authorize.includes(s.state), "BizPlug's state is not shown to Google");
  // The code is exchanged with the verifier, by the adapter, not by the browser.
  const exchange = app.google.calls.find((c) => c.to === "token")!;
  assert.equal(exchange.body.grant_type, "authorization_code");
  assert.ok(exchange.body.code_verifier.length >= 43);
  assert.equal(s.check.status, 200);
  assert.ok(!s.check.path.includes("code="), "the page after signing in has no code in its address, so it can be opened again");
});

test("from the check page to a connection: the token opens on its own, holds nothing readable, and works once per code", async () => {
  const app = makeApp();
  const s = await app.pick();
  const done = await s.b.go(`/connect/finish?${new URLSearchParams({ attempt: s.attempt, currency: "QAR" })}`);
  assert.equal(done.status, 302);
  const back = new URL(done.location!);
  assert.equal(back.origin + back.pathname, RETURN);
  assert.equal(back.searchParams.get("state"), s.state);
  const code = back.searchParams.get("code")!;
  assert.ok(!done.location!.includes("4/0Test"), "not Google's code");
  assert.equal(s.b.jar.size, 0, "the browser's cookie is taken back");
  assert.equal((await app.bizplug.call("POST", "/v1/connect/token", { body: { code, state: app.bizplug.state(RETURN) } })).status, 400, "another state");
  const s2 = await app.pick();
  const done2 = await s2.b.go(`/connect/finish?attempt=${s2.attempt}`);
  const body = { code: new URL(done2.location!).searchParams.get("code")!, state: s2.state };
  assert.equal((await app.bizplug.call("POST", "/v1/connect/token", { body, signature: false })).status, 401);
  assert.equal((await app.stranger.call("POST", "/v1/connect/token", { body })).status, 401);
  const r = await app.bizplug.call("POST", "/v1/connect/token", { body });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.connection_token, /^gsm_/);
  assert.equal(r.json.label, "Google Sheets: Harbour Chamber (directory, events, requests)");
  assert.equal((await app.bizplug.call("POST", "/v1/connect/token", { body })).status, 400, "a code works once");
  const status = await app.bizplug.call("GET", "/v1/status", { token: r.json.connection_token });
  assert.deepEqual(status.json, { ok: true, label: r.json.label, billing: { state: "free" } });
  // Nothing of Google's is readable in the token or in the store.
  const kept = JSON.stringify([...(app.store as unknown as { map: Map<string, unknown> }).map.entries()]);
  for (const secret of [...app.google.refresh, ...app.google.access.keys(), SHEET_ID]) {
    assert.ok(!kept.includes(secret), secret);
    assert.ok(!r.json.connection_token.includes(secret));
  }
});

test("refused at Google, nothing picked, two picked, not a spreadsheet: said in words, with a way to try again", async () => {
  const app = makeApp();
  app.google.add(book("1ADocumentNotASpreadsheet000000000000000001", "Minutes", [], { mimeType: "application/vnd.google-apps.document" }));
  for (const [choice, says] of [[{ cancel: true }, /did not go through/], [{ pick: [] }, /No spreadsheet was picked/], [{ pick: [SHEET_ID, "1AnotherSpreadsheet00000000000000000000001"] }, /one spreadsheet/], [{ pick: ["1ADocumentNotASpreadsheet000000000000000001"] }, /could not open/]] as const) {
    const s = await app.pick(choice as { pick?: string[]; cancel?: boolean });
    assert.equal(s.check.status, 400);
    assert.match(words(s.check.text), says);
    // The same attempt goes on: another trip to Google, and it connects.
    const again = await s.b.go(`/connect/google?attempt=${s.attempt}&use=mine`);
    assert.equal((await s.b.go(app.google.authorize(again.location!, { pick: [SHEET_ID] }))).status, 200);
  }
});

test("a sign-in belongs to the browser that began it, comes back once, and only from Google", async () => {
  const app = makeApp();
  const s = await app.start();
  assert.equal((await app.browser().go(`/connect/google?attempt=${s.attempt}&use=mine`)).status, 400, "no cookie");
  const out = await s.b.go(`/connect/google?attempt=${s.attempt}&use=mine`);
  const back = app.google.authorize(out.location!, { pick: [SHEET_ID] });
  assert.equal((await app.browser().go(back)).status, 400, "another browser with the address");
  assert.equal((await s.b.go(back.replace("accounts.google.com", "evil.example"))).status, 400, "another issuer");
  const once = await s.b.go(back);
  assert.equal(once.status, 200);
  const exchanged = app.google.calls.length;
  assert.equal((await s.b.go(back)).status, 400, "the same return twice");
  assert.equal(app.google.calls.length, exchanged, "and Google is not asked with its code again");
  assert.equal((await app.browser().go(once.path)).status, 400, "the check page is this browser's too");
  assert.match(words((await app.browser().go("/oauth/callback?code=abc")).text), /BizPlug portal/);
  // BizPlug's state lives 15 minutes, and so does the attempt.
  app.time.advance(16 * 60_000);
  assert.equal((await s.b.go(once.path)).status, 400);
});

test("two returns from Google at one moment (a double click, a reload) are one sign-in", async () => {
  const app = makeApp();
  const s = await app.start();
  const out = await s.b.go(`/connect/google?attempt=${s.attempt}&use=mine`);
  const back = app.google.authorize(out.location!, { pick: [SHEET_ID] });
  const both = await Promise.all([s.b.go(back), s.b.go(back)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
  assert.equal(app.google.calls.filter((c) => c.to === "token").length, 1, "the code is given to Google once");
});

test("only the picked spreadsheet can be opened: another of the same person is not there", async () => {
  const app = makeApp();
  app.google.add(chamber("1PayrollOfTheSamePerson0000000000000000001"));
  const token = await app.connect();
  assert.equal(app.google.granted.size, 1);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.ok(app.google.asked().every((c) => c.path.includes(SHEET_ID)));
});

test("the access token is renewed when its hour is over, once for many calls; access taken away is a 401 that says what to do", async () => {
  const app = makeApp();
  const token = await app.connect();
  const renewals = () => app.google.calls.filter((c) => c.to === "token").length;
  await app.bizplug.call("GET", "/v1/status", { token });
  assert.equal(renewals(), 0, "the one from the sign-in still works");
  app.time.advance(61 * 60_000);
  const many = await Promise.all(Array.from({ length: 5 }, () => app.bizplug.call("GET", "/v1/organization", { token })));
  assert.deepEqual(many.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal(renewals(), 1);
  // Google ended an access token early: one renewal, and the call is answered.
  app.google.access.clear();
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 200);
  assert.equal(renewals(), 2);
  app.google.access.clear();
  app.google.refresh.clear();
  const gone = await app.bizplug.call("GET", "/v1/status", { token });
  assert.equal(gone.status, 401);
  assert.match(gone.json.error.message, /connect .*again/i);
});

test("disconnecting ends the token, and does not end the organization's other connections at Google", async () => {
  const app = makeApp();
  const first = await app.connect();
  const second = await app.connect();
  const access = () => [...(app.store as unknown as { map: Map<string, unknown> }).map.keys()].filter((k) => k.includes("access:")).length;
  assert.equal(access(), 2, "an access token is kept, sealed, for each connection");
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token: first })).json, { ok: true });
  assert.equal(access(), 1, "the one that ended is gone at once, not in an hour");
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: first })).status, 401);
  // Google's revoke ends every sign-in of this person with this app: connecting again would cut off the new connection.
  assert.ok(!app.google.calls.some((c) => c.path.includes("revoke")));
  app.time.advance(61 * 60_000);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200);
});

test("the spreadsheet taken away: a 401 that says so", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.google.granted.clear();
  const r = await app.bizplug.call("GET", "/v1/status", { token });
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /spreadsheet/);
});

test("a spreadsheet with long headings of its own and Google's longest refresh token still fits in a connection token", async () => {
  const long = (s: string) => `${s} ${"as the board decided ".repeat(2)}`.trim();
  const app = makeApp({ sheet: book(SHEET_ID, "Long", [grid("Leden", [["Nr", "Mail", "Status", "Tonen", "Bedrijf"].map(long), []])]) });
  const real = app.google.fetch;
  app.google.state.on = async (c) => {
    if (c.to !== "token" || c.body.grant_type !== "authorization_code") return undefined;
    app.google.state.on = undefined;
    const r = (await (await real("https://oauth2.googleapis.com/token", { method: "POST", headers: {}, body: new URLSearchParams(c.body).toString() } as never)).json()) as Record<string, string>;
    const longest = r.refresh_token.padEnd(512, "x");
    app.google.refresh.add(longest);
    return Response.json({ ...r, refresh_token: longest });
  };
  const token = await app.connect({ tab_members: String(tabOf(app.sheet, "Leden").id), col_number: long("Nr"), col_email: long("Mail"), col_status: long("Status"), col_listed: long("Tonen"), col_company: long("Bedrijf") });
  assert.ok(token.length <= 2048, String(token.length));
});

test("configuration: the Google app is required on a server; a developer's machine starts without one and says so", () => {
  const { env } = makeApp();
  assert.throws(() => createGoogleSheets({ ...env, GOOGLE_CLIENT_ID: "" }, { store: new MemoryKv() }), /GOOGLE_CLIENT_ID/);
  assert.throws(() => createGoogleSheets({ ...env, GOOGLE_SHEETS_API: "http://sheets.example" }, { store: new MemoryKv() }), /https/);
  const local = createGoogleSheets({ ...env, ADAPTER_BASE_URL: "http://127.0.0.1:8787", GOOGLE_CLIENT_ID: "" }, { store: new MemoryKv() });
  assert.equal(local.cfg.google.clientId, "");
  assert.match(local.notes!.join(" "), /GOOGLE_CLIENT_ID/);
});
