// The Foodics adapter on your machine in one command, with the tests' stand-in for Foodics: no Foodics account, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, the branch, the menu, a
// signed quote priced by Foodics' calculator, an order (a pending pick-up order in the branch), its state and cancelling.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { foodics } from "../src/orders.ts";
import { CUSTOMER, fakeFoodics, FIELDS } from "../test/helpers.ts";

// The stand-in answers at Foodics' production address, whatever this shell has set.
for (const name of Object.keys(process.env)) if (name.startsWith("FOODICS_")) delete process.env[name];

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
const running = await run([foodics], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeFoodics({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const o = createCaller({ baseUrl: root, listing: "foodics", key, kid: "bizplug-dev" });
console.log(`Foodics adapter on ${root} (order/1, DRAFT), with a stand-in for Foodics. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: () => string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say() : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const sar = (minor: number) => `${(minor / 100).toFixed(2)} SAR`;
const fields = { ...FIELDS, pickup_hours: "mon-sun 00:00-24:00" };

const unsigned = await o.call("POST", "/v1/connect", { body: { fields }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, () => "refused (401)");
const c = await o.call("POST", "/v1/connect", { body: { fields } });
step("connect", c, c.status === 200, () => `"${c.json.label}"; the token is ${c.json.connection_token.length} characters, the connection itself, sealed`);
const token = c.json?.connection_token as string;
const loc = await o.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200, () => `${loc.json.name}, ${loc.json.timezone}, ${loc.json.fulfilment.join("/")}`);
const menu = await o.call("GET", "/v1/menu", { token });
const shawarma = menu.json?.items?.find((i: { id: string }) => i.id === "p-shawarma");
step("menu", menu, menu.status === 200 && Boolean(shawarma), () => `${menu.json.items.length} items in ${menu.json.categories.length} categories; ${shawarma.name} ${sar(shawarma.price)} with ${shawarma.option_groups[0].options.map((x: { name: string }) => x.name).join(", ")}`);
const basket = { items: [{ item: "p-shawarma", options: ["o-cheese"], quantity: 2 }, { item: "p-coffee", options: ["o-large"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await o.call("POST", "/v1/quote", { token, body: basket });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
const price = q.json?.offer?.offer?.price;
step("quote", q, q.json?.state === "quoteable" && signedOk, () => `2 shawarma with cheese and a large coffee: ${sar(price.total)} (${price.taxes.map((t: { label: string; amount: number }) => `${t.label} ${sar(t.amount)} included`).join(", ")}), calculated by Foodics, signed`);
const order = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await o.call("POST", "/v1/order", { token, body: order });
step("order host_confirms", placed, placed.json?.state === "requested", () => `requested: a pending pick-up order at the branch, id ${String(placed.json.id).slice(0, 16)}...`);
const again = await o.call("POST", "/v1/order", { token, body: order });
step("the same quote ordered again", again, again.json?.id === placed.json?.id, () => "the same order: one quote, one order");
const st = await o.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st, st.json?.state === "requested", () => st.json.state);
const del = await o.call("DELETE", `/v1/order/${placed.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", () => "declined in Foodics while still pending");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
