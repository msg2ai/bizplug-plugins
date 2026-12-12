// The whole adapter on your machine in one command. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug and a person's browser against it over HTTP, every BizPlug request signed with the development key: connect,
// a sign-in page, the provider, the way back, and the one-time code for a signed result.
//   npm run demo                                with the tests' stand-in for a provider: nothing leaves this machine
//   npm run demo -- --issuer https://id.example  a real provider, read only: its configuration and its keys. No
//                                               sign-in: that needs a client of yours there, and a person
//   npm run demo -- --keep                      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, verifyJws, type Answer, type Jwks } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { ALGS, discover, keysOf } from "../src/system.ts";
import { CLIENT, FIELDS, fakeProvider } from "../test/helpers.ts";

const keep = process.argv.includes("--keep");
const at = process.argv.indexOf("--issuer");
const real = at > 0 ? process.argv[at + 1] : undefined;
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
const port = Number(process.env.PORT) || (await freePort());
const root = `http://127.0.0.1:${port}`;
const provider = fakeProvider();
// The stand-in knows one redirect address, as a real provider knows the one registered with it.
provider.state.redirects = [`${root}/callback`];
const running = await run([adapter], { argv: ["--dev"], port, ...(real ? {} : { fetch: provider.fetch }), quiet: true });
const bizplug = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev", contract: "identity/1" });
console.log(`${adapter.id} on ${root} (identity/1, DRAFT), ${real ? `reading the provider ${real}` : "with a stand-in for an OpenID Connect provider. Nothing here calls a real one"}.\n`);

let failed = 0;
function say(name: string, ok: boolean, text: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${text}`);
}
const step = (name: string, r: Answer, ok: boolean, text: () => string) => say(name, ok, ok ? text() : `${r.status} ${r.text.slice(0, 300)}`);

if (real) {
  // Read only: what any client reads before it sends anybody there. The client below is made up and is never sent.
  const c = await bizplug.call("POST", "/v1/connect", { body: { fields: { issuer: real, client_id: "not-a-real-client", client_secret: "not-a-real-secret" } } });
  step("connect", c, c.status === 200, () => `"${c.json.label}": its configuration reads, and names this issuer`);
  if (c.status === 200) {
    const status = await bizplug.call("GET", "/v1/status", { token: c.json.connection_token });
    step("status", status, status.json?.ok === true, () => "the provider still answers");
    try {
      const p = await discover({ fetch: (url, init) => fetch(url, init), local: true }, real);
      const keys = await keysOf({ fetch: (url, init) => fetch(url, init), local: true }, p);
      say("configuration", true, `signs ID tokens with ${p.algs.join(", ")} (of ${ALGS.join(", ")}); client secret by ${p.auth === "basic" ? "client_secret_basic" : "client_secret_post"}; ${p.userinfo ? "has" : "no"} UserInfo endpoint; scopes ${p.scopes ? p.scopes.filter((s) => ["profile", "email", "phone", "address"].includes(s)).join(", ") || "none of profile, email, phone, address" : "not listed"}`);
      say("keys", keys.length > 0, `${keys.length} published`);
    } catch (e) {
      say("configuration", false, e instanceof Error ? e.message : "could not be read");
    }
  }
  console.log("  --    sign-in: not run. It needs a client you made at this provider, and a person to sign in.");
} else {
  const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
  step("connect without BizPlug's signature", unsigned, unsigned.status === 401, () => "refused (401)");
  const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
  step("connect", c, c.status === 200, () => `"${c.json.label}"; the token is the connection itself, sealed, with the client's secret in it`);
  const token = c.json?.connection_token as string;
  const status = await bizplug.call("GET", "/v1/status", { token });
  step("status", status, status.json?.ok === true, () => "the provider still answers");

  /** One sign-in as a person's browser goes, to the address it is sent back to. */
  async function signIn(ask: Record<string, unknown>, who: string, person: Parameters<typeof provider.authorize>[2] = {}) {
    const opened = await bizplug.call("POST", "/v1/session", { token, body: { request_id: `bpreq_${Date.now()}`, audience: "https://mcp.bizplug.ai/plugin/car-rental/acme", return_url: "http://localhost:3000/oauth/return?state=bp1", ...ask } });
    if (opened.status !== 200) return { opened, back: null as URL | null };
    const page = await fetch(opened.json.url, { redirect: "manual" });
    const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0];
    const callback = provider.authorize(page.headers.get("location") ?? "", who, person);
    const returned = await fetch(callback, { redirect: "manual", headers: { cookie } });
    return { opened, page, back: new URL(returned.headers.get("location") ?? "http://none.invalid/") };
  }

  const s = await signIn({ claims: ["member"], profile: ["name", "email", "phone"] }, "ana", { refuse: ["phone"] });
  step("session", s.opened, s.opened.status === 200 && String(s.opened.json.url).startsWith(`${root}/session/`), () => `a page on this adapter, open until ${s.opened.json.expires_at}`);
  const sent = new URL(s.page?.headers.get("location") ?? "http://none.invalid/");
  say("the page", s.page?.status === 302 && sent.searchParams.get("code_challenge_method") === "S256", `forwards to ${sent.origin}${sent.pathname} asking "${sent.searchParams.get("scope")}", with PKCE, state and nonce`);
  const code = s.back?.searchParams.get("code") ?? "";
  say("the way back", Boolean(code), `the person signed in, refused to share the phone number, and is sent to ${s.back?.origin}${s.back?.pathname} with a one-time code`);
  const out = await bizplug.call("POST", "/v1/session/token", { token, body: { code } });
  const jwks = (await (await fetch(`${root}/.well-known/jwks.json`)).json()) as Jwks;
  const signed = out.json?.signature && verifyJws(out.json.signature.jws, jwks).ok && JSON.stringify(payloadOf(out.json.signature.jws)) === JSON.stringify(out.json.result);
  step("the code for a result", out, out.json?.verified === true && Boolean(signed), () => `signed by the adapter: claims ${JSON.stringify(out.json.result.claims)}, profile ${JSON.stringify(out.json.result.profile)}`);
  say("what the plug-in knows the person by", out.json?.verified === true && !JSON.stringify(out.json).includes("8841"), `${String(out.json?.result?.subject).slice(0, 12)}..., not the provider's own id`);
  const again = await bizplug.call("POST", "/v1/session/token", { token, body: { code } });
  step("the same code a second time", again, again.json?.reason === "unknown_session", () => "unknown_session");
  const no = await signIn({ profile: ["email"] }, "ana", { deny: true });
  say("a person who says no", no.back?.searchParams.get("error") === "access_denied" && !no.back.searchParams.has("code"), "sent back with error=access_denied and no code");
  const forged = await signIn({ profile: ["email"] }, "ana");
  provider.state.tamper = { claims: { aud: "someone-else" } };
  const refused = await bizplug.call("POST", "/v1/session/token", { token, body: { code: forged.back?.searchParams.get("code") } });
  provider.state.tamper = {};
  step("an ID token made for another client", refused, refused.json?.reason === "wrong_audience", () => "wrong_audience, and nothing signed");
  say("the secret", !JSON.stringify(provider.calls.filter((x) => !x.url.endsWith("/token"))).includes(CLIENT.secret), "sent to the provider's token endpoint only");
}

console.log(failed ? `\n${failed} step(s) failed.` : real ? "\nThe provider's configuration and keys read. No sign-in was run." : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
