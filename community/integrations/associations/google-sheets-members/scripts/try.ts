// The Google Sheets adapter in your browser, with nothing to sign up for: `npm run try`, then open the address it prints.
//
// Two addresses on this machine. One is the adapter itself, as it runs on a server. The other plays everybody else:
// Google (its sign-in with the file picker, and the Sheets API: ../test/google.ts), a spreadsheet you can edit, and
// BizPlug, which asks the adapter its signed questions. Connect, then sort the sheet, drag its columns, rename a tab,
// untick a box, and ask again. Under every answer stands what was read in the spreadsheet to give it.
//   PORT=8790 npm run try      the adapter's port; the other is the next one
import { createServer, type IncomingMessage } from "node:http";
import { createCaller, devEnv, devKeys, listener, loadPrivateKey } from "../../../kit/src/index.ts";
import { createGoogleSheets } from "../src/app.ts";
import { esc } from "../src/pages.ts";
import { AUTHORIZE, CLIENT_ID, CLIENT_SECRET, book, day, fakeGoogle, grid, serial, type Book, type Cell } from "../test/google.ts";
import { chamber } from "../test/helpers.ts";

const PORT = Number(process.env.PORT) || 8790;
const ADAPTER = `http://localhost:${PORT}`;
const OTHERS = `http://localhost:${PORT + 1}`;

// The adapter keeps what it read for five minutes. "Five minutes later" moves this clock, not yours.
let ahead = 0;
const now = () => Date.now() + ahead;
const google = fakeGoogle({ now });
const good = google.add(chamber());
google.add(
  book("1AnOlderListWithEverythingAListPicksUp000000001", "Club list 2019 (copy) FINAL", [
    grid("Sheet1", [
      ["No.", "Name", "Membership no.", "E-mail", "Status", "Expiry date", "Directory?", "Mobile", "Remarks"],
      [1, "Acme Trading", 1001, "ops@acme.example", "Paid up", day("2027-06-30"), "yes", "+974 3300 1111", "slow to pay"],
      [2, "Dune Design", 1002, "", "Paid up", "30/06/2027", "yes", "+974 3300 2222", ""],
      [3, "Bayside Law", 1001, "desk@bayside.example", "Honorary", day("2027-12-31"), "no", "+974 3300 3333", "founder"],
      [4, "Pearl Divers", 1004, "a@pearl.example; b@pearl.example", "Paid up", day("2026-01-31"), "", "+974 3300 4444", ""],
    ]),
    grid("Budget", [["Item", "Cost"], ["Hall", 1200]]),
  ]),
);
google.add(
  book("1ArabicMembersOfACulturalAssociation0000000001", "أعضاء الجمعية الثقافية", [
    grid("الأعضاء", [
      ["رقم العضوية", "البريد الإلكتروني", "الحالة", "الاسم", "في الدليل", "التصنيف", "الهاتف الخاص"],
      ["٢٠٠١", "noor@thaqafa.example", "فعال", "نور للخط العربي", true, "خط", "+974 5500 0001"],
      ["٢٠٠٢", "bahr@thaqafa.example", "فعال", "فرقة البحر", true, "موسيقى", "+974 5500 0002"],
      ["٢٠٠٣", "old@thaqafa.example", "معلق", "رواق قديم", true, "فن", "+974 5500 0003"],
    ], { rtl: true }),
  ]),
);

