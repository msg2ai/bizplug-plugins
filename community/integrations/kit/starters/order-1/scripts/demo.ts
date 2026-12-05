// The whole adapter on your machine in one command, with the tests' stand-in for Starter Shop: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it
// over HTTP, every request signed with the development key: connect, the shop, the catalog, a search, a signed quote,
// an order, the same order again, its state and cancelling it. Nothing leaves this machine.
//   npm run demo                plays and exits (0 when everything BizPlug needs answered)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../src/index.ts";
import { adapter } from "../src/app.ts";
import { CUSTOMER, FIELDS, fakeSystem } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
for (const name of Object.keys(process.env)) if (name.startsWith("STARTER_")) delete process.env[name];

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
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeSystem().fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`${adapter.id} on ${root} (order/1, DRAFT), with a stand-in for Starter Shop. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: () => string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say() : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const eur = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, () => "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, () => `"${c.json.label}"; the token is the connection itself, sealed`);
const token = c.json?.connection_token as string;
const status = await bizplug.call("GET", "/v1/status", { token });
step("status", status, status.json?.ok === true, () => "the key still works");
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200 && Boolean(loc.json.timezone), () => `${loc.json.name}, ${loc.json.address?.city} (${loc.json.timezone}); ${loc.json.methods.join(", ")}`);
const menu = await bizplug.call("GET", "/v1/menu", { token });
const blazer = menu.json?.items?.find((i: { id: string }) => i.id === "101");
step("menu", menu, menu.status === 200 && blazer?.variant_required === true, () => `${menu.json.items.length} products; ${blazer.name} from ${eur(blazer.price)} in ${blazer.variants.map((v: { name: string; stock?: number }) => `${v.name}${v.stock !== undefined ? ` (${v.stock} left)` : ""}`).join(", ")}`);
const search = await bizplug.call("GET", "/v1/menu?q=tote", { token });
step("search", search, search.json?.items?.length === 1, () => `"tote": ${search.json.items[0].name}, found by the shop's own search`);
const basket = { items: [{ item: "101", variant: "101-bm", quantity: 2 }, { item: "102", options: ["wrap"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await bizplug.call("POST", "/v1/quote", { token, body: basket });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "quoteable" && Boolean(signed), () => `2 blazers (Black / M) and a gift-wrapped tote: ${eur(q.json.offer.offer.price.total)}, signed`);
const short = await bizplug.call("POST", "/v1/quote", { token, body: { ...basket, items: [{ item: "101", variant: "101-bm", quantity: 4 }] } });
step("quote beyond the stock", short, short.json?.problems?.[0]?.reason === "insufficient_stock", () => `unavailable: ${short.json.problems[0].stock} left`);
const order = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await bizplug.call("POST", "/v1/order", { token, body: order });
step("order host_confirms", placed, placed.json?.state === "requested", () => `requested, for the shop to accept: id ${String(placed.json.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/order", { token, body: order });
step("the same quote ordered again", again, placed.json?.id !== undefined && again.json?.id === placed.json.id, () => "the same order: one quote, one order");
const st = await bizplug.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st, st.json?.state === "requested", () => st.json.state);
const del = await bizplug.call("DELETE", `/v1/order/${placed.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", () => "withdrawn from Starter Shop");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
