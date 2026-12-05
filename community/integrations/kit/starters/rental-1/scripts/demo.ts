// The whole adapter on your machine in one command, with the tests' stand-in for Starter Rentals: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it over
// HTTP, every request signed with the development key: connect, locations, resources, availability, a signed quote,
// a booking (and the same offer again), its state and cancelling, then an instant booking and a time already taken.
//   npm run demo                plays and exits (0 when every step answered as rental/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../src/index.ts";
import { adapter } from "../src/app.ts";
import { CUSTOMER, FIELDS, fakeSystem } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.STARTER_API_BASE;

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
const system = fakeSystem({ now: Date.now });
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: system.fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: "starter", key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Starter Rentals adapter (rental/1, DRAFT) on ${root}, with a stand-in for Starter Rentals. Nothing leaves this machine.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const money = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;
/** A UTC time `days` from now at `hour`:00 UTC. */
const at = (days: number, hour: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString().replace(/\.000Z$/, "Z");
};

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is the connection itself, sealed`);
const token = c.json?.connection_token as string;
const st = await bizplug.call("GET", "/v1/status", { token });
step("status", st, st.json?.ok === true, `${st.json?.resources} resources`);

const locs = await bizplug.call("GET", "/v1/locations", { token });
step("locations", locs, locs.json?.locations?.length > 0, locs.json?.locations?.map((l: { name: string; timezone: string }) => `${l.name} (${l.timezone})`).join(", "));
const res = await bizplug.call("GET", "/v1/resources", { token });
step("resources", res, res.json?.resources?.length > 0, res.json?.resources?.map((r: { name: string; rates: { unit: string; price: number }[] }) => `${r.name}${r.rates[0] ? ` ${money(r.rates[0].price)}/${r.rates[0].unit}` : ""}`).join("; "));
const window = { start: at(2, 8), end: at(2, 16) };
const av = await bizplug.call("GET", `/v1/availability?start=${window.start}&end=${window.end}`, { token });
step("availability", av, av.status === 200 && av.json?.results?.every((x: { available: boolean }) => x.available), `${window.start} to ${window.end}: ${av.json?.results?.length} resources free`);

const rental = { resource: "city-bike", start: at(3, 9), end: at(3, 12), quantity: 2, extras: [{ id: "helmet", quantity: 2 }] };
const q = await bizplug.call("POST", "/v1/quote", { token, body: rental });
const o = q.json?.offer?.offer;
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(o);
step("quote", q, q.json?.state === "quoteable" && signed, `${o?.rental?.local_start} to ${o?.rental?.local_end} ${o?.rental?.timezone}: ${money(o?.price?.total)} (${o?.lines?.map((l: { label: string }) => l.label).join(" + ")}), signed until ${o?.valid_until}`);
const body = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...rental, customer: CUSTOMER, note: "Arriving by train." };
const booked = await bizplug.call("POST", "/v1/book", { token, body });
step("book host_confirms", booked, booked.json?.state === "requested", "requested: an option in Starter Rentals the business confirms");
const again = await bizplug.call("POST", "/v1/book", { token, body });
step("the same offer booked again", again, again.json?.id === booked.json?.id && system.bookings.size === 1, "the same booking: one offer, one booking");
const state = await bizplug.call("GET", `/v1/book/${booked.json?.id}`, { token });
step("booking state", state, state.json?.state === "requested", `${state.json?.state}, ${state.json?.start} to ${state.json?.end}`);
const del = await bizplug.call("DELETE", `/v1/book/${booked.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "cancelled in Starter Rentals");

const room = { resource: "meeting-room", start: at(2, 9), end: at(2, 11) };
const rq = await bizplug.call("POST", "/v1/quote", { token, body: room });
const inst = await bizplug.call("POST", "/v1/book", { token, body: { method: "instant", offer: rq.json?.offer?.signature?.jws, ...room, customer: CUSTOMER } });
step("book instant", inst, inst.json?.state === "confirmed", `the meeting room, ${money(rq.json?.offer?.offer?.price?.total ?? 0)}: confirmed at once`);
const overlap = await bizplug.call("POST", "/v1/quote", { token, body: { ...room, start: at(2, 10), end: at(2, 12) } });
step("an overlapping time", overlap, overlap.json?.state === "unavailable", `unavailable (${overlap.json?.reason})`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
