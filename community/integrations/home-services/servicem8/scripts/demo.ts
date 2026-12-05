// The whole adapter on your machine in one command, with the tests' stand-in for ServiceM8: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it
// over HTTP, every request signed with the development key: connect, the services, a signed estimate, one that needs
// a visit, the request (once, however often it is sent), its state, withdrawing it, and disconnecting.
//   npm run demo                plays and exits (0 when every step answered as the contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { ADDRESS, CUSTOMER, FIELDS, ID, JOB as TEST_JOB, fakeSystem } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.SERVICEM8_API_BASE;
/** The tests' job, wished for three days from now. */
const JOB = { ...TEST_JOB, preferred_dates: [new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)] };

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
const fake = fakeSystem();
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fake.fetch, quiet: true });
const base = running.apps[0].cfg.baseUrl.toString().replace(/\/$/, "");
const bizplug = createCaller({ baseUrl: base, listing: "servicem8", key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`ServiceM8 adapter on ${base} (quote/1 DRAFT), with a stand-in for ServiceM8. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer | null, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r?.status} ${r?.text.slice(0, 300)}`}`);
}
const money = (minor: number) => (minor / 100).toFixed(2);

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
const token = c.json?.connection_token as string;
step("connect", c, c.status === 200, `"${c.json?.label}"`);
const st = await bizplug.call("GET", "/v1/status", { token });
step("status", st, st.json?.ok === true, `${st.json?.services} services`);
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200, `${loc.json?.name}, ${loc.json?.currency}, ${loc.json?.timezone}, serves ${loc.json?.service_area?.postal_codes?.join(", ")}`);
const svc = await bizplug.call("GET", "/v1/services", { token });
step("services", svc, svc.status === 200, (svc.json?.services ?? []).map((s: { name: string; price: { model: string } }) => `${s.name} (${s.price.model})`).join("; "));

const e = await bizplug.call("POST", "/v1/estimate", { token, body: JOB });
const price = e.json?.offer?.offer?.price;
const signed = e.json?.offer && JSON.stringify(payloadOf(e.json.offer.signature.jws)) === JSON.stringify(e.json.offer.offer);
step("estimate", e, e.json?.state === "estimate" && signed, `${price?.basis === "from" ? "from " : ""}${money(price?.total)} ${price?.currency} ${price?.tax_included ? "including" : "before"} tax, signed, never binding`);
const v = await bizplug.call("POST", "/v1/estimate", { token, body: { items: [{ service: ID.roofMoss }], postal_code: JOB.postal_code } });
step("estimate needing a visit", v, v.json?.state === "needs_visit", v.json?.offer?.offer?.estimate?.reason);
const out = await bizplug.call("POST", "/v1/estimate", { token, body: { ...JOB, postal_code: "10001" } });
step("outside the service area", out, out.json?.state === "unavailable", out.json?.problems?.[0]?.reason);

const body = { method: "host_confirms", offer: e.json?.offer?.signature?.jws, ...JOB, customer: CUSTOMER, address: ADDRESS, description: "Two storeys; the back windows are hard to reach." };
const r = await bizplug.call("POST", "/v1/request", { token, body });
step("request host_confirms", r, r.json?.state === "requested", "a new job in ServiceM8's Quote stage, for the business to price and confirm");
const again = await bizplug.call("POST", "/v1/request", { token, body });
step("the same estimate sent again", again, again.json?.id === r.json?.id && fake.jobs.size === 1, "the same request: one estimate, one job");
const state = await bizplug.call("GET", `/v1/request/${r.json?.id}`, { token });
step("request state", state, state.json?.state === "requested", state.json?.state);
const w = await bizplug.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.json?.state === "cancelled", "withdrawn (the job archived) while no quote was sent");
const d = await bizplug.call("DELETE", "/v1/connect", { token });
const after = await bizplug.call("GET", "/v1/status", { token });
step("disconnect", d, d.status === 200 && after.status === 401, "the token opens nothing afterwards");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${base}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
