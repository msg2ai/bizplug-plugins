// Both Tilby adapters on your machine in one command, with the tests' stand-in for Tilby: no Tilby account, no
// BizPlug account, no database, no keys to make. It runs them in development mode on 127.0.0.1 (order/1 under /tilby,
// table/1 under /tilby-tables) and plays BizPlug against them over HTTP, every request signed with the development key:
// connect, menu, a signed quote, an order, its state and cancelling; then a table's open times, a signed slot and a
// reservation request.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contracts say)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { tilby } from "../src/orders.ts";
import { tilbyTables } from "../src/tables.ts";
import { CUSTOMER, fakeTilby, FIELDS } from "../test/helpers.ts";

// The stand-in answers at Tilby's own address: what this shell sets for the real Tilby is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("TILBY_")) delete process.env[name];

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
const running = await run([tilby, tilbyTables], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeTilby({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const caller = (id: string) => createCaller({ baseUrl: `${root}/${id}`, listing: id, key, kid: "bizplug-dev" });
console.log(`Tilby adapters on ${root}/tilby (order/1) and ${root}/tilby-tables (table/1), with a stand-in for Tilby. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const euro = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;

// ---------- order/1 ----------
const o = caller("tilby");
const unsigned = await o.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await o.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, pickup_hours: "mon-sun 00:00-24:00" } } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the connection itself, sealed`);
const token = c.json?.connection_token as string;
const menu = await o.call("GET", "/v1/menu", { token });
step("menu", menu, menu.status === 200, `${menu.json?.items?.length} items in ${menu.json?.categories?.length} categories; ${menu.json?.items?.[0]?.name} ${euro(menu.json?.items?.[0]?.price)}, allergens ${menu.json?.items?.[0]?.allergens?.join(", ")}`);
const basket = { items: [{ item: "101", options: ["60.601"], quantity: 2 }, { item: "201", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await o.call("POST", "/v1/quote", { token, body: basket });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "quoteable" && signedOk, `2 Margherita with bufala and a water: ${euro(q.json?.offer?.offer?.price?.total)}, VAT included (${q.json?.offer?.offer?.price?.taxes?.map((t: { label: string; amount: number }) => `${t.label} ${euro(t.amount)}`).join(", ")}), signed`);
const order = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await o.call("POST", "/v1/order", { token, body: order });
step("order host_confirms", placed, placed.json?.state === "requested", `requested: an open take-away sale in Tilby, id ${String(placed.json?.id).slice(0, 16)}...`);
const again = await o.call("POST", "/v1/order", { token, body: order });
step("the same quote ordered again", again, placed.json?.state === "requested" && again.json?.id === placed.json?.id, "the same order: one quote, one sale");
const st = await o.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st, st.json?.state === "requested", st.json?.state);
const del = await o.call("DELETE", `/v1/order/${placed.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", "the open sale is withdrawn from Tilby");

// ---------- table/1 ----------
const t = caller("tilby-tables");
const tc = await t.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect (tables)", tc, tc.status === 200, `"${tc.json?.label}"`);
const ttoken = tc.json?.connection_token as string;
const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const av = await t.call("GET", `/v1/availability?date=${day}&party=4`, { token: ttoken });
const open = (av.json?.slots ?? []).find((s: { available: boolean }) => s.available);
step("availability", av, Boolean(open), `${day}, 4 people: ${(av.json?.slots ?? []).filter((s: { available: boolean }) => s.available).length} open times, first ${open?.local_time} (${av.json?.timezone})`);
const tq = await t.call("POST", "/v1/quote", { token: ttoken, body: { slot: open?.slot, party: 4 } });
step("slot offer", tq, tq.json?.state === "available", `signed for ${tq.json?.offer?.offer?.reservation?.local_time}, ${tq.json?.offer?.offer?.reservation?.duration_minutes} minutes`);
const res = await t.call("POST", "/v1/reservation", { token: ttoken, body: { method: "host_confirms", offer: tq.json?.offer?.signature?.jws, slot: open?.slot, party: 4, customer: CUSTOMER } });
step("reservation host_confirms", res, res.json?.state === "requested", "a provisional booking in Tilby; the restaurant confirms it there");
const tcancel = await t.call("DELETE", `/v1/reservation/${res.json?.id}`, { token: ttoken });
step("cancel reservation", tcancel, tcancel.json?.state === "cancelled", "cancelled");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contracts say.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
