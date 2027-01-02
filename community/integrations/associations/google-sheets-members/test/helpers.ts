/** A chamber's spreadsheet, the adapter on the stand-in for Google (google.ts), a browser, and BizPlug's side of track/1. */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type Kv } from "../../../kit/src/index.ts";
import { createGoogleSheets } from "../src/app.ts";
import { CLIENT_ID, CLIENT_SECRET, at, book, day, fakeGoogle, grid, type Book, type Cell, type FakeGoogle } from "./google.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://sheets.adapter.example";
export const RETURN = "https://www.bizplug.ai/plugins/integrations/return";
export const SHEET_ID = "1HarbourChamberMembersTestSpreadsheet00000001";

/** The Members tab as somebody keeps it: private columns between the others, in no special order. */
export const MEMBER_HEADINGS = ["Joined", "Company", "Member number", "Email", "Home address", "Status", "Level", "Renewal due", "List in directory", "Category", "About", "Website", "Public email", "Public phone", "Notes"];
export const col = (heading: string) => MEMBER_HEADINGS.indexOf(heading);
export const member = (over: Record<string, Cell>): Cell[] => MEMBER_HEADINGS.map((h) => over[h] ?? null);

/** Harbour Chamber's spreadsheet: Members (with private columns the adapter must never read), Levels, Events, Requests, and a tab of its own. */
export function chamber(id = SHEET_ID): Book {
  return book(id, "Harbour Chamber", [
    grid("Budget 2027", [["Item", "Cost"], ["Office rent", 90000]]),
    grid("Members", [
      [...MEMBER_HEADINGS],
      member({ Joined: day("2019-01-15"), Company: "Acme Trading", "Member number": 1001, Email: "ops@acme.example", "Home address": "Villa 9, West Bay", Status: "Active", Level: "Corporate", "Renewal due": day("2027-06-30"), "List in directory": true, Category: "Logistics", About: "Freight <b>forwarding</b> across the Gulf.", Website: "acme.example", "Public email": "info@acme.example", "Public phone": "+974 4400 2200", Notes: "Late payer" }),
      member({ Company: "Dune Design", "Member number": 1002, Email: "hello@dune.example", Status: "Lapsed", Level: "Small business", "Renewal due": day("2026-12-31"), "List in directory": true, Category: "Design", Website: "http://dune.example" }),
      member({ Company: "Hidden Holdings", "Member number": 1003, Email: "quiet@hidden.example", Status: "Active", Level: "Small business", "List in directory": false, Category: "Logistics", "Public email": "x@hidden.example" }),
      member({ Company: "Bayside Law", "Member number": { v: 42, shown: "00042" }, Email: "desk@bayside.example", Status: "Pending renewal", "List in directory": true, Category: "Legal", "Public phone": 97444003300 }),
      member({ Company: "Suspended Co", "Member number": 1005, Email: "s@suspended.example", Status: "Suspended", "List in directory": true }),
    ]),
    grid("Levels", [
      ["Name", "Description", "Dues", "Period", "Open to applications"],
      ["Corporate", "50 staff or more.", 4500, "Yearly", false],
      ["Small business", "Up to 49 staff.", 1800.5, "Yearly", true],
      ["Odd", null, 10.005, null, true],
    ]),
    grid("Events", [
      ["Name", "Starts", "Ends", "Location", "Public", "Registration open", "Budget"],
      ["Annual dinner", at("2027-05-20", "19:00"), at("2027-05-20", "23:00"), "Harbour Hotel", true, true, 45000],
      ["Breakfast briefing", at("2027-03-10", "07:30"), null, "Chamber office", true, true, 900],
      ["Board meeting", at("2027-03-12", "09:00"), null, "Room 2", false, true, null],
      ["Members' day", day("2027-04-02"), null, null, true, false, null],
      ["New year reception", at("2027-01-08", "18:00"), null, "Harbour Hotel", true, true, 8000],
    ]),
    grid("Requests", [["Request ID", "Received", "Status", "Kind", "Name", "Email", "Phone", "Level", "Topic", "Message", "Reference", "Handled by"]]),
  ]);
}
export const tabOf = (b: Book, title: string) => b.grids.find((g) => g.title === title)!;

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
const strangerKey = generateKeyPairSync("ed25519").privateKey;

