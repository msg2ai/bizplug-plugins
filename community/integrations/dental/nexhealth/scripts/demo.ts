// The NexHealth adapter on your machine in one command, with the tests' stand-in for NexHealth: no NexHealth account,
// no BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, the location, its services and
// providers, open times, a signed offer, an appointment for one of the practice's patients (made once), its state,
// cancelling it; then a new patient sent to the practice's own booking page.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { nexhealth } from "../src/app.ts";
import { CUSTOMER, FIELDS, fakeNexHealth } from "../test/helpers.ts";

// The stand-in answers at NexHealth's own address: what this shell sets for the real one is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("NEXHEALTH_")) delete process.env[name];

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
const running = await run([nexhealth], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeNexHealth({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: "nexhealth", key: loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`NexHealth adapter on ${root} (appt/1, DRAFT), with a stand-in for NexHealth. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Slot = { start: string; date: string; local_time: string; staff_ids: string[] };

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the API key sealed inside`);
const token = c.json?.connection_token as string;

const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.json?.timezone === "America/New_York", `${loc.json?.name}, ${loc.json?.address?.city}, ${loc.json?.timezone}`);
const sv = await bizplug.call("GET", "/v1/services", { token });
step("services", sv, sv.json?.services?.length > 0, (sv.json?.services ?? []).map((s: { name: string; duration_minutes: number; methods?: string[] }) => `${s.name} ${s.duration_minutes} min (${s.methods?.join("/") ?? "not online"})`).join("; "));
const st = await bizplug.call("GET", "/v1/staff", { token });
step("staff", st, st.json?.staff?.length > 0, (st.json?.staff ?? []).map((s: { name: string }) => s.name).join(", "));

const from = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=101&from=${from}&to=${to}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 1, `Cleaning, ${from} to ${to}: ${slots.length} open times, first ${slots[0]?.date} ${slots[0]?.local_time} with ${slots[0]?.staff_ids?.join("/")} (${av.json?.timezone})`);

const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: slots[0]?.start } });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "available" && signedOk, `signed for ${q.json?.offer?.offer?.appointment?.local_time}, booked by ${q.json?.offer?.offer?.booking?.methods?.join(" or ")}`);
const body = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, service: "101", start: slots[0]?.start, customer: CUSTOMER };
const made = await bizplug.call("POST", "/v1/appointment", { token, body });
step("appointment host_confirms", made, made.json?.state === "requested", "requested: in NexHealth for the practice's patient, written to its system on the next sync, confirmed by the office");
const again = await bizplug.call("POST", "/v1/appointment", { token, body });
step("the same offer again", again, again.json?.id === made.json?.id, "the same appointment: one offer, one booking");
const state = await bizplug.call("GET", `/v1/appointment/${made.json?.id}`, { token });
step("state", state, state.json?.state === "requested", `${state.json?.state}, ${state.json?.date} ${state.json?.local_time}`);
const del = await bizplug.call("DELETE", `/v1/appointment/${made.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "cancelled in NexHealth");

const q2 = await bizplug.call("POST", "/v1/quote", { token, body: { service: "102", start: slots[1]?.start } });
const stranger = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "host_confirms", offer: q2.json?.offer?.signature?.jws, service: "102", start: slots[1]?.start, customer: { name: "New Person", email: "new@example.com" } } });
step("a new patient, host_confirms", stranger, stranger.status === 400, "refused: NexHealth needs a date of birth to make a patient record, which BizPlug does not carry");
const link = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "partner_link", offer: q2.json?.offer?.signature?.jws, service: "102", start: slots[1]?.start } });
step("a new patient, partner_link", link, link.json?.state === "redirect", `the practice's own booking page, through ${String(link.json?.url).slice(0, 40)}...`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
