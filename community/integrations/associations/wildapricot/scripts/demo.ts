// The Wild Apricot adapter on your machine in one command, with the tests' stand-in for Wild Apricot: no Wild Apricot
// account, no BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and
// plays BizPlug against it over HTTP, every request signed with the development key: connect, the organization, the
// directory (public fields only), a membership lookup (and a wrong verifier), an application, its status, withdrawing it.
//   npm run demo                plays and exits (0 when every step answered as the DRAFT contract says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, NOT_FOUND, run, type Answer } from "../../../kit/src/index.ts";
import { wildapricot } from "../src/app.ts";
import { fakeWildApricot, FIELDS, request } from "../test/helpers.ts";

// The stand-in answers at Wild Apricot's own address: what this shell sets for the real one is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("WILDAPRICOT_")) delete process.env[name];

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
const running = await run([wildapricot], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeWildApricot().fetch as never, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const key = loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY);
const b = createCaller({ baseUrl: root, listing: "wildapricot", key, kid: "bizplug-dev" });
console.log(`Wild Apricot adapter (track/1 DRAFT) on ${root}, with a stand-in for Wild Apricot. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}

const unsigned = await b.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await b.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the API key travels sealed in the ${c.json?.connection_token?.length}-character token`);
const token = c.json?.connection_token as string;
const o = await b.call("GET", "/v1/organization", { token });
const lvl = o.json?.levels?.[1];
step("organization", o, o.status === 200, `${o.json?.name}; ${o.json?.levels?.length} levels, e.g. ${lvl?.name} ${lvl ? (lvl.dues.amount / 100).toFixed(2) : "?"} ${lvl?.dues?.currency} (published dues, never paid here); asks: ${o.json?.request_kinds?.map((k: { id: string }) => k.id).join(", ")}`);
const d = await b.call("GET", "/v1/directory?q=logistics", { token });
step("directory search \"logistics\"", d, d.status === 200 && !d.text.includes("@acme"), `${d.json?.listings?.map((l: { name: string; category?: string }) => `${l.name} (${l.category})`).join(", ")}; Public fields only (no member's email, revenue or notes)`);
const ev = await b.call("GET", "/v1/events", { token });
step("events", ev, ev.status === 200, `${ev.json?.events?.length} public upcoming event(s): ${ev.json?.events?.map((e: { name: string }) => e.name).join(", ")}`);
const l = await b.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "ops@acme.example" } } });
step("lookup member 1001 with its email", l, l.json?.found === true, `${l.json?.state}, ${l.json?.level}, renewal due ${l.json?.renewal_due}`);
const wrong = await b.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "guess@else.example" } } });
step("lookup with a wrong email", wrong, JSON.stringify(wrong.json) === JSON.stringify(NOT_FOUND), "the same not-found as an unknown reference");
const r = await b.call("POST", "/v1/request", { token, body: request() });
step("membership application", r, r.json?.state === "received", "a pending application in Wild Apricot; the chamber approves it there");
const again = await b.call("POST", "/v1/request", { token, body: request() });
step("the same request id again", again, again.json?.id === r.json?.id, "the same request: one id, one application");
const s = await b.call("GET", `/v1/request/${r.json?.id}`, { token });
step("request status", s, s.json?.state === "under_review", s.json?.state);
const w = await b.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.json?.state === "withdrawn", "withdrawn");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEvery step answered as the DRAFT contract says.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