const base = devEnv({ ...process.env, ADAPTER_BASE_URL: ADAPTER }, PORT);
const app = createGoogleSheets({ ...base, BIZPLUG_ISSUER: OTHERS, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_AUTHORIZE_URL: `${OTHERS}/google` }, { fetch: google.fetch, now });
const bizplug = createCaller({ baseUrl: ADAPTER, issuer: OTHERS, listing: "google-sheets-members", key: loadPrivateKey(devKeys().BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev", contract: "track/1", handle: app.handle, now });

let state = "";
let token = "";
let label = "";
let sheet: Book = good;

const CSS = `body{margin:0;font:15px/1.45 "Segoe UI",system-ui,sans-serif;color:#16243a}main{padding:1rem}h1{font-size:1.25rem;margin:0 0 .5rem}h2{font-size:1rem;margin:1.25rem 0 .4rem}button,input,select{font:inherit;padding:.3rem .6rem}form{margin:.4rem 0}pre{background:#edf0f5;padding:.6rem;white-space:pre-wrap;overflow-wrap:anywhere;margin:.4rem 0;font-size:13px}.read{color:#536079;font-size:13px}.both{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);height:100vh}iframe{border:0;border-right:1px solid #c3cad6;width:100%;height:100%}.side{overflow:auto}table{border-collapse:collapse;font:13px Arial,sans-serif}td,th{border:1px solid #c3cad6;padding:.25rem .4rem;min-width:4rem;text-align:start}th{background:#edf0f5;font-weight:400;color:#536079}td[contenteditable]:focus{outline:2px solid #2b6cff}.tabs button[aria-current]{font-weight:700}@media(max-width:60rem){.both{grid-template-columns:1fr;height:auto}iframe{height:60vh}}`;
const page = (title: string, body: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style><body>${body}</body></html>`;

/** What somebody types into a cell, as Google Sheets takes it: a date, a number, a tick, else text. */
function typed(text: string): Cell {
  const t = text.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return day(t);
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(t);
  if (m) return { v: serial(m[1], m[2]), shown: t };
  if (/^(true|false)$/i.test(t)) return t.toLowerCase() === "true";
  return t === "" ? null : /^\d+(\.\d+)?$/.test(t) && !/^0\d/.test(t) ? Number(t) : t;
}
const shows = (c: Cell | undefined) => (c && typeof c === "object" ? c.shown : c === null || c === undefined ? "" : String(c));

function sheetPage(at: number): string {
  const g = sheet.grids[at] ?? sheet.grids[0];
  const i = sheet.grids.indexOf(g);
  const width = Math.max(1, ...g.rows.map((r) => r.length));
  const cell = (r: number, c: number) => {
    const v = g.rows[r]?.[c];
    return typeof v === "boolean" ? `<td><input type="checkbox" data-at="${r},${c}"${v ? " checked" : ""}></td>` : `<td contenteditable data-at="${r},${c}" dir="auto">${esc(shows(v))}</td>`;
  };
  return page(sheet.title, `<main><h1 dir="auto">${esc(sheet.title)}</h1><p class="read">Edit a cell and leave it. The buttons over a column move or sort it, as people do.</p>
<p class="tabs">${sheet.grids.map((x, n) => `<button data-go="${n}"${n === i ? ` aria-current="page"` : ""}>${esc(x.title)}</button>`).join(" ")} <button data-do="rename">Rename this tab</button></p>
<table><tr><th></th>${Array.from({ length: width }, (_, c) => `<th><button data-do="left" data-col="${c}" title="Move left">&lsaquo;</button><button data-do="sort" data-col="${c}">Sort</button><button data-do="right" data-col="${c}" title="Move right">&rsaquo;</button></th>`).join("")}</tr>
${Array.from({ length: g.rows.length + 1 }, (_, r) => `<tr><th>${r + 1}</th>${Array.from({ length: width }, (_, c) => cell(r, c)).join("")}</tr>`).join("")}</table></main>
<script>const tab=${i};const send=(b)=>fetch("/sheet",{method:"POST",body:JSON.stringify({tab,...b})}).then(()=>b.do&&location.replace("/sheet?tab="+tab));
document.addEventListener("focusout",(e)=>{const a=e.target.dataset?.at;if(a&&e.target.isContentEditable)send({at:a,text:e.target.textContent})});
document.addEventListener("change",(e)=>e.target.dataset.at&&send({at:e.target.dataset.at,text:String(e.target.checked)}));
document.addEventListener("click",(e)=>{const d=e.target.dataset;if(d.go)location.replace("/sheet?tab="+d.go);if(d.do)send({do:d.do,col:Number(d.col),name:d.do==="rename"?prompt("The tab's new name"):undefined})});</script>`);
}
function edit(b: { tab: number; at?: string; text?: string; do?: string; col?: number; name?: string }) {
  const g = sheet.grids[b.tab];
  if (b.at) {
    const [r, c] = b.at.split(",").map(Number);
    while (g.rows.length <= r) g.rows.push([]);
    while (g.rows[r].length <= c) g.rows[r].push(null);
    if (shows(g.rows[r][c]) !== b.text) g.rows[r][c] = typed(b.text ?? "");
  } else if (b.do === "rename" && b.name) g.title = b.name;
  else if (b.do === "sort") g.rows.splice(1, g.rows.length, ...g.rows.slice(1).sort((x, y) => shows(x[b.col!]).localeCompare(shows(y[b.col!]))));
  else if (b.do === "left" || b.do === "right") {
    const to = b.col! + (b.do === "left" ? -1 : 1);
    if (to >= 0) for (const r of g.rows) {
      while (r.length <= Math.max(to, b.col!)) r.push(null);
      [r[to], r[b.col!]] = [r[b.col!], r[to]];
    }
  }
}

const portal = () =>
  !token
    ? page("BizPlug (pretend)", `<main><h1>Integrations</h1><p>This page plays the BizPlug portal of an organization.</p><form action="/connect"><button>Connect Google Sheets</button></form></main>`)
    : page("BizPlug (pretend)", `<div class="both"><iframe src="/sheet?tab=${Math.max(0, sheet.grids.findIndex((g) => /members|sheet1|الأعضاء/i.test(g.title)))}" title="The spreadsheet"></iframe><main class="side"><h1 dir="auto">${esc(label)}</h1>
<p><button data-ask="GET /v1/organization">Organization</button> <button data-ask="GET /v1/events">Events</button> <button data-ask="GET /v1/status">Test</button> <button id="later">Five minutes later</button></p>
<form id="d"><input name="q" placeholder="Search the directory"> <button>Directory</button></form>
<form id="l"><input name="reference" placeholder="Member number" required size="12"> <input name="email" type="email" placeholder="Email" required size="18"> <button>Look up</button></form>
<form id="r"><select name="kind" id="kind"><option value="enquiry">Enquiry</option></select> <input name="message" placeholder="What they write" required> <button>Send as a request</button></form><p id="mine"></p>
<h2 id="what">Answer</h2><pre id="out">Ask something.</pre><p class="read" id="read"></p><form action="/disconnect"><button>Disconnect</button></form></main></div>
<script>const $=(i)=>document.getElementById(i);let org;
const ask=async(method,path,body)=>{const r=await fetch("/ask",{method:"POST",body:JSON.stringify({method,path,body})}).then(r=>r.json());$("what").textContent=method+" "+path+": "+r.status;$("out").textContent=JSON.stringify(r.json,null,2);$("read").textContent=r.read.length?"Asked of Google: "+r.read.join("; "):"Google was not asked: remembered from the last five minutes.";if(method!=="GET"&&path.startsWith("/v1/request"))document.querySelector("iframe").contentWindow.location.reload();return r.json};
document.addEventListener("click",(e)=>{const a=e.target.dataset.ask;if(a)ask(...a.split(" "))});
$("later").onclick=()=>fetch("/later",{method:"POST"}).then(()=>{$("out").textContent="Five minutes have passed.";$("read").textContent=""});
$("d").onsubmit=(e)=>{e.preventDefault();ask("GET","/v1/directory?q="+encodeURIComponent(e.target.q.value))};
$("l").onsubmit=(e)=>{e.preventDefault();ask("POST","/v1/lookup",{reference:e.target.reference.value,verifier:{email:e.target.email.value}})};
$("r").onsubmit=async(e)=>{e.preventDefault();const [kind,id]=e.target.kind.value.split("|");const a=await ask("POST","/v1/request",{request_id:"bpreq_"+crypto.randomUUID().slice(0,18),method:"host_confirms",kind,topic:"From the playground",message:e.target.message.value,customer:{name:"Sara Khan",email:"sara@newco.example",phone:"+97433004400"},...(kind==="membership_application"?{level:id}:kind==="event_seat"?{reference:id}:{})});if(a.id)$("mine").innerHTML='Last request: <button data-ask="GET /v1/request/'+a.id+'">Its state</button> <button data-ask="DELETE /v1/request/'+a.id+'">Withdraw</button>'};
(async()=>{const o=await ask("GET","/v1/organization");const ev=o.events?(await ask("GET","/v1/events")).events:[];const add=(v,t)=>$("kind").add(new Option(t,v));for(const l of o.levels||[])if(l.open_to_applications)add("membership_application|"+l.id,"Apply: "+l.name);for(const e of ev||[])if(e.registration_open)add("event_seat|"+e.id,"Seat: "+e.name);if(!(o.request_kinds||[]).length)$("r").hidden=true;ask("GET","/v1/directory")})()</script>`);

const bodyOf = async (req: IncomingMessage) => {
  let s = "";
  for await (const c of req) s += c;
  return JSON.parse(s || "{}");
};
/** What a call asked of Google, in a few words. */
const inWords = (from: number) => google.calls.slice(from).map((c) => (c.to === "token" ? "a new access token" : c.query.getAll("ranges").join(", ") || (c.method === "GET" ? "the names of the tabs" : c.path.endsWith(":batchUpdate") ? `write ${Object.keys(c.body.requests[0])[0]}` : c.path)));

const others = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", OTHERS);
  const html = (s: string) => res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(s);
  const to = (where: string) => res.writeHead(302, { location: where }).end();
  const json = (v: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
  try {
    if (u.pathname === "/") return html(portal());
    if (u.pathname === "/connect") {
      state = bizplug.state(`${OTHERS}/return`);
      return to(`${ADAPTER}/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(`${OTHERS}/return`)}`);
    }
    if (u.pathname === "/google") {
      const real = new URL(AUTHORIZE);
      for (const [k, v] of u.searchParams) if (k !== "pick" && k !== "answer") real.searchParams.set(k, v);
      const answer = u.searchParams.get("answer");
      if (answer) return to(google.authorize(real.toString(), answer === "no" ? { cancel: true } : { pick: u.searchParams.getAll("pick") }).replace(encodeURIComponent(new URL(AUTHORIZE).origin), encodeURIComponent(OTHERS)));
      const picker = u.searchParams.get("trigger_onepick") === "true";
      return html(page("Google (pretend)", `<main><h1>Google, played by this machine</h1><p>BizPlug wants to see, edit, create and delete only the specific Google Drive files you use with this app.</p><form>${[...u.searchParams].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}${picker ? [...google.books.values()].map((b, i) => `<p><label><input type="radio" name="pick" value="${esc(b.id)}"${i ? "" : " checked"}> <bdi>${esc(b.title)}</bdi></label></p>`).join("") : ""}<button name="answer" value="yes">Allow</button> <button name="answer" value="no">Cancel</button></form></main>`));
    }
    if (u.pathname === "/return") {
      const r = await bizplug.call("POST", "/v1/connect/token", { body: { code: u.searchParams.get("code"), state: u.searchParams.get("state") } });
      if (u.searchParams.get("state") !== state || r.status !== 200) return html(page("BizPlug (pretend)", `<main><p>Not connected: ${esc(r.text)}</p><a href="/">Back</a></main>`));
      token = r.json.connection_token;
      label = r.json.label;
      const opened = google.calls.filter((c) => c.to === "sheets").at(-1)!.path.split("/")[3].split(":")[0];
      sheet = google.books.get(opened) ?? good;
      return to("/");
    }
    if (u.pathname === "/disconnect") {
      await bizplug.call("DELETE", "/v1/connect", { token });
      token = "";
      return to("/");
    }
    if (u.pathname === "/sheet" && req.method === "GET") return html(sheetPage(Number(u.searchParams.get("tab") ?? 0)));
    if (u.pathname === "/sheet") return edit(await bodyOf(req)), json({});
    if (u.pathname === "/later") return (ahead += 5 * 60_000 + 1000), json({});
    if (u.pathname === "/ask") {
      const { method, path, body } = await bodyOf(req);
      const from = google.calls.length;
      const r = await bizplug.call(method, path, { token, ...(body ? { body } : {}) });
      return json({ status: r.status, json: r.json, read: inWords(from) });
    }
    res.writeHead(404).end();
  } catch (e) {
    console.error(e);
    res.writeHead(500).end("The playground broke; see the terminal.");
  }
});
createServer(listener(app.handle, "google-sheets-members")).listen(PORT, "localhost");
others.listen(PORT + 1, "localhost", () => console.log(`Open ${OTHERS}\n\nThe adapter is on ${ADAPTER}. Google, the spreadsheets and BizPlug are played on this machine; nothing leaves it. Ctrl+C stops it.`));
