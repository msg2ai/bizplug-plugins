// The whole adapter on your machine in one command, with the tests' stand-in for Clover: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it
// over HTTP, every request signed with the development key: connect, the merchant, the menu, a signed quote (checked
// against Clover's own checkout), an order, the same order again, its state and cancelling it. Nothing leaves this machine.
//   npm run demo                plays and exits (0 when everything BizPlug needs answered)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { CUSTOMER, FIELDS, fakeClover } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
for (const name of Object.keys(process.env)) if (name.startsWith("CLOVER_")) delete process.env[name];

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
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeClover().fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`${adapter.id} on ${root} (order/1, DRAFT), with a stand-in for Clover. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: () => string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say() : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const usd = (minor: number) => `${(minor / 100).toFixed(2)} USD`;

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, () => "refused (401)");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, () => `"${c.json.label}"; the token is the connection itself, sealed`);
const token = c.json?.connection_token as string;
const status = await bizplug.call("GET", "/v1/status", { token });
step("status", status, status.json?.ok === true, () => "the token still works");
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200 && Boolean(loc.json.timezone), () => `${loc.json.name}, ${loc.json.address?.city} (${loc.json.timezone}); ${loc.json.methods.join(", ")}`);
const menu = await bizplug.call("GET", "/v1/menu", { token });
const bagel = menu.json?.items?.find((i: { id: string }) => i.id === "ITBAGEL000001");
step("menu", menu, menu.status === 200 && Boolean(bagel), () => `${menu.json.items.length} items in ${menu.json.categories.length} categories; ${bagel.name} ${usd(bagel.price)}, ${bagel.option_groups[0].name}: ${bagel.option_groups[0].options.map((o: { name: string }) => o.name).join(", ")}`);
const basket = { items: [{ item: "ITBAGEL000001", options: ["MODBACON00001"], quantity: 2 }, { item: "ITCOFFEE00002", options: ["MODLARGE00005"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await bizplug.call("POST", "/v1/quote", { token, body: basket });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "quoteable" && Boolean(signed), () => `2 bagels with bacon and a large coffee: ${usd(q.json.offer.offer.price.subtotal)} + tax ${usd(q.json.offer.offer.price.taxes[0].amount)} = ${usd(q.json.offer.offer.price.total)}, as Clover's checkout computes it, signed`);
const order = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await bizplug.call("POST", "/v1/order", { token, body: order });
step("order host_confirms", placed, placed.json?.state === "requested", () => `requested: an open take-out order on the Clover devices, id ${String(placed.json.id).slice(0, 16)}...`);
const again = await bizplug.call("POST", "/v1/order", { token, body: order });
step("the same quote ordered again", again, placed.json?.id !== undefined && again.json?.id === placed.json.id, () => "the same order: one quote, one order");
const st = await bizplug.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st, st.json?.state === "requested", () => st.json.state);
const del = await bizplug.call("DELETE", `/v1/order/${placed.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", () => "the unpaid order is deleted in Clover");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it. A connection token for your own calls (development keys only):\n${token}`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
