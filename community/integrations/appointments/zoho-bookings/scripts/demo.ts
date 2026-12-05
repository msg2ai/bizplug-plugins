// The Zoho Bookings adapter on your machine in one command, with the tests' stand-in for Zoho (its EU data centre):
// no Zoho account, no BizPlug account, no database, no keys to make. It runs the adapter in development mode on
// 127.0.0.1 and plays BizPlug against it over HTTP, every request signed with the development key: connect, the
// business, services, staff, open times, a signed offer, an appointment (made once), its state, moving it,
// cancelling it; then a time with a chosen staff member. It prints a connection token for the conformance runner.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { zohoBookings } from "../src/app.ts";
import { CUSTOMER, fakeZoho, FIELDS } from "../test/helpers.ts";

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
const running = await run([zohoBookings], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeZoho({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const bizplug = createCaller({ baseUrl: root, listing: "zoho-bookings", key, kid: "bizplug-dev" });
console.log(`Zoho Bookings adapter on ${root} (appt/1, DRAFT), with a stand-in for Zoho (EU data centre). Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Slot = { start: string; date: string; local_time: string; staff_ids: string[] };

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the data centre and the refresh token sealed inside`);
const token = c.json?.connection_token as string;

const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.json?.timezone === "Europe/Brussels", `${loc.json?.name}, ${loc.json?.timezone}, booked by ${loc.json?.methods}`);
const sv = await bizplug.call("GET", "/v1/services", { token });
const services = (sv.json?.services ?? []) as { id: string; name: string; duration_minutes: number; price: number | null; methods?: string[] }[];
step("services", sv, services.length > 0, services.map((s) => `${s.name} ${s.duration_minutes} min (${s.methods?.join("/") ?? "not online"})`).join("; "));
const st = await bizplug.call("GET", "/v1/staff", { token });
step("staff", st, st.json?.staff?.length > 0, (st.json?.staff ?? []).map((p: { name: string; role?: string }) => `${p.name}${p.role ? ` (${p.role})` : ""}`).join("; "));

const checkup = services[0]?.id;
const from = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=${checkup}&from=${from}&to=${to}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 1, `${services[0]?.name}, ${from} to ${to}: ${slots.length} open times, first ${slots[0]?.date} ${slots[0]?.local_time} (${av.json?.timezone}); one Zoho call per day and staff member`);

const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: checkup, start: slots[0]?.start } });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
const price = q.json?.offer?.offer?.price;
step("quote", q, q.json?.state === "available" && signedOk, `signed for ${q.json?.offer?.offer?.appointment?.local_time}, ${price ? `${(price.total / 100).toFixed(2)} ${price.currency}` : "no price"}, booked by ${q.json?.offer?.offer?.booking?.methods}`);
const body = { method: "instant", offer: q.json?.offer?.signature?.jws, service: checkup, start: slots[0]?.start, customer: CUSTOMER };
const made = await bizplug.call("POST", "/v1/appointment", { token, body });
step("appointment", made, made.json?.state === "confirmed", `confirmed: a Zoho Bookings appointment, id ${String(made.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/appointment", { token, body });
step("the same offer again", again, again.json?.id === made.json?.id, "the same appointment: one offer, one appointment");
const state = await bizplug.call("GET", `/v1/appointment/${made.json?.id}`, { token });
step("state", state, state.json?.state === "confirmed", `${state.json?.state}, ${state.json?.date} ${state.json?.local_time}`);

const later = slots.find((s) => s.date !== slots[0]?.date) ?? slots[1];
const q2 = await bizplug.call("POST", "/v1/quote", { token, body: { service: checkup, start: later?.start } });
const mv = await bizplug.call("POST", `/v1/appointment/${made.json?.id}/reschedule`, { token, body: { offer: q2.json?.offer?.signature?.jws, service: checkup, start: later?.start } });
step("reschedule", mv, mv.json?.state === "confirmed" && mv.json?.previous_id === made.json?.id, `moved to ${later?.date} ${later?.local_time}; the same Zoho appointment`);
const del = await bizplug.call("DELETE", `/v1/appointment/${mv.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "cancelled in Zoho Bookings");

const staffId = (st.json?.staff ?? []).at(-1)?.id as string | undefined;
const mine = ((await bizplug.call("GET", `/v1/availability?service=${checkup}&from=${from}&to=${to}&staff=${staffId}`, { token })).json?.slots ?? []) as Slot[];
const q3 = await bizplug.call("POST", "/v1/quote", { token, body: { service: checkup, start: mine[0]?.start, staff: staffId } });
const withStaff = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "instant", offer: q3.json?.offer?.signature?.jws, service: checkup, start: mine[0]?.start, staff: staffId, customer: CUSTOMER } });
step("appointment with a chosen staff member", withStaff, withStaff.json?.state === "confirmed", `with ${q3.json?.offer?.offer?.appointment?.staff?.name} at ${mine[0]?.date} ${mine[0]?.local_time}`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Connection token (for the conformance runner's --token):\n${token}`);
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
