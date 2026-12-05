// The whole adapter on your machine in one command, with the tests' stand-in for resOS: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it
// over HTTP, every request signed with the development key: connect, the restaurant, a day's open times, a signed
// offer, a reservation request (twice: one booking), its state and cancelling. Nothing leaves this machine.
//   npm run demo                plays and exits (0 when every step answered as table/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { addDays, createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { CUSTOMER, FIELDS, fakeResos } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.RESOS_API_BASE;
delete process.env.ADAPTER_BASE_URL;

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
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeResos({ now: Date.now }).fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: running.apps[0].cfg.listingId, key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`${adapter.id} (table/1) on ${root}, with a stand-in for resOS. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is the connection itself, sealed`);
const token = c.json?.connection_token as string;
const st = await bizplug.call("GET", "/v1/status", { token });
step("status", st, st.json?.ok === true, st.json?.label);
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200 && Boolean(loc.json?.timezone), `${loc.json?.name}, ${loc.json?.timezone}, ${loc.json?.methods?.join(", ")}`);

// The first day from tomorrow with an open time for four.
type Slot = { slot: string; local_time: string; available: boolean };
let av: Answer = unsigned;
let open: Slot | undefined;
for (let i = 1; i <= 7 && !open; i++) {
  av = await bizplug.call("GET", `/v1/availability?date=${addDays(new Date().toISOString().slice(0, 10), i)}&party=4`, { token });
  open = (av.json?.slots ?? []).find((s: Slot) => s.available);
}
step("availability", av, Boolean(open), `${av.json?.date}, 4 people: ${(av.json?.slots ?? []).filter((s: Slot) => s.available).length} open times, first ${open?.local_time} (${av.json?.timezone})`);
const q = await bizplug.call("POST", "/v1/quote", { token, body: { slot: open?.slot, party: 4 } });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "available" && signed, `signed for ${q.json?.offer?.offer?.reservation?.local_time}, ${q.json?.offer?.offer?.reservation?.duration_minutes} minutes`);
const body = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, slot: open?.slot, party: 4, customer: CUSTOMER, note: "A high chair, please." };
const res = await bizplug.call("POST", "/v1/reservation", { token, body });
step("reservation host_confirms", res, res.json?.state === "requested", "a booking with status request in resOS; the restaurant confirms it there");
const again = await bizplug.call("POST", "/v1/reservation", { token, body });
step("the same offer reserved again", again, again.json?.id === res.json?.id, "the same reservation: one offer, one booking");
const state = await bizplug.call("GET", `/v1/reservation/${res.json?.id}`, { token });
step("reservation state", state, state.json?.state === "requested", `${state.json?.state}, ${state.json?.party} people at ${state.json?.slot}`);
const del = await bizplug.call("DELETE", `/v1/reservation/${res.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "cancelled in resOS");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. A fresh connection token for your own calls: ${(await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } })).json?.connection_token}\nCtrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
