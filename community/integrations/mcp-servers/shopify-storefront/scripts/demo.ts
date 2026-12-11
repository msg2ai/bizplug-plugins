// The whole adapter on your machine in one command. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, the store, its catalog, a
// search, a signed quote, the cart and the way to the store's checkout, and the same order again.
//   npm run demo                                   with the tests' stand-in for a store: nothing leaves this machine
//   npm run demo -- --store your-store.com         with a real Shopify store, as anybody may ask it: reads only
//   npm run demo -- --store your-store.com --cart  and makes carts on it for the quote, which nobody pays for and
//                                                  which end by themselves
//   npm run demo -- --keep                         then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { FIELDS, fakeStore } from "../test/helpers.ts";

// The profile named to a store is the one this script decides, whatever this shell has set.
for (const name of Object.keys(process.env)) if (name.startsWith("SHOPIFY_STOREFRONT_")) delete process.env[name];

const keep = process.argv.includes("--keep");
const at = process.argv.indexOf("--store");
const real = at > 0 ? process.argv[at + 1] : undefined;
// A quote makes a cart on the store. Against a real one that is only done when asked.
const cart = !real || process.argv.includes("--cart");
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), ...(real ? {} : { fetch: fakeStore().fetch }), quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`${adapter.id} on ${root} (order/1, DRAFT), ${real ? `asking the Shopify store ${real}, with Shopify's sample agent profile` : "with a stand-in for a Shopify store. Nothing here calls a real one"}.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: () => string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say() : `${r.status} ${r.text.slice(0, 300)}`}`);
}
type Item = { id: string; name: string; price: number | null; available: boolean; variants?: { id: string; name: string; price: number | null; available: boolean }[] };
const fields = real ? { store: real, timezone: "Etc/UTC" } : FIELDS;

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, () => "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields } });
step("connect", c, c.status === 200, () => `"${c.json.label}"; the token is the connection itself, sealed`);
const token = c.json?.connection_token as string;
const status = await bizplug.call("GET", "/v1/status", { token });
step("status", status, status.json?.ok === true, () => "the store still answers");
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200 && Boolean(loc.json.currency), () => `${loc.json.name} (${loc.json.currency}); orders by ${loc.json.methods.join(", ")}`);
const money = (minor: number | null) => (minor === null ? "no price" : `${minor} ${loc.json?.currency} (minor units)`);
const started = Date.now();
const menu = await bizplug.call("GET", "/v1/menu", { token });
const items: Item[] = menu.json?.items ?? [];
step("menu", menu, menu.status === 200 && items.length > 0, () => `${items.length} products${menu.json.truncated ? " (more on the store)" : ""} in ${Date.now() - started} ms; ${items.filter((i) => i.variants).length} with variants`);
// Things the catalog says can be bought. Only the store's cart knows: the first few are tried until one is quoted.
const candidates = items.flatMap((i) => (i.variants ? i.variants.filter((v) => v.available && v.price !== null).slice(0, 1).map((v) => ({ name: i.name, line: { item: i.id, variant: v.id, quantity: 2 } })) : i.available && i.price !== null ? [{ name: i.name, line: { item: i.id, quantity: 2 } }] : []));
const word = (candidates[0]?.name ?? "").split(/\s+/).find((w) => w.length > 3) ?? "";
const search = await bizplug.call("GET", `/v1/menu?q=${encodeURIComponent(word)}`, { token });
step("search", search, search.status === 200 && search.json.items.length > 0, () => `"${word}": ${search.json.items.length} found by the store's own search`);
const none = await bizplug.call("POST", "/v1/quote", { token, body: { fulfilment: { type: "pickup", when: "asap" }, items: [{ item: "1", quantity: 1 }] } });
step("quote for something the store does not sell", none, none.json?.problems?.[0]?.reason === "unknown_item", () => "unavailable: unknown_item");
if (cart) {
  const fulfilment = { type: "pickup", when: "asap" };
  let basket = { items: candidates.slice(0, 2).map((x) => x.line), fulfilment };
  let q = await bizplug.call("POST", "/v1/quote", { token, body: basket });
  const refused: string[] = [];
  for (let tried = 0; q.json?.state === "unavailable" && tried < 8; tried++) {
    // The store's cart refused a line the catalog called available: say so, and go on without it.
    const lines: number[] = q.json.problems.map((x: { line: number }) => x.line);
    for (const n of lines) refused.push(candidates.find((x) => x.line.item === basket.items[n].item)?.name ?? basket.items[n].item);
    const left = candidates.filter((x) => !refused.includes(x.name));
    if (!left.length) break;
    basket = { items: left.slice(0, 2).map((x) => x.line), fulfilment };
    q = await bizplug.call("POST", "/v1/quote", { token, body: basket });
  }
  if (refused.length) console.log(`  --    the store's cart would not sell: ${[...new Set(refused)].join(", ")} (said per line, as "sold_out")`);
  const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
  step("quote", q, q.json?.state === "quoteable" && Boolean(signed), () => `${q.json.offer.offer.lines.map((l: { quantity: number; name: string }) => `${l.quantity} x ${l.name}`).join(", ")}: ${money(q.json.offer.offer.price.total)}, priced by the store's cart, signed`);
  const order = { method: "partner_link", offer: q.json?.offer?.signature?.jws, ...basket };
  const placed = await bizplug.call("POST", "/v1/order", { token, body: order });
  step("order partner_link", placed, placed.json?.state === "redirect", () => `a cart on the store, and a link on this adapter: ${String(placed.json.url).slice(0, 60)}...`);
  const again = await bizplug.call("POST", "/v1/order", { token, body: order });
  step("the same quote ordered again", again, placed.json?.url !== undefined && again.json?.url === placed.json.url, () => "the same link: one quote, one cart");
  const go = placed.json?.url ? await fetch(placed.json.url, { redirect: "manual" }) : null;
  const where = go?.headers.get("location") ?? "";
  if (!(go?.status === 302 && where.startsWith("https://"))) failed++;
  console.log(`  ${go?.status === 302 ? "ok  " : "FAIL"}  the link: ${go?.status === 302 ? `forwards to the store's checkout on ${new URL(where).hostname}` : `answered ${go?.status}`}`);
} else console.log("  --    quote and order: skipped, so nothing is written on the store (add --cart: a quote makes a cart there)");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
