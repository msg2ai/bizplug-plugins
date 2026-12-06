// The whole adapter on your machine in one command, with the tests' stand-in for Glue Up: no account anywhere,
// no database, no keys to make. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it over
// HTTP, every request signed with the development key: connect, the organization, the directory, a lookup (and a
// wrong email), a request, the same request again, its state, withdrawing it. Nothing leaves this machine.
//   npm run demo                plays and exits (0 when everything answered as track/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, NOT_FOUND, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { FIELDS, fakeGlueUp, request } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.GLUEUP_API_BASE;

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
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: fakeGlueUp().fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const b = createCaller({ baseUrl: root, listing: "glueup", key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`Glue Up adapter (track/1 DRAFT) on ${root}, with a stand-in for Glue Up.\n`);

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
step("organization", o, o.status === 200, `${o.json?.name}; asks: ${o.json?.request_kinds?.map((k: { id: string }) => k.id).join(", ")}`);
const d = await b.call("GET", "/v1/directory?q=gulf", { token });
step("directory \"gulf\"", d, d.status === 200 && d.json?.listings?.length === 1, `${d.json?.listings?.map((l: { name: string }) => l.name).join(", ")}; active companies, names only`);
const ev = await b.call("GET", "/v1/events", { token });
step("events", ev, ev.status === 200 && Array.isArray(ev.json?.events), `${ev.json?.events?.map((e: { name: string }) => e.name).join(", ") || "none upcoming"}`);
const l = await b.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "ops@acme.example" } } });
step("lookup member 1001 with its email", l, l.json?.found === true, `${l.json?.state}, ${l.json?.level}`);
const wrong = await b.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email: "guess@else.example" } } });
step("lookup with a wrong email", wrong, wrong.text === JSON.stringify(NOT_FOUND), "the same not-found as an unknown ID");
const r = await b.call("POST", "/v1/request", { token, body: request() });
step("enquiry", r, r.json?.state === "received", "received; added to the enquiry list with the message as a note");
const again = await b.call("POST", "/v1/request", { token, body: request() });
step("the same request id again", again, again.status === 200 && again.json?.id === r.json?.id, "the same id: one request id, one enquiry");
const st = await b.call("GET", `/v1/request/${r.json?.id}`, { token });
step("request state", st, st.json?.state === "received", st.json?.state);
const w = await b.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.status === 409, "409: Glue Up's API cannot take an enquiry back");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
