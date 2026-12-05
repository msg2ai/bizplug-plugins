// The Bókun adapter on your machine in one command, with the tests' stand-in for Bókun's OCTO API: no Bókun account,
// no BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, products, a few days' start
// times, a signed quote, a booking (made once, however often it is sent), its state and cancelling.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { bokun } from "../src/app.ts";
import { CUSTOMER, fakeOcto, FIELDS } from "../test/helpers.ts";

// The stand-in answers at Bókun's own address: what this shell sets for the real Bókun is left out of this run.
for (const name of ["BOKUN_OCTO_API", "OCTO_ENV"]) delete process.env[name];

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
const running = await run([bokun], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeOcto({ now: Date.now }).fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const base = running.apps[0].cfg.baseUrl.toString().replace(/\/$/, "");
const b = createCaller({ baseUrl: base, listing: "bokun", key, kid: "bizplug-dev" });
console.log(`Bókun adapter (activity/1, DRAFT) on ${base}, with a stand-in for Bókun's OCTO API. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const euro = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;

const unsigned = await b.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await b.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token is ${c.json?.connection_token?.length} characters, the connection itself, sealed`);
const token = c.json?.connection_token as string;
const loc = await b.call("GET", "/v1/location", { token });
step("location", loc, loc.status === 200, `${loc.json?.name}, ${loc.json?.timezone}, ${loc.json?.currency}, books by ${loc.json?.methods?.join(", ")}`);
const products = await b.call("GET", "/v1/products", { token });
const capri = products.json?.products?.[0];
step("products", products, products.status === 200, `${products.json?.products?.length} products; ${capri?.title}: ${capri?.ticket_categories?.map((t: { name: string; price: number }) => `${t.name} ${euro(t.price)}`).join(", ")}, ${capri?.duration_minutes} minutes from ${capri?.meeting_point?.name}`);
const from = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
const av = await b.call("GET", `/v1/availability?product=${capri?.id}&from=${from}&to=${to}`, { token });
const open = (av.json?.slots ?? []).find((s: { available: boolean }) => s.available);
step("availability", av, Boolean(open), `${from} to ${to}: ${(av.json?.slots ?? []).filter((s: { available: boolean }) => s.available).length} open start times; first ${open?.date} ${open?.local_time} ${av.json?.timezone} (${open?.start}), ${open?.remaining} places left`);
const ask = { product: capri?.id, date: open?.date, start: open?.start, tickets: [{ category: "adult", quantity: 2 }, { category: "child", quantity: 1 }] };
const q = await b.call("POST", "/v1/quote", { token, body: ask });
const signedOk = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q, q.json?.state === "quoteable" && signedOk, `2 adults and a child: ${euro(q.json?.offer?.offer?.price?.total)}, signed, valid until ${q.json?.offer?.offer?.valid_until}`);
const body = { method: "instant", offer: q.json?.offer?.signature?.jws, ...ask, customer: CUSTOMER };
const booked = await b.call("POST", "/v1/book", { token, body });
step("book instant", booked, booked.json?.state === "confirmed", `confirmed in Bókun, reference ${booked.json?.reference}`);
const again = await b.call("POST", "/v1/book", { token, body });
step("the same quote booked again", again, again.json?.id === booked.json?.id, "the same booking: one quote, one booking");
const st = await b.call("GET", `/v1/book/${booked.json?.id}`, { token });
step("booking state", st, st.json?.state === "confirmed", `${st.json?.state}, ${st.json?.tickets} tickets on ${st.json?.date}`);
const del = await b.call("DELETE", `/v1/book/${booked.json?.id}`, { token });
step("cancel", del, del.json?.state === "cancelled", `cancelled, Bókun refunds ${del.json?.refund ? euro(del.json.refund.amount) : "nothing"}`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT activity/1 contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
