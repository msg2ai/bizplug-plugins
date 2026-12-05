// The Zenoti adapter on your machine in one command, with the tests' stand-in for Zenoti: no Zenoti account, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, the center, its services
// and therapists, open times, a signed offer, an appointment (made once), its state, moving it, cancelling it.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { zenoti } from "../src/app.ts";
import { CUSTOMER, FACIAL, fakeZenoti, FIELDS } from "../test/helpers.ts";

// The stand-in answers at Zenoti's own address: what this shell sets for a real Zenoti is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("ZENOTI_")) delete process.env[name];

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
const running = await run([zenoti], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeZenoti({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: "zenoti", key: loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Zenoti adapter on ${root} (appt/1, DRAFT), with a stand-in for Zenoti. Nothing here calls the real one.\n`);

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
step("location", loc, !!loc.json?.timezone, `${loc.json?.name}, ${loc.json?.timezone}, ${loc.json?.hours?.length} opening periods a week`);
const sv = await bizplug.call("GET", "/v1/services", { token });
step("services", sv, sv.json?.services?.length > 0, (sv.json?.services ?? []).map((s: { name: string; duration_minutes: number; price: number | null; bookable_online: boolean }) => `${s.name} ${s.duration_minutes} min${s.price === null ? "" : ` ${(s.price / 100).toFixed(2)}`}${s.bookable_online ? "" : " (not online)"}`).join("; "));
const st = await bizplug.call("GET", "/v1/staff", { token });
const anna = st.json?.staff?.[0];
step("staff", st, st.json?.staff?.length > 0, (st.json?.staff ?? []).map((s: { name: string }) => s.name).join(", "));

// Three weekdays from today (the stand-in's center is closed on Sundays).
const from = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=${FACIAL}&from=${from}&to=${to}&staff=${anna?.id}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 1, `Signature facial with ${anna?.name}, ${from} to ${to}: ${slots.length} open times, first ${slots[0]?.date} ${slots[0]?.local_time} (${av.json?.timezone})`);

const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: FACIAL, start: slots[0]?.start, staff: anna?.id } });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
const price = q.json?.offer?.offer?.price;
step("quote", q, q.json?.state === "available" && signedOk, `signed for ${q.json?.offer?.offer?.appointment?.local_time} with ${q.json?.offer?.offer?.appointment?.staff?.name}, ${price ? `${(price.total / 100).toFixed(2)} ${price.currency}` : "no exact price"}`);
const body = { method: "instant", offer: q.json?.offer?.signature?.jws, service: FACIAL, start: slots[0]?.start, staff: anna?.id, customer: CUSTOMER };
const made = await bizplug.call("POST", "/v1/appointment", { token, body });
step("appointment instant", made, made.json?.state === "confirmed", `confirmed: a Zenoti appointment on an invoice, id ${String(made.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/appointment", { token, body });
step("the same offer again", again, again.json?.id === made.json?.id, "the same appointment: one offer, one appointment");
const state = await bizplug.call("GET", `/v1/appointment/${made.json?.id}`, { token });
step("state", state, state.json?.state === "confirmed", `${state.json?.state}, ${state.json?.date} ${state.json?.local_time}`);

const q2 = await bizplug.call("POST", "/v1/quote", { token, body: { service: FACIAL, start: slots[2]?.start, staff: anna?.id } });
const mv = await bizplug.call("POST", `/v1/appointment/${made.json?.id}/reschedule`, { token, body: { offer: q2.json?.offer?.signature?.jws, service: FACIAL, start: slots[2]?.start, staff: anna?.id } });
step("reschedule", mv, mv.json?.state === "confirmed" && mv.json?.previous_id === made.json?.id, `moved to ${slots[2]?.local_time} on the same invoice`);
const del = await bizplug.call("DELETE", `/v1/appointment/${mv.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "the invoice cancelled in Zenoti");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
