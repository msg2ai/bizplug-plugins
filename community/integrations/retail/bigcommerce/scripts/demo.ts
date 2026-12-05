// The BigCommerce adapter on your machine in one command, with the tests' stand-in for BigCommerce: no store, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, the location, the catalog, a
// search, a signed quote, an order (an order awaiting payment in BigCommerce), its state and cancelling.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { bigcommerce } from "../src/orders.ts";
import { CUSTOMER, fakeBigCommerce, FIELDS } from "../test/helpers.ts";

// The stand-in answers at BigCommerce's own address, whatever this shell has set.
for (const name of Object.keys(process.env)) if (name.startsWith("BIGCOMMERCE_")) delete process.env[name];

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
const running = await run([bigcommerce], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeBigCommerce({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const o = createCaller({ baseUrl: root, listing: "bigcommerce", key, kid: "bizplug-dev" });
console.log(`BigCommerce adapter on ${root} (order/1, DRAFT), with a stand-in for BigCommerce. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const gbp = (minor: number) => `${(minor / 100).toFixed(2)} GBP`;
// Open all day, every day: the demo runs at any hour.
const fields = { ...FIELDS, pickup_hours: "mon-sun 00:00-24:00" };

const unsigned = await o.call("POST", "/v1/connect", { body: { fields }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await o.call("POST", "/v1/connect", { body: { fields } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the connection itself, sealed`);
const token = c.json?.connection_token as string;
const loc = await o.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200, `${loc.json?.name}, ${loc.json?.address?.line1}, ${loc.json?.address?.city}; ${loc.json?.timezone}`);
const menu = await o.call("GET", "/v1/menu", { token });
const blazer = menu.json?.items?.find((i: { id: string }) => i.id === "111");
step("catalog", menu, menu.status === 200 && Boolean(blazer), `${menu.json?.items?.length} products in ${menu.json?.categories?.length} categories; ${blazer?.name} from ${gbp(blazer?.price)} in ${blazer?.variants?.length} variants, with a ${blazer?.option_groups?.[0]?.name?.toLowerCase()}`);
const search = await o.call("GET", "/v1/menu?q=tote", { token });
step("search", search, search.json?.items?.length === 1, `"tote": ${search.json?.items?.[0]?.name}, found by BigCommerce's own keyword search`);
const basket = { items: [{ item: "111", variant: "201", options: ["31.42"], quantity: 2 }, { item: "112", options: ["32.43"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await o.call("POST", "/v1/quote", { token, body: basket });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "quoteable" && signedOk, `2 blazers (Black / M, initials) and a tote: ${gbp(q.json?.offer?.offer?.price?.total)}, VAT included as the store enters its prices, signed`);
const order = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await o.call("POST", "/v1/order", { token, body: order });
step("order host_confirms", placed, placed.json?.state === "requested", `requested: an order awaiting payment in BigCommerce, id ${String(placed.json?.id).slice(0, 16)}...`);
const again = await o.call("POST", "/v1/order", { token, body: order });
step("the same quote ordered again", again, placed.json?.state === "requested" && again.json?.id === placed.json?.id, "the same order: one quote, one order");
const st = await o.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st, st.json?.state === "requested", st.json?.state);
const del = await o.call("DELETE", `/v1/order/${placed.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "the order is set to Cancelled in BigCommerce");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. A connection token for conform.ts: ${token}\nCtrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
