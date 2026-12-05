// The Mindbody adapter on your machine in one command, with the tests' stand-in for Mindbody: no Mindbody account, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, location, services, staff,
// open times, a signed offer, an appointment (made once), its state, moving it, cancelling it.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { mindbody } from "../src/app.ts";
import { API_KEY, CUSTOMER, fakeMindbody, FIELDS } from "../test/helpers.ts";

// The stand-in answers at Mindbody's own address with its own developer key: what this shell sets for a real Mindbody is left out.
for (const name of Object.keys(process.env)) if (name.startsWith("MINDBODY_")) delete process.env[name];
process.env.MINDBODY_API_KEY = API_KEY;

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
const running = await run([mindbody], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeMindbody({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const bizplug = createCaller({ baseUrl: root, listing: "mindbody", key, kid: "bizplug-dev" });
console.log(`Mindbody adapter on ${root} (appt/1, DRAFT), with a stand-in for Mindbody. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Slot = { start: string; date: string; local_time: string; staff_ids?: string[] };

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the staff login sealed inside`);
const token = c.json?.connection_token as string;

const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.json?.timezone === "America/Los_Angeles", `${loc.json?.name}, ${loc.json?.timezone}, ${loc.json?.address?.city}`);
const sv = await bizplug.call("GET", "/v1/services", { token });
step("services", sv, sv.json?.services?.length > 0, (sv.json?.services ?? []).map((s: { name: string; duration_minutes: number }) => `${s.name} ${s.duration_minutes} min`).join("; "));
const st = await bizplug.call("GET", "/v1/staff", { token });
step("staff", st, st.json?.staff?.length > 0, (st.json?.staff ?? []).map((s: { name: string }) => s.name).join(", "));

const from = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=101&from=${from}&to=${to}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 3, `Signature facial, ${from} to ${to}: ${slots.length} open times, first ${slots[0]?.date} ${slots[0]?.local_time} (${av.json?.timezone})`);

const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: slots[0]?.start } });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "available" && signedOk, `signed for ${q.json?.offer?.offer?.appointment?.local_time} with ${q.json?.offer?.offer?.appointment?.staff?.name ?? "the staff Mindbody has free"}, booked by ${q.json?.offer?.offer?.booking?.methods}`);
const body = { method: "instant", offer: q.json?.offer?.signature?.jws, service: "101", start: slots[0]?.start, customer: CUSTOMER };
const made = await bizplug.call("POST", "/v1/appointment", { token, body });
step("appointment instant", made, made.json?.state === "confirmed", `confirmed: a Mindbody appointment for client Ana Silva, id ${String(made.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/appointment", { token, body });
step("the same offer again", again, again.json?.id === made.json?.id, "the same appointment: one offer, one appointment");
const state = await bizplug.call("GET", `/v1/appointment/${made.json?.id}`, { token });
step("state", state, state.json?.state === "confirmed", `${state.json?.state}, ${state.json?.date} ${state.json?.local_time}`);

const later = slots.find((s) => Date.parse(s.start) >= Date.parse(slots[0].start) + 2 * 3600_000);
const q2 = await bizplug.call("POST", "/v1/quote", { token, body: { service: "101", start: later?.start } });
const mv = await bizplug.call("POST", `/v1/appointment/${made.json?.id}/reschedule`, { token, body: { offer: q2.json?.offer?.signature?.jws, service: "101", start: later?.start } });
step("reschedule", mv, mv.json?.state === "confirmed" && mv.json?.previous_id === made.json?.id, `moved to ${later?.local_time}: the same Mindbody appointment, a new time`);
const del = await bizplug.call("DELETE", `/v1/appointment/${made.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "cancelled in Mindbody");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it. Connect with fields site_id=${FIELDS.site_id} username=${FIELDS.username} password=${FIELDS.password} (the stand-in's).`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