export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** What BizPlug sends once a person confirmed a request in the chat. */
export const request = (over: Record<string, unknown> = {}) => ({
  request_id: "bpreq_0001abcd",
  method: "host_confirms",
  kind: "enquiry",
  topic: "A room for forty people",
  message: "Do you rent the meeting room?\nWe are forty people.",
  customer: { name: "Sara Khan", email: "sara@newco.example", phone: "+974 3300 4400" },
  ...over,
});

/** The adapter on the stand-in; `bizplug` calls it as BizPlug does, `browser()` as the organization's browser does. */
export function makeApp(o: { env?: Env; store?: Kv; google?: FakeGoogle; time?: ReturnType<typeof clock>; sheet?: Book } = {}) {
  const time = o.time ?? clock();
  const google = o.google ?? fakeGoogle({ now: time.now });
  const sheet = o.sheet ?? google.books.get(SHEET_ID) ?? chamber();
  google.add(sheet);
  const store = o.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "google-sheets-members", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks),
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    ...o.env,
  };
  const made = createGoogleSheets(env, { store, fetch: google.fetch, now: time.now });
  const as = (key: typeof bizplugKey) => createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key, kid: "bizplug-test", contract: "track/1", handle: made.handle, now: time.now });
  const bizplug = as(bizplugKey);

  /** One browser: it keeps its cookies, follows the adapter's own redirects, and stops where it is sent elsewhere. */
  function browser() {
    const jar = new Map<string, string>();
    async function go(address: string) {
      let path = address.startsWith(BASE) ? address.slice(BASE.length) : address;
      for (let i = 0; i < 6; i++) {
        const r = await bizplug.browse(path, jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {});
        const set = /^([^=]+)=([^;]*)(.*)$/.exec(r.headers.get("set-cookie") ?? "");
        if (set) /Max-Age=0(;|$)/.test(set[3]) ? jar.delete(set[1]) : jar.set(set[1], set[2]);
        const to = r.headers.get("location");
        if (r.status !== 302 || !to?.startsWith(`${BASE}/`)) return { ...r, path, location: to };
        path = to.slice(BASE.length);
      }
      throw new Error("too many redirects");
    }
    return { go, jar };
  }

  /** The start page: BizPlug sent the organization's browser here. */
  async function start(b = browser(), state = bizplug.state(RETURN)) {
    const page = await b.go(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`);
    return { b, state, page, attempt: /name="attempt" value="([^"]+)"/.exec(page.text)?.[1] ?? "" };
  }
  /** Signs in at Google and picks the spreadsheet: ends on the check page. */
  async function pick(choice: { pick?: string[]; cancel?: boolean } = { pick: [sheet.id] }) {
    const s = await start();
    const out = await s.b.go(`/connect/google?attempt=${s.attempt}&use=mine`);
    const back = google.authorize(out.location!, choice);
    return { ...s, authorize: out.location!, back, check: await s.b.go(back) };
  }
  /** Everything up to the connection token, with what the organization filled in on the check page. */
  async function connect(form: Record<string, string> = {}) {
    const s = await pick();
    const done = await s.b.go(`/connect/finish?${new URLSearchParams({ attempt: s.attempt, currency: "QAR", website: "https://harbourchamber.example", ...form })}`);
    if (!done.location?.startsWith(RETURN)) throw new Error(`not connected: ${done.status} ${done.text.replace(/<style>.*?<\/style>/s, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 900)}`);
    const code = new URL(done.location).searchParams.get("code")!;
    const r = await bizplug.call("POST", "/v1/connect/token", { body: { code, state: s.state } });
    if (r.status !== 200) throw new Error(`connect/token answered ${r.status}: ${r.text}`);
    google.calls.length = 0;
    return r.json.connection_token as string;
  }
  return { ...made, env, google, sheet, store, time, bizplug, stranger: as(strangerKey), browser, start, pick, connect };
}
export type App = ReturnType<typeof makeApp>;

/** A page's words, without its tags. */
export const words = (html: string) => html.replace(/<style>.*?<\/style>/gs, "").replace(/<[^>]+>/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/\s+/g, " ").trim();
