// The Google Sheets adapter on your machine in one command, with the tests' stand-in for Google: no Google account, no
// BizPlug account, no database, no keys to make. It runs the adapter in development mode on 127.0.0.1, is the browser
// of an organization that connects its spreadsheet, and plays BizPlug against it over HTTP, every request signed.
// Then it does what people do to a spreadsheet: drags a column, sorts the rows, renames the tab, and asks again.
//   npm run demo                plays and exits (0 when everything answered as track/1 says)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1 for your own calls
// To click through it yourself, with the spreadsheet beside it: npm run try
import { createServer } from "node:net";
import { NOT_FOUND, createCaller, devKeys, loadPrivateKey, run, type Answer } from "../../../kit/src/index.ts";
import { googleSheets } from "../src/app.ts";
import { AUTHORIZE, CLIENT_ID, CLIENT_SECRET, fakeGoogle } from "../test/google.ts";
import { SHEET_ID, chamber, request, tabOf, words } from "../test/helpers.ts";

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
const google = fakeGoogle({ now: Date.now });
const sheet = google.add(chamber());
// The stand-in answers at Google's own addresses: what this shell sets for the real one is left out of this run.
const { GOOGLE_AUTHORIZE_URL: _a, GOOGLE_TOKEN_URL: _t, GOOGLE_SHEETS_API: _s, GOOGLE_DRIVE_API: _d, ...shell } = process.env;
const env = { ...shell, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET };
const running = await run([googleSheets], { argv: ["--dev"], env, port: Number(process.env.PORT) || (await freePort()), fetch: google.fetch, quiet: true });
const base = running.apps[0].cfg.baseUrl.toString().replace(/\/$/, "");
const b = createCaller({ baseUrl: base, listing: "google-sheets-members", key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev", contract: "track/1" });
console.log(`Google Sheets adapter (track/1, DRAFT) on ${base}, with a stand-in for Google. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, r: Pick<Answer, "status" | "text">, ok: boolean, say: string) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say : `${r.status} ${words(r.text).slice(0, 300)}`}`);
}

// ---------- the organization's browser ----------
let cookie = "";
async function go(address: string): Promise<Answer> {
  for (let i = 0; i < 6; i++) {
    const r = await b.browse(address.replace(base, ""), cookie ? { cookie } : {});
    cookie = r.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    const to = r.headers.get("location");
    if (r.status !== 302 || !to?.startsWith(`${base}/`)) return r;
    address = to;
  }
  throw new Error("too many redirects");
}
const back = "https://www.bizplug.ai/plugins/plugin_demo/integrations/return";
const state = b.state(back);
const page = await go(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(back)}`);
const attempt = /name="attempt" value="([^"]+)"/.exec(page.text)?.[1] ?? "";
step("the connect page", page, page.status === 200 && Boolean(attempt), "pick a spreadsheet, or have a ready-made one");
const out = (await go(`/connect/google?attempt=${attempt}&use=mine`)).headers.get("location") ?? "";
step("sign in with Google", page, out.startsWith(AUTHORIZE) && new URL(out).searchParams.get("scope") === "https://www.googleapis.com/auth/drive.file", "one permission, for the files that are picked and no others");
const check = await go(google.authorize(out, { pick: [SHEET_ID] }));
step("the check page", check, /What will work/.test(check.text), `${words(check.text).match(/\d+ members can ask/)?.[0]}, ${words(check.text).match(/\d+ members? in it/)?.[0].replace("in it", "in the directory")}; columns shown in the colour of who sees them`);
const done = (await go(`/connect/finish?attempt=${attempt}&currency=QAR`)).headers.get("location") ?? "";
const code = done ? new URL(done).searchParams.get("code") : null;

// ---------- BizPlug ----------
const c = await b.call("POST", "/v1/connect/token", { body: { code, state } });
step("connect", c, c.status === 200, `"${c.json?.label}"; the sign-in and the columns travel sealed in the connection token`);
const token = c.json?.connection_token as string;
const s = await b.call("GET", "/v1/status", { token });
step("status", s, s.json?.ok === true, "ok");
const o = await b.call("GET", "/v1/organization", { token });
step("organization", o, o.status === 200 && Array.isArray(o.json?.levels), `${o.json?.name}, ${o.json?.timezone}; ${o.json?.levels?.length} levels from the Levels tab`);
const d = await b.call("GET", "/v1/directory", { token });
step("directory", d, d.status === 200 && d.json?.total === 2, `${d.json?.listings?.map((l: { name: string }) => l.name).join(", ")}; ticked and running members, published columns only`);
const e = await b.call("GET", "/v1/events", { token });
step("events", e, e.status === 200 && Array.isArray(e.json?.events), `${e.json?.events?.length} public ones`);
const ask = (email: string) => b.call("POST", "/v1/lookup", { token, body: { reference: "1001", verifier: { email } } });
const l = await ask("ops@acme.example");
step("look up 1001 with its email", l, l.json?.found === true, `${l.json?.state}, ${l.json?.level}, renewal due ${l.json?.renewal_due}`);
const wrong = await ask("guess@else.example");
step("look up with a wrong email", wrong, wrong.text === JSON.stringify(NOT_FOUND), "the same not-found as an unknown number");

const members = tabOf(sheet, "Members");
for (const row of members.rows) row.unshift(...row.splice(3, 1));
members.rows.splice(1, members.rows.length, ...members.rows.slice(1).reverse());
const moved = await ask("ops@acme.example");
step("a column dragged, the rows sorted", moved, moved.text === l.text, "the same answer: columns are found by their heading, at every reading");
members.title = "Members 2027";
const renamed = await b.call("GET", "/v1/status", { token });
step("the tab renamed", renamed, renamed.json?.ok === true, "still connected: a tab is known by its id");

const r = await b.call("POST", "/v1/request", { token, body: request() });
step("an enquiry", r, r.json?.state === "received", "received: a new row in Requests for the organization to answer");
const again = await b.call("POST", "/v1/request", { token, body: request() });
step("the same request id again", again, again.status === 200 && again.json?.id === r.json?.id && tabOf(sheet, "Requests").rows.length === 2, "the same id, and one row");
const status = tabOf(sheet, "Requests");
status.rows[1][status.rows[0].indexOf("Status")] = "In review";
const st = await b.call("GET", `/v1/request/${r.json?.id}`, { token });
step("its Status changed in the spreadsheet", st, st.json?.state === "under_review", st.json?.state);
const w = await b.call("DELETE", `/v1/request/${r.json?.id}`, { token });
step("withdraw", w, w.json?.state === "withdrawn" && status.rows[1].includes("Withdrawn"), "withdrawn: its Status says so");

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered. To click through it yourself: npm run try");
if (keep && !failed) {
  console.log(`Still serving on ${base}. Connection token for your own calls:\n${token}\nCtrl+C stops it.`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
