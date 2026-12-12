// The whole adapter on your machine in one command, with the tests' stand-in for Freshdesk's MCP server: no Freshdesk
// account, no key, nothing to set. It runs the adapter in development mode on 127.0.0.1 and plays BizPlug against it
// over HTTP, every request signed with the development key: connect, the status, the organization, a request, the
// same request again, its state, a look-up with the right email, with a wrong one and of a ticket that is not there,
// and what all of it cost in Freshdesk's actions. Nothing leaves this machine.
//   npm run demo                plays and exits (0 when everything answered as track/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
// There is no switch for a real Freshdesk account here on purpose: this adapter never ran against one, a request
// would open a real ticket in it, and every call would spend the account's yearly actions.
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, NOT_FOUND, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { FIELDS, fakeDesk, request } from "../test/helpers.ts";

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
const desk = fakeDesk();
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: desk.fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const b = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });
console.log(`${adapter.id} on ${root} (track/1, DRAFT), with a stand-in for Freshdesk's MCP server. Nothing here calls Freshdesk.\n`);

let failed = 0;
let spent = 0;
function step(name: string, r: Answer, ok: boolean, say: string) {
  if (!ok) failed++;
  const cost = desk.actions() - spent;
  spent = desk.actions();
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${String(cost).padStart(2)} action${cost === 1 ? " " : "s"}  ${name}: ${ok ? say : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const lookup = (reference: string, email: string) => ({ body: { reference, verifier: { email } } });
const miss = JSON.stringify(NOT_FOUND);

const unsigned = await b.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, "refused (401)");
const c = await b.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the API key travels sealed in the token`);
const token = c.json?.connection_token as string;
const s = await b.call("GET", "/v1/status", { token });
step("status", s, s.json?.ok === true, "the server lists the tools this adapter calls");
const o = await b.call("GET", "/v1/organization", { token });
step("organization", o, o.status === 200 && o.json?.directory === false, `${o.json?.name}; asks: ${o.json?.request_kinds?.map((k: { label: string }) => k.label).join(", ")}; look-up by ${o.json?.lookup?.reference_label} and ${o.json?.lookup?.verifiers?.join(", ")}`);
const r = await b.call("POST", "/v1/request", { token, body: request() });
const made = [...desk.tickets.values()].at(-1)!;
step("request", r, r.json?.state === "received", `received; ticket ${made.id} in the desk, "${made.subject}"`);
const again = await b.call("POST", "/v1/request", { token, body: request() });
step("the same request id again", again, again.status === 200 && again.json?.id === r.json?.id && desk.tickets.size === 5, "the same answer: one request id, one ticket");
const st = await b.call("GET", `/v1/request/${r.json?.id}`, { token });
step("request's state", st, st.json?.state === "received", st.json?.state);
const found = await b.call("POST", "/v1/lookup", { token, ...lookup(String(made.id), request().customer.email) });
step(`look-up of ticket ${made.id} with its requester's email`, found, found.json?.found === true, `${found.json?.state}; the status and nothing else: ${JSON.stringify(found.json)}`);
const wrong = await b.call("POST", "/v1/lookup", { token, ...lookup(String(made.id), "guess@else.example") });
step("look-up with another email", wrong, wrong.text === miss, "not found");
const unknown = await b.call("POST", "/v1/lookup", { token, ...lookup("999999", request().customer.email) });
step("look-up of a ticket that is not there", unknown, unknown.text === miss && unknown.text === wrong.text, "the same not-found, byte for byte");
const w = await b.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.status === 409, "409 unavailable: closing a ticket is the desk's decision");

console.log(`\n${desk.actions()} of Freshdesk's actions in all, as the stand-in counts them (each successful tool call).`);
console.log(failed ? `${failed} step(s) failed.` : "Everything BizPlug needs answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
