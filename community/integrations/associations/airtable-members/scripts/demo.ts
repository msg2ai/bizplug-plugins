// The Airtable adapter on your machine in one command, with the tests' stand-in for Airtable's Web API: no Airtable
// account, no BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and
// plays BizPlug against it over HTTP, every request signed with the development key: connect, the organization, the
// directory, a lookup (and a wrong email), a request, the same request again, its state, withdrawing it.
//   npm run demo                plays and exits (0 when everything answered as track/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, type Answer } from "../../../kit/src/index.ts";
import { devKeys } from "../../../kit/src/index.ts";
import { loadPrivateKey } from "../../../kit/src/index.ts";
import { run } from "../../../kit/src/index.ts";
import { NOT_FOUND } from "../../../kit/src/index.ts";
import { airtable } from "../src/app.ts";
import { FIELDS, fakeAirtable, request } from "../test/helpers.ts";

// The stand-in answers at Airtable's own address: what this shell sets for the real one is left out of this run.
delete process.env.AIRTABLE_API_BASE;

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
const running = await run([airtable], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeAirtable().fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const base = running.apps[0].cfg.baseUrl.toString().replace(/\/$/, "");
const b = createCaller({ baseUrl: base, listing: "airtable-members", key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Airtable adapter (track/1, DRAFT) on ${base}, with a stand-in for Airtable's Web API. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}

const unsigned = await b.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await b.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the token and the mapping travel sealed in the connection token`);
const token = c.json?.connection_token as string;
const s = await b.call("GET", "/v1/status", { token });
step("status", s, s.json?.ok === true, "ok");
const o = await b.call("GET", "/v1/organization", { token });
step("organization", o, o.status === 200 && Array.isArray(o.json?.levels), `${o.json?.name}; ${o.json?.levels?.length} levels from the Levels table`);
const d = await b.call("GET", "/v1/directory?q=logistics", { token });
step("directory \"logistics\"", d, d.status === 200 && d.json?.listings?.length === 1, `${d.json?.listings?.map((l: { name: string }) => l.name).join(", ")}; opted-in active members, directory fields only`);
const l = await b.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "ops@acme.example" } } });
step("lookup 1001 with its email", l, l.json?.found === true, `${l.json?.state}, ${l.json?.level}, renewal due ${l.json?.renewal_due}`);
const wrong = await b.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "guess@else.example" } } });
step("lookup with a wrong email", wrong, wrong.text === JSON.stringify(NOT_FOUND), "the same not-found as an unknown number");
const r = await b.call("POST", "/v1/request", { token, body: request() });
step("membership application", r, r.json?.state === "received", "received: a new row in Requests for the organization to review");
const again = await b.call("POST", "/v1/request", { token, body: request() });
step("the same request id again", again, again.status === 200 && again.json?.id === r.json?.id, "the same id: one request id, one row");
const st = await b.call("GET", `/v1/request/${r.json?.id}`, { token });
step("request state", st, st.json?.state === "received", st.json?.state);
const w = await b.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.json?.state === "withdrawn", "withdrawn: its Status set to Withdrawn");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Connection token for your own calls:\n${token}\nCtrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
