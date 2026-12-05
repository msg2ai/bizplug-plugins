// The whole adapter on your machine in one command, with the tests' stand-in for Loyverse: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it
// over HTTP, every request signed with the development key: connect, the store, the menu, a signed quote, an order held
// for BizPlug's checkout, the same order again, its payment recorded as a receipt, its state, and a hold released.
// Nothing leaves this machine.
//   npm run demo                plays and exits (0 when everything BizPlug needs answered)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { CUSTOMER, FIELDS, fakeLoyverse } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
for (const name of Object.keys(process.env)) if (name.startsWith("LOYVERSE_")) delete process.env[name];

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
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeLoyverse().fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`${adapter.id} on ${root} (order/1, DRAFT), with a stand-in for Loyverse. Nothing here calls the real one.\n`);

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
step("status", status, status.json?.ok === true, () => "the access token still works");
const loc = await bizplug.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200 && Boolean(loc.json.timezone), () => `${loc.json.name}, ${loc.json.address?.city} (${loc.json.timezone}); ${loc.json.methods.join(", ")}`);
const menu = await bizplug.call("GET", "/v1/menu", { token });
const flat = menu.json?.items?.find((i: { id: string }) => i.id === "item-flat");
step("menu", menu, menu.status === 200 && Boolean(flat), () => `${menu.json.items.length} items; ${flat.name} ${eur(flat.price)} (IVA ${flat.tax_rate}% included), options ${flat.option_groups[0].options.map((o: { name: string }) => o.name).join(", ")}`);
const basket = { items: [{ item: "item-flat", options: ["opt-oat"], quantity: 2 }, { item: "item-bolo", variant: "var-bolo-slice", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await bizplug.call("POST", "/v1/quote", { token, body: basket });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "quoteable" && Boolean(signed), () => `2 flat whites with oat milk and a slice of bolo: ${eur(q.json.offer.offer.price.total)}, VAT included, signed`);
const order = { method: "bizplug_checkout", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await bizplug.call("POST", "/v1/order", { token, body: order });
step("order bizplug_checkout", placed, placed.json?.state === "held", () => `held until ${placed.json.hold_until}; nothing is in Loyverse yet`);
const again = await bizplug.call("POST", "/v1/order", { token, body: order });
step("the same quote ordered again", again, placed.json?.id !== undefined && again.json?.id === placed.json.id, () => "the same hold: one quote, one order");
const paid = await bizplug.call("POST", `/v1/order/${placed.json?.id}/confirm`, { token, body: { payment: { provider: "demo", reference: "demo-1", amount: q.json?.offer?.offer?.price?.total, currency: "EUR" } } });
step("confirm (BizPlug charged the total)", paid, paid.json?.state === "confirmed", () => `a paid sales receipt in Loyverse, number ${paid.json.order_reference}`);
const st = await bizplug.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st, st.json?.state === "confirmed", () => st.json.state);
const q2 = await bizplug.call("POST", "/v1/quote", { token, body: basket });
const held = await bizplug.call("POST", "/v1/order", { token, body: { ...order, offer: q2.json?.offer?.signature?.jws } });
const del = await bizplug.call("DELETE", `/v1/order/${held.json?.id}`, { token });
step("release a hold", del, del.json?.state === "released", () => "released; nothing was written to Loyverse");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
