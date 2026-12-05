// The Shopify adapter on your machine in one command, with the tests' stand-in for Shopify: no Shopify store, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, the catalog, a search, a
// signed quote with Shopify's tax, an order (a draft order in Shopify), its state and cancelling.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { shopify } from "../src/orders.ts";
import { CUSTOMER, fakeShopify, FIELDS } from "../test/helpers.ts";

for (const name of Object.keys(process.env)) if (name.startsWith("SHOPIFY_")) delete process.env[name];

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
const running = await run([shopify], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeShopify({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const o = createCaller({ baseUrl: root, listing: "shopify", key, kid: "bizplug-dev" });
console.log(`Shopify adapter on ${root} (order/1, DRAFT), with a stand-in for Shopify. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const usd = (minor: number) => `${(minor / 100).toFixed(2)} USD`;

const unsigned = await o.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await o.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, pickup_hours: "mon-sun 00:00-24:00" } } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the connection itself, sealed`);
const token = c.json?.connection_token as string;
const menu = await o.call("GET", "/v1/menu", { token });
const blazer = menu.json?.items?.find((i: { id: string }) => i.id === "8001");
step("catalog", menu, menu.status === 200 && Boolean(blazer), `${menu.json?.items?.length} products in ${menu.json?.categories?.length} collections; ${blazer?.name} from ${usd(blazer?.price)} in ${blazer?.variants?.length} variants (${blazer?.variants?.map((v: { name: string; stock?: number }) => `${v.name}${v.stock !== undefined ? `, ${v.stock} left` : ""}`).join("; ")})`);
const search = await o.call("GET", "/v1/menu?q=tote", { token });
step("search", search, search.json?.items?.length === 1, `"tote": ${search.json?.items?.[0]?.name}, found by Shopify's own search`);
const basket = { items: [{ item: "8001", variant: "44001", quantity: 2 }, { item: "8002", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await o.call("POST", "/v1/quote", { token, body: basket });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
const price = q.json?.offer?.offer?.price;
step("quote", q, q.json?.state === "quoteable" && signedOk, `2 blazers (Black / M) and a tote: ${usd(price?.subtotal)} + ${price?.taxes?.map((t: { label: string; amount: number }) => `${t.label} ${usd(t.amount)}`).join(" + ")} = ${usd(price?.total)}, calculated by Shopify, signed`);
const order = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await o.call("POST", "/v1/order", { token, body: order });
step("order host_confirms", placed, placed.json?.state === "requested", `requested: a draft order in Shopify holding the items, id ${String(placed.json?.id).slice(0, 16)}...`);
const again = await o.call("POST", "/v1/order", { token, body: order });
step("the same quote ordered again", again, placed.json?.state === "requested" && again.json?.id === placed.json?.id, "the same order: one quote, one draft");
const st = await o.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st, st.json?.state === "requested", st.json?.state);
const del = await o.call("DELETE", `/v1/order/${placed.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "the draft order is withdrawn from Shopify");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
