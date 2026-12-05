// The Jobber adapter on your machine in one command, with the tests' stand-in for Jobber: no Jobber account, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug, the business's browser and Jobber's sign-in against it over HTTP, every BizPlug request signed with the
// development key: the OAuth connection, the services, a signed estimate, a "needs a visit" estimate, a request sent
// to Jobber (once, however often it is sent), its state, and withdrawing it.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { jobber } from "../src/app.ts";
import { ADDRESS, CUSTOMER, fakeJobber, JOB as TEST_JOB, RETURN, SETTINGS } from "../test/helpers.ts";

/** The tests' job, wished for three days from now. */
const JOB = { ...TEST_JOB, preferred_dates: [new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)] };

// The stand-in answers at Jobber's own address with its own app: what this shell sets for the real Jobber is left out.
for (const name of Object.keys(process.env)) if (name.startsWith("JOBBER_")) delete process.env[name];

const keep = process.argv.includes("--keep");
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
const fake = fakeJobber({ now: Date.now });
process.env.JOBBER_CLIENT_ID = "app-client-id";
process.env.JOBBER_CLIENT_SECRET = "app-client-secret";
const running = await run([jobber], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fake.fetch as never, quiet: true });
const base = running.apps[0].cfg.baseUrl.toString().replace(/\/$/, "");
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const bizplug = createCaller({ baseUrl: base, listing: "jobber", key, kid: "bizplug-dev" });
console.log(`Jobber adapter on ${base} (quote/1 DRAFT), with a stand-in for Jobber. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer | null, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r?.status} ${r?.text.slice(0, 300)}`}`);
}
const usd = (minor: number) => `$${(minor / 100).toFixed(2)}`;
const local = (to: string) => new URL(to).pathname + new URL(to).search;

// ---------- connecting: BizPlug's state, the settings page, Jobber's sign-in, the code exchanged ----------
const unsigned = await bizplug.call("POST", "/v1/connect/token", { body: { code: "x", state: "y" }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const state = bizplug.state(RETURN);
const start = await bizplug.browse(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`);
const attempt = /name="attempt" value="([^"]+)"/.exec(start.text)?.[1] ?? "";
const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0];
step("the settings page", start, start.status === 200 && Boolean(attempt), "currency, time zone and the postal codes served, for this browser only");
const cont = await bizplug.browse(`/connect/continue?${new URLSearchParams({ attempt, ...SETTINGS })}`, { cookie });
const authorize = cont.headers.get("location") ?? "";
step("on to Jobber's sign-in", cont, cont.status === 302 && authorize.includes("code_challenge_method=S256"), "OAuth authorize with PKCE");
const back = await bizplug.browse(local(fake.authorize(authorize)), { cookie });
const code = new URL(back.headers.get("location") ?? "https://x.invalid").searchParams.get("code") ?? "";
step("back from Jobber", back, back.status === 302 && Boolean(code), "the code exchanged, the account checked, a one-time code for BizPlug");
const c = await bizplug.call("POST", "/v1/connect/token", { body: { code, state } });
const token = c.json?.connection_token as string;
step("connect/token", c, c.status === 200, `"${c.json?.label}"; the token is ${token?.length} characters, the connection itself, sealed`);

// ---------- quote/1 ----------
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200, `${loc.json?.name}, ${loc.json?.currency}, ${loc.json?.timezone}, serves ${loc.json?.service_area?.postal_codes?.join(", ")}`);
const svc = await bizplug.call("GET", "/v1/services", { token });
step("services", svc, svc.status === 200, (svc.json?.services ?? []).map((s: { name: string; price: { model: string; amount: number | null; unit?: string } }) => `${s.name} (${s.price.model}${s.price.amount !== null ? ` ${usd(s.price.amount)}` : ""})`).join("; "));
const e = await bizplug.call("POST", "/v1/estimate", { token, body: JOB });
const signedOk = e.json?.offer && JSON.stringify(payloadOf(e.json.offer.signature.jws)) === JSON.stringify(e.json.offer.offer);
step("estimate", e, e.json?.state === "estimate" && signedOk, `18 windows with screen washing and gutters: ${e.json?.offer?.offer?.price?.basis === "from" ? "from " : ""}${usd(e.json?.offer?.offer?.price?.total)} plus tax, signed, never binding`);
const v = await bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: "svc-14" }], postal_code: "78704" } });
step("estimate needing a visit", v, v.json?.state === "needs_visit", v.json?.offer?.offer?.estimate?.reason);
const out = await bizplug.call("POST", "/v1/estimate", { token, body: { ...JOB, postal_code: "10001" } });
step("outside the service area", out, out.json?.state === "unavailable", out.json?.problems?.[0]?.reason);
const body = { method: "host_confirms", offer: e.json?.offer?.signature?.jws, ...JOB, customer: CUSTOMER, address: ADDRESS, description: "Two storeys; the back windows are hard to reach." };
const r = await bizplug.call("POST", "/v1/request", { token, body });
step("request host_confirms", r, r.json?.state === "requested", `a new Jobber client and a Request in Jobber, id ${String(r.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/request", { token, body });
step("the same estimate sent again", again, again.json?.id === r.json?.id && fake.state.requests.size === 1, "the same request: one estimate, one Jobber request");
const st = await bizplug.call("GET", `/v1/request/${r.json?.id}`, { token });
step("request state", st, st.json?.state === "requested", st.json?.state);
const w = await bizplug.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.json?.state === "cancelled", "archived in Jobber while still new");
const d = await bizplug.call("DELETE", "/v1/connect", { token });
step("disconnect", d, d.status === 200 && fake.state.disconnected, "the tokens forgotten, and Jobber told (appDisconnect)");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${base}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
