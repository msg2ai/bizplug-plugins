// The whole adapter on your machine in one command. It runs the adapter in development mode on 127.0.0.1 and plays
// BizPlug against it over HTTP, every request signed with the development key: connect, the Test button, a lead for
// a new person, the same lead again, a second lead for the same person typed with capitals, and what is refused.
//   npm run demo               with the tests' stand-in for a Twenty workspace: nothing leaves this machine
//   npm run demo -- --keep     then keeps serving on 127.0.0.1 for your own calls
// There is no switch for a real workspace: this adapter was never run against one (README: Verified, and not).
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, run, type AdapterModule, type Answer } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";
import { FIELDS, PUBLIC_ADDRESS, fakeTwenty } from "../test/helpers.ts";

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
const twenty = fakeTwenty();
// The stand-in's host name is nobody's: it is given an address by hand, and `fetch` never leaves this process.
const adapter: AdapterModule = { id: "twenty", create: (env, deps) => createAdapter(env, { ...deps, lookup: async () => [PUBLIC_ADDRESS] }) };
const running = await run([adapter], { argv: ["--dev"], port: Number(process.env.PORT) || (await freePort()), fetch: twenty.fetch, quiet: true });
const root = `http://127.0.0.1:${running.port}`;
const bizplug = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev", contract: "lead/1" });
console.log(`${adapter.id} on ${root} (lead/1, DRAFT: BizPlug does not call it yet), with a stand-in for a Twenty workspace. Nothing here calls a real one.\n`);

let failed = 0;
function step(name: string, r: Answer, ok: boolean, say: () => string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say() : `${r.status} ${r.text.slice(0, 300)}`}`);
}
const lead = {
  lead_id: "bplead_demo0001",
  customer: { name: "Sara Khan", email: "sara.khan@newco.example.org", phone: "+974 3300 4400" },
  company: "NewCo",
  source: "Harbour Dental plug-in in ChatGPT: asked for a call back",
  message: "I would like a quote for two implants.\nMornings are best.",
  consent: { statement: "Send my name, email, phone and message to Harbour Dental so they can contact me.", confirmed_at: new Date(Date.now() - 30_000).toISOString() },
};

const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS }, signature: false });
step("connect without BizPlug's signature", unsigned, unsigned.status === 401, () => "refused (401)");
const wrong = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, api_key: "not-this-workspace-key-0123456789" } } });
step("connect with a key the workspace does not know", wrong, wrong.status === 400, () => `refused: "${wrong.json.error.message}"`);
const inside = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, workspace: "https://10.0.0.8" } } });
step("connect to an address inside a network", inside, inside.status === 400, () => "refused, and never called");
const c = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
step("connect", c, c.status === 200, () => `"${c.json.label}"; the token is the connection itself, the key sealed inside`);
const token = c.json?.connection_token as string;
const status = await bizplug.call("GET", "/v1/status", { token });
step("status", status, status.json?.ok === true, () => "the workspace still takes the key");
const first = await bizplug.call("POST", "/v1/lead", { token, body: lead });
step("a lead for a new person", first, first.json?.record === "created", () => `person ${first.json.reference} made, with the lead as a note`);
const again = await bizplug.call("POST", "/v1/lead", { token, body: lead });
step("the same lead again", again, first.json?.reference !== undefined && again.json?.reference === first.json.reference && twenty.notes.length === 1, () => "the same answer: one lead id, one lead");
const second = await bizplug.call("POST", "/v1/lead", { token, body: { ...lead, lead_id: "bplead_demo0002", customer: { name: "S. Khan", email: "Sara.Khan@NewCo.example.org" }, message: "One more question: do you open on Saturdays?" } });
step("a second lead, the email typed with capitals", second, second.json?.record === "matched" && second.json.reference === first.json?.reference, () => "matched: the note is added, the person is left as they were");
const extra = await bizplug.call("POST", "/v1/lead", { token, body: { ...lead, lead_id: "bplead_demo0003", stage: "won" } });
step("a lead with a field the contract does not name", extra, extra.status === 400, () => "refused before the workspace is asked");
const read = await bizplug.call("GET", `/v1/lead/${first.json?.reference}`, { token });
step("asking for a lead back", read, read.status === 404, () => "there is no such call: nothing of the workspace can be read");
const tools = [...new Set(twenty.calls.map((x) => x.tool))].sort();
if (tools.join() !== "create_records,find_records" || twenty.people.length !== 1 || twenty.notes.length !== 2) failed++;
console.log(`  ${tools.join() === "create_records,find_records" ? "ok  " : "FAIL"}  the stand-in workspace now holds ${twenty.people.length} person and ${twenty.notes.length} notes; the tools called were ${tools.join(" and ")}`);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything lead/1 asks for answered.");
if (keep && !failed) {
  console.log(`Still serving on ${root}. Ctrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
