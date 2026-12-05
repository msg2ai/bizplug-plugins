// The Booqable adapter on your machine in one command, with the tests' stand-in for Booqable: no Booqable account, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug
// against it over HTTP, every request signed with the development key: connect, locations, resources, availability for
// a range, a signed quote, a booking request (and the same offer again), its state and cancelling, then an instant
// booking and a time already taken.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { booqable } from "../src/rental.ts";
import { CUSTOMER, fakeBooqable, FIELDS, P } from "../test/helpers.ts";

// The stand-in answers at Booqable's own addresses: what this shell sets for the real Booqable is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("BOOQABLE_")) delete process.env[name];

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
const stand = fakeBooqable({ now: Date.now });
const running = await run([booqable], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: stand.fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const bizplug = createCaller({ baseUrl: root, listing: "booqable", key, kid: "bizplug-dev" });
console.log(`Booqable adapter (rental/1, DRAFT) on ${root}, with a stand-in for Booqable. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const euro = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;
/** A UTC time `days` from now at `hour`:00 UTC, whole minutes. */
const at = (days: number, hour: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString().replace(/\.000Z$/, "Z");
};

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, confirmation: "both" } } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the connection itself, sealed`);
const token = c.json?.connection_token as string;

const locs = await bizplug.call("GET", "/v1/locations", { token });
step("locations", locs, locs.json?.locations?.length === 2, locs.json?.locations?.map((l: { name: string; timezone: string }) => `${l.name} (${l.timezone})`).join(", "));
const res = await bizplug.call("GET", "/v1/resources", { token });
step("resources", res, res.json?.resources?.length === 5, res.json?.resources?.map((r: { name: string; type: string; rates: { unit: string; price: number }[] }) => `${r.name} [${r.type}]${r.rates[0] ? ` ${euro(r.rates[0].price)}/${r.rates[0].unit}` : ""}`).join("; "));

const day = { start: at(2, 8), end: at(2, 16) };
const av = await bizplug.call("GET", `/v1/availability?start=${day.start}&end=${day.end}`, { token });
step("availability", av, av.json?.results?.every((x: { available: boolean }) => x.available), `${day.start} to ${day.end}: ${av.json?.results?.length} resources free, ${av.json?.results?.[0]?.quantity_available} city bikes`);

const rental = { resource: P.bike, start: at(3, 9), end: at(6, 9), quantity: 2, extras: [{ id: P.helmet, quantity: 2 }] };
const q = await bizplug.call("POST", "/v1/quote", { token, body: rental });
const o = q.json?.offer?.offer;
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(o);
step("quote", q, q.json?.state === "quoteable" && signedOk, `2 city bikes with helmets, ${o?.rental?.local_start} to ${o?.rental?.local_end} ${o?.rental?.timezone}: ${euro(o?.price?.total)} (${o?.lines?.map((l: { label: string }) => l.label).join(" + ")}), deposit ${euro(o?.deposit?.amount ?? 0)}, signed until ${o?.valid_until}`);
const body = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...rental, customer: CUSTOMER, note: "Two adults, arriving by train." };
const booked = await bizplug.call("POST", "/v1/book", { token, body });
step("book host_confirms", booked, booked.json?.state === "requested", `requested: a draft order in Booqable the business reserves, id ${String(booked.json?.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/book", { token, body });
step("the same offer booked again", again, again.json?.id === booked.json?.id && stand.state.orders.size === 1, "the same booking: one offer, one order");
const st = await bizplug.call("GET", `/v1/book/${booked.json?.id}`, { token });
step("booking state", st, st.json?.state === "requested", `${st.json?.state}, ${st.json?.start} to ${st.json?.end}`);
const del = await bizplug.call("DELETE", `/v1/book/${booked.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "the order is canceled in Booqable");

const room = { resource: P.room, start: at(2, 9), end: at(2, 11) };
const rq = await bizplug.call("POST", "/v1/quote", { token, body: room });
const inst = await bizplug.call("POST", "/v1/book", { token, body: { method: "instant", offer: rq.json?.offer?.signature?.jws, ...room, customer: CUSTOMER } });
step("book instant", inst, inst.json?.state === "confirmed", `the meeting room, ${rq.json?.offer?.offer?.rental?.local_start} to ${rq.json?.offer?.offer?.rental?.local_end}: reserved in Booqable, ${euro(rq.json?.offer?.offer?.price?.total)}`);
const overlap = await bizplug.call("POST", "/v1/quote", { token, body: { resource: P.room, start: at(2, 10), end: at(2, 12) } });
step("an overlapping time", overlap, overlap.json?.state === "unavailable", `unavailable (${overlap.json?.reason})`);
const touching = await bizplug.call("POST", "/v1/quote", { token, body: { resource: P.room, start: at(2, 11), end: at(2, 12) } });
step("the hour after it", touching, touching.json?.state === "quoteable", "free: [start, end) ranges that only touch do not overlap");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
