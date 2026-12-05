// The Dentally adapter on your machine in one command, with the tests' stand-in for Dentally's NexGen API: no
// Dentally credentials, no BizPlug account, no database, no keys to make. It runs the adapter in development mode on
// 127.0.0.1 and plays BizPlug against it over HTTP, every request signed with the development key: connect, the
// practice, its services and practitioners, open times, a signed offer, an appointment for a known patient (made
// once), its state, moving it, cancelling it; then a patient the practice does not know yet, sent to its own page.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { dentally } from "../src/app.ts";
import { CUSTOMER, FIELDS, REASON, fakeDentally } from "../test/helpers.ts";

// The stand-in answers at Dentally's own address: what this shell sets for a real Dentally is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("DENTALLY_")) delete process.env[name];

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
const running = await run([dentally], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeDentally({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: dentally.id, key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Dentally adapter on ${root} (appt/1, DRAFT), with a stand-in for Dentally. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Slot = { start: string; date: string; local_time: string; staff_ids: string[] };

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, booking_url: "https://smile.example/book" } } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the client secret sealed inside`);
const token = c.json?.connection_token as string;

const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.json?.timezone === "Europe/London", `${loc.json?.name}, ${loc.json?.timezone}, ${loc.json?.hours?.length} opening days a week`);
const sv = await bizplug.call("GET", "/v1/services", { token });
step("services", sv, sv.json?.services?.length > 0, (sv.json?.services ?? []).map((s: { name: string; duration_minutes: number; methods?: string[] }) => `${s.name} ${s.duration_minutes} min (${s.methods?.join("/")})`).join("; "));
const st = await bizplug.call("GET", "/v1/staff", { token });
step("staff", st, st.json?.staff?.length > 0, (st.json?.staff ?? []).map((s: { name: string }) => s.name).join(", "));

const from = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=${REASON.exam}&from=${from}&to=${to}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 1, `Examination, ${from} to ${to}: ${slots.length} open times, first ${slots[0]?.date} ${slots[0]?.local_time} (${av.json?.timezone})`);

const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: REASON.exam, start: slots[0]?.start } });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "available" && signedOk, `signed for ${q.json?.offer?.offer?.appointment?.local_time} with ${q.json?.offer?.offer?.appointment?.staff?.name}, booked by ${q.json?.offer?.offer?.booking?.methods}`);
const body = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, service: REASON.exam, start: slots[0]?.start, customer: CUSTOMER };
const made = await bizplug.call("POST", "/v1/appointment", { token, body });
step("appointment host_confirms", made, made.json?.state === "requested", `requested: a Pending Dentally appointment for patient ${CUSTOMER.email}, id ${String(made.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/appointment", { token, body });
step("the same offer again", again, again.json?.id === made.json?.id, "the same appointment: one offer, one appointment");
const state = await bizplug.call("GET", `/v1/appointment/${made.json?.id}`, { token });
step("state", state, state.json?.state === "requested", `${state.json?.state}, ${state.json?.date} ${state.json?.local_time}`);

const later = slots.find((s) => Date.parse(s.start) >= Date.parse(slots[0].start) + 3600_000 && s.staff_ids.includes(q.json?.offer?.offer?.appointment?.staff?.id));
const q2 = await bizplug.call("POST", "/v1/quote", { token, body: { service: REASON.exam, start: later?.start } });
const mv = await bizplug.call("POST", `/v1/appointment/${made.json?.id}/reschedule`, { token, body: { offer: q2.json?.offer?.signature?.jws, service: REASON.exam, start: later?.start } });
step("reschedule", mv, mv.json?.state === "requested" && mv.json?.id === made.json?.id, `moved to ${later?.local_time}, the same Dentally appointment`);
const del = await bizplug.call("DELETE", `/v1/appointment/${made.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "cancelled in Dentally with the practice's patient cancellation reason");

const q3 = await bizplug.call("POST", "/v1/quote", { token, body: { service: REASON.exam, start: slots[2]?.start } });
const unknown = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "host_confirms", offer: q3.json?.offer?.signature?.jws, service: REASON.exam, start: slots[2]?.start, customer: { name: "New Patient", email: "new@example.com" } } });
step("a patient Dentally does not know", unknown, unknown.status === 400, "refused (400): Dentally needs a date of birth and more to make a patient");
const link = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "partner_link", offer: q3.json?.offer?.signature?.jws, service: REASON.exam, start: slots[2]?.start } });
step("appointment partner_link", link, link.json?.state === "redirect", `the same offer on the practice's own booking page, through ${String(link.json?.url).slice(0, 40)}...`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.\nConnection token (for conform --token):\n${token}`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
