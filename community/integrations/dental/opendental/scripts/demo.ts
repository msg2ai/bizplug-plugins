// The Open Dental adapter on your machine in one command, with the tests' stand-in for Open Dental: no Open Dental
// developer account, no practice, no BizPlug account, no database, no keys to make. It runs the adapter in development
// mode on 127.0.0.1 and plays BizPlug against it over HTTP, every request signed with the development key: connect,
// the practice, its appointment types and providers, open times, a signed offer, an appointment (made once), its
// state, moving it, cancelling it.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { opendental } from "../src/app.ts";
import { CUSTOMER, DEVELOPER_KEY, FIELDS, fakeOpenDental } from "../test/helpers.ts";

// The stand-in answers at Open Dental's own address with its own developer key: what this shell sets is left out.
for (const name of Object.keys(process.env)) if (name.startsWith("OPENDENTAL_")) delete process.env[name];
process.env.OPENDENTAL_DEVELOPER_KEY = DEVELOPER_KEY;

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
const running = await run([opendental], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeOpenDental({ now: Date.now }).fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: "opendental", key: loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Open Dental adapter on ${root} (appt/1, DRAFT), with a stand-in for Open Dental. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Slot = { start: string; date: string; local_time: string };

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the customer key sealed inside`);
const token = c.json?.connection_token as string;

const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.json?.timezone === "America/Chicago", `${loc.json?.name}, ${loc.json?.timezone}, booked by ${loc.json?.methods?.join(", ")}`);
const sv = await bizplug.call("GET", "/v1/services", { token });
step("services", sv, sv.json?.services?.length > 0, (sv.json?.services ?? []).map((s: { name: string; duration_minutes: number }) => `${s.name} ${s.duration_minutes} min`).join("; "));
const sf = await bizplug.call("GET", "/v1/staff", { token });
step("staff", sf, sf.json?.staff?.length > 0, (sf.json?.staff ?? []).map((s: { name: string }) => s.name).join("; "));

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=1&from=${day(3)}&to=${day(9)}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 1, `Check-up, ${day(3)} to ${day(9)}: ${slots.length} open times, first ${slots[0]?.date} ${slots[0]?.local_time} (${av.json?.timezone})`);

const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: "1", start: slots[0]?.start } });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "available" && signed, `signed for ${q.json?.offer?.offer?.appointment?.local_time}, booked by ${q.json?.offer?.offer?.booking?.methods}`);
const body = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, service: "1", start: slots[0]?.start, customer: CUSTOMER };
const made = await bizplug.call("POST", "/v1/appointment", { token, body });
step("appointment", made, made.json?.state === "requested", `requested: a Scheduled appointment for patient Ana Silva, the practice confirms it; id ${String(made.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/appointment", { token, body });
step("the same offer again", again, again.json?.id === made.json?.id, "the same appointment: one offer, one appointment");
const st = await bizplug.call("GET", `/v1/appointment/${made.json?.id}`, { token });
step("state", st, st.json?.state === "requested", `${st.json?.state}, ${st.json?.date} ${st.json?.local_time}`);

const later = slots.find((s) => s.date !== slots[0]?.date) ?? slots[1];
const q2 = await bizplug.call("POST", "/v1/quote", { token, body: { service: "1", start: later?.start } });
const mv = await bizplug.call("POST", `/v1/appointment/${made.json?.id}/reschedule`, { token, body: { offer: q2.json?.offer?.signature?.jws, service: "1", start: later?.start } });
step("reschedule", mv, mv.json?.previous_id === made.json?.id, `moved to ${later?.date} ${later?.local_time}`);
const del = await bizplug.call("DELETE", `/v1/appointment/${made.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "broken in Open Dental, left on the schedule");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
console.log(`Connection token (for conform --token):\n${token}`);
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
