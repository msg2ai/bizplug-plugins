// The whole adapter on your machine in one command, with the tests' stand-in for Luma: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it over
// HTTP, every request signed with the development key: connect, the calendar, its events, a lookup (and a wrong
// email), a seat request, the same request again, its state, and withdrawing it (refused). Nothing leaves this machine.
//   npm run demo                plays and exits (0 when everything answered as track/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, NOT_FOUND, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { FIELDS, fakeLuma, request } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.LUMA_API_BASE;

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
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeLuma().fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const b = createCaller({ baseUrl: root, listing: "luma", key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Luma adapter (track/1 DRAFT) on ${root}, with a stand-in for Luma.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}

const c = await b.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the API key travels sealed in the token`);
const token = c.json?.connection_token as string;
const s = await b.call("GET", "/v1/status", { token });
step("status", s, s.json?.ok === true, "ok");
const o = await b.call("GET", "/v1/organization", { token });
step("organization", o, o.status === 200 && o.json?.events === true, `${o.json?.name}; asks: ${o.json?.request_kinds?.map((k: { id: string }) => k.id).join(", ")}`);
const ev = await b.call("GET", "/v1/events", { token });
step("events", ev, ev.status === 200 && ev.json?.events?.length > 0 && !ev.text.includes("Investor dinner"), `${ev.json?.events?.map((e: { name: string }) => e.name).join(", ")}; public and upcoming only`);
const l = await b.call("POST", "/v1/lookup", { token, body: { reference: "evt-pitch", verifier: { email: "ada@startup.example" } } });
step("lookup Pitch night with a guest's email", l, l.json?.found === true, `${l.json?.state}, on ${l.json?.due}`);
const wrong = await b.call("POST", "/v1/lookup", { token, body: { reference: "evt-pitch", verifier: { email: "guess@else.example" } } });
step("lookup with an email that is not a guest", wrong, wrong.text === JSON.stringify(NOT_FOUND), "the same not-found as an unknown event");
const r = await b.call("POST", "/v1/request", { token, body: request() });
step("ask for a seat", r, r.json?.state === "received", "received; added in Luma as pending approval for the host");
const again = await b.call("POST", "/v1/request", { token, body: request() });
step("the same request id again", again, again.status === 200 && again.json?.id === r.json?.id, "the same id: one request id, one guest");
const st = await b.call("GET", `/v1/request/${r.json?.id}`, { token });
step("request state", st, st.json?.state === "received", st.json?.state);
const w = await b.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.status === 409, "409: Luma's API cannot take a guest off; the person writes to the host");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
