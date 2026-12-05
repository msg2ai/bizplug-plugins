// The Rezdy adapter on your machine in one command, with the tests' stand-in for Rezdy's API: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it
// over HTTP, every request signed with the development key: connect, the reads, a signed quote, a booking (made once,
// however often it is sent), its state and cancelling. Nothing leaves this machine.
//   npm run demo                plays and exits (0 when every step answered as activity/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { CUSTOMER, FIELDS, fakeRezdy } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.REZDY_API_BASE;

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
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeRezdy({ now: Date.now }).fetch, quiet: true });
const base = running.apps[0].cfg.baseUrl.toString().replace(/\/$/, "");
const b = createCaller({ baseUrl: base, listing: "rezdy", key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Rezdy adapter (activity/1, DRAFT) on ${base}, with a stand-in for Rezdy. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: () => string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say() : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const euro = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;

const unsigned = await b.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, () => "refused (401)");
const c = await b.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, () => `"${c.json.label}"; the token is the connection itself, sealed`);
const token = c.json?.connection_token as string;
const st = await b.call("GET", "/v1/status", { token });
step("status", st, st.json?.ok === true, () => `${st.json.items} products`);
const loc = await b.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200, () => `${loc.json.name}, ${loc.json.timezone}, ${loc.json.currency}, books by ${loc.json.methods.join(", ")}`);
const products = await b.call("GET", "/v1/products", { token });
const tour = products.json?.products?.find((p: { timed: boolean }) => p.timed);
step("products", products, Boolean(tour), () => `${products.json.products.length} products; ${tour.title}: ${tour.ticket_categories.map((t: { name: string; price: number }) => `${t.name} ${euro(t.price)}`).join(", ")}`);
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const av = await b.call("GET", `/v1/availability?product=${tour?.id}&from=${day(3)}&to=${day(9)}`, { token });
const open = (av.json?.slots ?? []).find((s: { available: boolean }) => s.available);
step("availability", av, Boolean(open), () => `${day(3)} to ${day(9)}: first open ${open.date} ${open.local_time} ${av.json.timezone} (${open.start}), ${open.remaining} places left`);
const ask = { product: tour?.id, date: open?.date, start: open?.start, tickets: tour?.ticket_categories?.slice(0, 2).map((t: { id: string }, i: number) => ({ category: t.id, quantity: i ? 1 : 2 })) };
const q = await b.call("POST", "/v1/quote", { token, body: ask });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "quoteable" && signed, () => `2 adults and a child: ${euro(q.json.offer.offer.price.total)}, signed, valid until ${q.json.offer.offer.valid_until}`);
const body = { method: "instant", offer: q.json?.offer?.signature?.jws, ...ask, customer: CUSTOMER };
const booked = await b.call("POST", "/v1/book", { token, body });
step("book instant", booked, booked.json?.state === "confirmed", () => `confirmed in Rezdy, reference ${booked.json.reference}`);
const again = await b.call("POST", "/v1/book", { token, body });
step("the same quote booked again", again, Boolean(booked.json?.id) && again.json?.id === booked.json?.id, () => "the same booking: one quote, one booking");
const state = await b.call("GET", `/v1/book/${booked.json?.id}`, { token });
step("booking state", state, state.json?.state === "confirmed", () => `${state.json.state}, ${state.json.tickets} tickets on ${state.json.date}`);
const del = await b.call("DELETE", `/v1/book/${booked.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", () => `cancelled in Rezdy`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${base}. A connection token for your own calls: ${token}\nCtrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
