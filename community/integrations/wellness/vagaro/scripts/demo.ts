// The whole adapter on your machine in one command, with the tests' stand-in for Vagaro: no account anywhere, no
// database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it over
// HTTP, every request signed with the development key: connect, the business, its services and staff, open times, a
// signed offer, and the hand-off to the business's own Vagaro booking page. Nothing leaves this machine.
//   npm run demo                plays and exits (0 when every step answered as appt/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { vagaro } from "../src/app.ts";
import { API, FIELDS, fakeVagaro } from "../test/helpers.ts";

// The stand-in answers at its own address, whatever this shell has set.
for (const name of Object.keys(process.env)) if (name.startsWith("VAGARO_")) delete process.env[name];
process.env.VAGARO_API_BASE = API;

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
const running = await run([vagaro], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeVagaro().fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: vagaro.id, key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`${vagaro.id} on ${root} (appt/1, DRAFT), with a stand-in for Vagaro. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Slot = { start: string; date: string; local_time: string };

const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the client secret is sealed inside the token`);
const token = c.json?.connection_token as string;
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, typeof loc.json?.timezone === "string", `${loc.json?.name}, ${loc.json?.timezone}, booked on ${loc.json?.booking_url}`);
const sv = await bizplug.call("GET", "/v1/services", { token });
const services = (sv.json?.services ?? []) as { id: string; name: string; duration_minutes: number }[];
step("services", sv, services.length > 0, services.map((s) => `${s.name} ${s.duration_minutes} min`).join("; "));
const st = await bizplug.call("GET", "/v1/staff", { token });
step("staff", st, st.json?.staff?.length > 0, (st.json?.staff ?? []).map((p: { name: string }) => p.name).join(", "));

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const av = await bizplug.call("GET", `/v1/availability?service=${encodeURIComponent(services[0]?.id)}&from=${day(1)}&to=${day(7)}`, { token });
const slots = (av.json?.slots ?? []) as Slot[];
step("availability", av, slots.length > 1, `${slots.length} open times from ${day(1)} to ${day(7)}, first ${slots[0]?.date} ${slots[0]?.local_time} (${av.json?.timezone})`);
const q = await bizplug.call("POST", "/v1/quote", { token, body: { service: services[0]?.id, start: slots[0]?.start } });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "available" && signed, `a signed offer for ${q.json?.offer?.offer?.appointment?.local_time}, booked by ${q.json?.offer?.offer?.booking?.methods}`);
const made = await bizplug.call("POST", "/v1/appointment", { token, body: { method: "partner_link", offer: q.json?.offer?.signature?.jws, service: services[0]?.id, start: slots[0]?.start } });
step("appointment", made, made.json?.state === "redirect", `the customer books on the business's Vagaro page: ${made.json?.url}`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
