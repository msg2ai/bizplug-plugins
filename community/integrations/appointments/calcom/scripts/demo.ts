// The Cal.com adapter on your machine in one command, with the tests' stand-in for Cal.com: no Cal.com account, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, services, open times, a
// signed offer, an appointment (made once), its state, moving it, cancelling it; then a request the business
// confirms, and a paid service sent to the business's own booking page.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { calcom } from "../src/app.ts";
import { CUSTOMER, fakeCalcom, FIELDS } from "../test/helpers.ts";

// The stand-in answers at Cal.com's own address: what this shell sets for a real Cal.com is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("CALCOM_")) delete process.env[name];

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
const running = await run([calcom], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeCalcom({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const bizplug = createCaller({ baseUrl: root, listing: "calcom", key, kid: "bizplug-dev" });
console.log(`Cal.com adapter on ${root} (appt/1, DRAFT), with a stand-in for Cal.com. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Slot = { start: string; date: string; local_time: string };

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the API key sealed inside`);
const token = c.json?.connection_token as string;

const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.json?.timezone === "Europe/Brussels", `${loc.json?.name}, ${loc.json?.timezone}, ${loc.json?.hours?.length} opening periods a week`);
const sv = await bizplug.call("GET", "/v1/services", { token });
step("services", sv, sv.json?.services?.length > 0, (sv.json?.services ?? []).map((s: { name: string; duration_minutes: number; methods?: string[] }) => `${s.name} ${s.duration_minutes} min (${s.methods?.join("/") ?? "not online"})`).join("; "));

const from = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=1201&from=${from}&to=${to}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 1, `Check-up, ${from} to ${to}: ${slots.length} open times, first ${slots[0]?.date} ${slots[0]?.local_time} (${av.json?.timezone})`);

const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: "1201", start: slots[0]?.start } });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "available" && signedOk, `signed for ${q.json?.offer?.offer?.appointment?.local_time}, ${q.json?.offer?.offer?.appointment?.duration_minutes} minutes, booked by ${q.json?.offer?.offer?.booking?.methods}`);
const body = { method: "instant", offer: q.json?.offer?.signature?.jws, service: "1201", start: slots[0]?.start, customer: CUSTOMER };
const made = await bizplug.call("POST", "/v1/appointment", { token, body });
step("appointment instant", made, made.json?.state === "confirmed", `confirmed: a Cal.com booking, id ${String(made.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/appointment", { token, body });
step("the same offer again", again, again.json?.id === made.json?.id, "the same appointment: one offer, one booking");
const st = await bizplug.call("GET", `/v1/appointment/${made.json?.id}`, { token });
step("state", st, st.json?.state === "confirmed", `${st.json?.state}, ${st.json?.date} ${st.json?.local_time}`);

const q2 = await bizplug.call("POST", "/v1/quote", { token, body: { service: "1201", start: slots[1]?.start } });
const mv = await bizplug.call("POST", `/v1/appointment/${made.json?.id}/reschedule`, { token, body: { offer: q2.json?.offer?.signature?.jws, service: "1201", start: slots[1]?.start } });
step("reschedule", mv, mv.json?.state === "confirmed" && mv.json?.previous_id === made.json?.id, `moved to ${slots[1]?.local_time}; Cal.com gave it a new booking`);
const del = await bizplug.call("DELETE", `/v1/appointment/${mv.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "cancelled in Cal.com");

const av2 = await bizplug.call("GET", `/v1/availability?service=1202&from=${from}&to=${to}`, { token });
const s2 = (av2.json?.slots ?? []) as Slot[];
const q3 = await bizplug.call("POST", "/v1/quote", { token, body: { service: "1202", start: s2[0]?.start } });
const req = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "host_confirms", offer: q3.json?.offer?.signature?.jws, service: "1202", start: s2[0]?.start, customer: CUSTOMER } });
step("appointment host_confirms", req, req.json?.state === "requested", "requested: a pending Cal.com booking the business confirms there");

const s3 = ((await bizplug.call("GET", `/v1/availability?service=1203&from=${from}&to=${to}`, { token })).json?.slots ?? []) as Slot[];
const q4 = await bizplug.call("POST", "/v1/quote", { token, body: { service: "1203", start: s3[0]?.start } });
const link = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "partner_link", offer: q4.json?.offer?.signature?.jws, service: "1203", start: s3[0]?.start } });
const price = q4.json?.offer?.offer?.price;
step("appointment partner_link", link, link.json?.state === "redirect", `a paid service (${price ? `${(price.total / 100).toFixed(2)} ${price.currency}` : "?"}): the customer books and pays on the business's Cal.com page, through ${String(link.json?.url).slice(0, 40)}...`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
