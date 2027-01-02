/**
 * Connecting (stay/1 §10, redirect). BizPlug sends the organization's browser here with a signed state, and gets it
 * back with a one-time code; in between:
 *
 *   /connect          the two ways to begin: pick your spreadsheet, or have a ready-made one made
 *   /connect/google   on to Google's sign-in, with the file picker in it
 *   /oauth/callback   back from Google: the code is exchanged, the picked spreadsheet opened (or the new one made)
 *   /connect/check    what was found in it, what will be public and what is not right yet; choices for what was not found
 *   /connect/add      a tab or a column added to the spreadsheet, when the organization asks for it there
 *   /connect/finish   the connection is made and the browser goes back to BizPlug
 *
 * An attempt belongs to the browser that began it (a cookie only it has), lasts as long as BizPlug's state (15 minutes)
 * and is kept sealed in the store; of the spreadsheet nothing is kept, the check page reads it again each time.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AdapterError, b64u, bad, cap, json, plain, publicHttps, type Conn, type Kit } from "../../../kit/src/index.ts";
import type { Connection } from "./app.ts";
import type { Config } from "./config.ts";
import { today, zoneOf } from "./cells.ts";
import { inspect } from "./check.ts";
import { FIELDS, STATES, TAB_KEYS, fieldOf, pack, resolve, wordKey, type Choices, type FieldKey, type Mapping, type Resolved } from "./convention.ts";
import { SCOPE, Sheets, SheetsError, exchange, renew, signInUrl, type Access } from "./google.ts";
import { checkPage, html, mark, noticePage, startPage } from "./pages.ts";
import { DIRECTORY, EVENTS, LEVELS } from "./records.ts";
import { Moved, readColumns, readLayout, type Layout } from "./sheet.ts";
import { additions, newSpreadsheet } from "./template.ts";

const COOKIE = "bizplug_gsheets";
const CODE_MS = 10 * 60_000;
const ATTEMPT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const PORTAL = "Start again from Integrations in your BizPlug portal.";
const OVER = `This connection attempt has expired or was already used. ${PORTAL}`;

type Attempt = {
  browserHash: string;
  state: string;
  returnUrl: string;
  expiresAt: number;
  /** One trip to Google: what it was asked for, and what only its return knows. */
  trip?: { id: string; verifier: string; use: "mine" | "new"; name?: string; zone?: string };
  /** What came back: the tokens and the spreadsheet; `made` when it was made here. */
  grant?: { refresh: string; access: Access; sheet: string; made?: true };
};
type Handover = { conn: Conn<Connection>; label: string; stateHash: string; at: number; access: Access };

const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const go = (to: string, headers: Record<string, string> = {}) => new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers } });

export type ConnectDeps = {
  cfg: Config;
  kit: Kit<Connection>;
  labelOf: (conn: Connection) => string;
  /** Keeps the access token of the sign-in for the new connection. */
  keepAccess: (id: string, access: Access) => Promise<void>;
};

export function createConnect({ cfg, kit, labelOf, keepAccess }: ConnectDeps) {
  const { now } = kit;
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const formsTo = [cfg.google.issuer, new URL(cfg.bizplugIssuer).origin];

  async function kept<V>(key: string): Promise<V | null> {
    try {
      return JSON.parse((await kit.secrets.get(key)) ?? "null") as V | null;
    } catch {
      return null;
    }
  }
  const keep = (id: string, a: Attempt) => kit.secrets.set(`attempt:${id}`, JSON.stringify(a), Math.max(1, a.expiresAt - now()));
  const cookie = (id: string, value: string, seconds: number) => `${COOKIE}_${id}=${value}; Max-Age=${seconds}; Path=${basePath || "/"}; HttpOnly; Secure; SameSite=Lax`;

  /** The attempt a page is opened for, when this browser began it. */
  async function attemptOf(req: Request, id: string): Promise<Attempt | null> {
    if (!ATTEMPT_ID.test(id)) return null;
    const secret = new RegExp(`(?:^|;\\s*)${COOKIE}_${id}=([A-Za-z0-9_-]{16,128})(?:;|$)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? "";
    const a = await kept<Attempt>(`attempt:${id}`);
    return a && a.expiresAt > now() && secret && same(sha256(secret), a.browserHash) ? a : null;
  }

  const link = (path: string, query: Record<string, string>) => `${kit.base}${path}?${new URLSearchParams(query)}`;
  const notice = (status: number, message: string, again?: { href: string; label: string }) => html({ status, title: "Connect Google Sheets", body: noticePage(message, again) });
  const begin = (attempt: string, o: { status?: number; headers?: Record<string, string>; error?: string; name?: string; zone?: string } = {}) => html({ title: "Connect Google Sheets", formsTo, status: o.status, headers: o.headers, body: startPage({ action: `${basePath}/connect/google`, attempt, ...o }) });

  /** BizPlug sent the organization's browser here. */
  async function start(url: URL) {
    const state = url.searchParams.get("state") ?? "";
    const returnUrl = url.searchParams.get("return_url") ?? "";
    const invalid = `This connection link is not valid, has expired or was already opened. ${PORTAL}`;
    const checked = await kit.signatures.connectState(state, returnUrl);
    if (!checked) return notice(400, invalid);
    if (!cfg.google.clientId || !cfg.google.clientSecret) return notice(503, "This adapter has no Google app yet: set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (README: Deploy).");
    const life = checked.expiresAt - now();
    if (!(await kit.store.add(`state:${sha256(state)}`, "1", life))) return notice(400, invalid);
    const id = b64u(randomBytes(24));
    const secret = b64u(randomBytes(24));
    await keep(id, { browserHash: sha256(secret), state, returnUrl, expiresAt: checked.expiresAt });
    return begin(id, { headers: { "set-cookie": cookie(id, secret, Math.max(1, Math.floor(life / 1000))) } });
  }

  /** On to Google. */
  async function toGoogle(req: Request, url: URL) {
    const id = url.searchParams.get("attempt") ?? "";
    const a = await attemptOf(req, id);
    if (!a) return notice(400, OVER);
    const trip = { id: b64u(randomBytes(12)), verifier: b64u(randomBytes(48)) };
    const on = async (more: Pick<NonNullable<Attempt["trip"]>, "use" | "name" | "zone">) => {
      await keep(id, { ...a, trip: { ...trip, ...more } });
      return go(signInUrl(cfg.google, { state: `${id}.${trip.id}`, verifier: trip.verifier, pick: more.use === "mine" }));
    };
    if (url.searchParams.get("use") !== "new") return on({ use: "mine" });
    const name = plain(url.searchParams.get("name") ?? "", 80);
    const zone = url.searchParams.get("zone") ?? "";
    if (!name || !zoneOf(zone)) return begin(id, { status: 400, name, zone, error: name ? "Choose your time zone from the list." : "Give your organization's name: the new spreadsheet is called after it." });
    return on({ use: "new", name, zone });
  }

  /** Back from Google. */
  async function callback(req: Request, url: URL) {
    const q = url.searchParams;
    const [id, trip] = (q.get("state") ?? "").split(".");
    if (!id || !trip) return notice(400, `To connect a spreadsheet to your plug-in, begin at Integrations in your BizPlug portal.`);
    const a = await attemptOf(req, id);
    // One trip, one return, from Google itself (RFC 9207: `iss`).
    if (!a?.trip || !same(a.trip.id, trip) || (q.get("iss") ?? cfg.google.issuer) !== cfg.google.issuer || !(await kit.store.add(`returned:${id}.${trip}`, "1", a.expiresAt - now()))) return notice(400, OVER);
    const again = a.trip.use === "new" ? { href: link("/connect/google", { attempt: id, use: "new", name: a.trip.name!, zone: a.trip.zone! }), label: "Try again" } : { href: link("/connect/google", { attempt: id, use: "mine" }), label: "Pick my spreadsheet" };
    const code = q.get("code") ?? "";
    if (q.get("error") || !code || code.length > 2048) return notice(400, "The sign-in at Google did not go through, so nothing was connected.", again);
    const picked = (q.get("picked_file_ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (a.trip.use === "mine" && !picked.length) return notice(400, "No spreadsheet was picked. Sign in again and choose the one your members are in.", again);
    if (picked.length > 1) return notice(400, "Pick one spreadsheet: the one your members are in.", again);
    if (picked[0] && !/^[A-Za-z0-9_-]{10,200}$/.test(picked[0])) return notice(400, OVER);
    const t = await exchange(cfg.google, kit.fetch, now(), code, a.trip.verifier);
    if (!t) return notice(400, "The sign-in at Google took too long. Sign in once more.", again);
    if (!t.refresh || !t.scope.split(" ").includes(SCOPE)) return notice(400, "Google did not give access to the spreadsheet. Sign in again, and leave the permission ticked.", again);
    const next: Attempt = { ...a, trip: undefined, grant: { refresh: t.refresh, access: t.access, sheet: picked[0] } };
    if (a.trip.use === "new") return makeNew(id, a, next, a.trip.name!, a.trip.zone!, again);
    try {
      // Opened once, before anything is shown: a file that is no spreadsheet stops here.
      await sheetsOf(id, next).info(picked[0]);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "upstream_unavailable") return notice(503, e.message, again);
      return notice(400, "Google could not open that file as a spreadsheet. If it is an Excel file, save it as Google Sheets first (File, Save as Google Sheets), then pick that one.", again);
    }
    await keep(id, next);
    return go(link("/connect/check", { attempt: id }));
  }

  /** A ready-made spreadsheet: one per attempt, however often its first steps have to be tried. */
  async function makeNew(id: string, before: Attempt, next: Attempt, name: string, zone: string, again: { href: string; label: string }) {
    const grant = next.grant!;
    const sheets = sheetsOf(id, next);
    try {
      grant.sheet = before.grant?.made ? before.grant.sheet : await sheets.create(newSpreadsheet(name, zone));
    } catch (e) {
      if (e instanceof AdapterError || e instanceof SheetsError) return notice(503, "Google did not make the spreadsheet. Try once more in a moment.", again);
      throw e;
    }
    grant.made = true;
    // Remembered before it is filled in: what does not get through now is added from the check page.
    await keep(id, next);
    await addTo(id, next, formOf(new URLSearchParams()), "all").catch((e) => {
      if (!(e instanceof AdapterError) && !(e instanceof SheetsError) && !(e instanceof Moved)) throw e;
    });
    return go(link("/connect/check", { attempt: id }));
  }

  /** The Sheets API with the access of this sign-in. */
  function sheetsOf(id: string, a: Attempt): Sheets {
    return new Sheets(cfg.google, kit.fetch, async (refused) => {
      if (!refused && a.grant!.access.until - now() > 60_000) return a.grant!.access.token;
      a.grant!.access = await renew(cfg.google, kit.fetch, now(), a.grant!.refresh);
      await keep(id, a);
      return a.grant!.access.token;
    });
  }

  /** What the organization filled in: its own choices of tabs and columns, what its status words mean, its settings. */
  function formOf(q: URLSearchParams) {
    const choices: Required<Choices> = { tabs: {}, heads: {} };
    const switched = TAB_KEYS.filter((k) => q.has(`was_${k}`) && q.get(`was_${k}`) !== q.get(`tab_${k}`));
    for (const k of TAB_KEYS) {
      const v = q.get(`tab_${k}`) ?? "";
      if (/^(-1|\d{1,10})$/.test(v)) choices.tabs[k] = Number(v);
    }
    for (const f of FIELDS) {
      const v = plain(q.get(`col_${f.key}`) ?? "", 200);
      // Another tab was chosen: the columns shown were the old one's.
      if (v && !switched.includes(f.tab)) choices.heads[f.key as FieldKey] = v;
    }
    const words: Record<string, string> = {};
    for (const [k, v] of q) if (k.startsWith("w:") && Object.hasOwn(STATES, v)) words[wordKey(k.slice(2)).slice(0, 40)] = v;
    return { choices, words, name: plain(q.get("name") ?? "", 80), website: (q.get("website") ?? "").trim(), currency: (q.get("currency") ?? "").trim().toUpperCase() };
  }
  type Form = ReturnType<typeof formOf>;

  /** The spreadsheet as it is now, against what the organization chose. */
  async function look(id: string, a: Attempt, form: Form) {
    const layout = await readLayout(sheetsOf(id, a), a.grant!.sheet);
    const choices: Required<Choices> = { tabs: form.choices.tabs, heads: { ...form.choices.heads } };
    const lost: string[] = [];
    // A column picked on the page comes back as its mark: the heading it stands for, or nothing when it was renamed since.
    for (const [k, v] of Object.entries(choices.heads) as [FieldKey, string][]) {
      if (!v.startsWith("~")) continue;
      const heading = layout.tabs.flatMap((t) => t.headings).find((h) => h.trim() && mark(h) === v);
      if (heading) choices.heads[k] = heading.trim();
      else {
        delete choices.heads[k];
        lost.push(`The column you picked for ${fieldOf(k).name} is no longer in the spreadsheet: pick it again.`);
      }
    }
    const found = resolve(layout.tabs, choices);
    found.problems.push(...lost);
    return { layout, choices, found };
  }
  type Look = Awaited<ReturnType<typeof look>>;

  /** The check page. The cells of the columns in use are read for it, and forgotten with the answer. */
  async function show(id: string, a: Attempt, l: Look, form: Form, errors: string[] = []) {
    const { layout, choices, found } = l;
    const sheets = sheetsOf(id, a);
    const used = [...(["number", "email", "status", "renewal_due"] as FieldKey[]), ...DIRECTORY, ...LEVELS, ...EVENTS].filter((k) => found.map.heads[k]);
    const held = await readColumns(sheets, a.grant!.sheet, found.map, layout, used);
    const shown = await readColumns(sheets, a.grant!.sheet, found.map, layout, ["number"], true);
    const report = inspect(layout, found, held, shown, { words: form.words, today: today(now(), layout.zone), now: now(), currency: form.currency });
    const can = (["directory", "events", "requests", "levels"] as const).filter((part) => found.off[part] && additions(layout.tabs, found, part).length);
    const body = checkPage({ base: basePath, attempt: id, layout, choices, found, report, errors, form, can, ...(a.grant!.made ? { made: `https://docs.google.com/spreadsheets/d/${a.grant!.sheet}/edit` } : {}) });
    return html({ status: errors.length ? 400 : 200, title: "Check your spreadsheet", formsTo, body });
  }

  /** Adds what a part is missing. True when there was something to add. */
  async function addTo(id: string, a: Attempt, form: Form, part: string) {
    const { layout, found } = await look(id, a, form);
    const parts = part === "all" ? (["lookup", "levels", "events", "requests"] as const) : (["directory", "events", "requests", "levels"] as const).filter((p) => p === part);
    const requests = parts.flatMap((p) => additions(layout.tabs, found, p));
    if (requests.length) await sheetsOf(id, a).update(a.grant!.sheet, requests);
  }

  /** A step that reads the spreadsheet: what goes wrong is said on a page, with a way on. */
  const reading = async (id: string, work: () => Promise<Response>) => {
    try {
      // Edited while it was read: once more.
      return await work().catch((e) => (e instanceof Moved ? work() : Promise.reject(e)));
    } catch (e) {
      if (!(e instanceof AdapterError) && !(e instanceof Moved)) throw e;
      const gone = e instanceof AdapterError && e.code === "unauthorized";
      return gone ? notice(400, e.message, { href: link("/connect/google", { attempt: id, use: "mine" }), label: "Pick my spreadsheet" }) : notice(503, "Google Sheets is not answering at the moment.", { href: link("/connect/check", { attempt: id }), label: "Try again" });
    }
  };

  async function check(req: Request, url: URL) {
    const id = url.searchParams.get("attempt") ?? "";
    const a = await attemptOf(req, id);
    if (!a?.grant) return notice(400, OVER);
    return reading(id, async () => {
      const form = formOf(url.searchParams);
      return show(id, a, await look(id, a, form), form);
    });
  }

  /** "Add it for me": written once, then the check page at its own address, so opening it again adds nothing. */
  async function add(req: Request, url: URL) {
    const id = url.searchParams.get("attempt") ?? "";
    const a = await attemptOf(req, id);
    if (!a?.grant) return notice(400, OVER);
    const query = new URLSearchParams(url.searchParams);
    query.delete("part");
    return reading(id, async () => {
      const form = formOf(url.searchParams);
      try {
        await addTo(id, a, form, url.searchParams.get("part") ?? "");
      } catch (e) {
        if (!(e instanceof SheetsError)) throw e;
        return show(id, a, await look(id, a, form), form, ["Google did not let BizPlug change this spreadsheet. Ask its owner to let you edit it, or sign in with the account it belongs to. You can also connect without this part."]);
      }
      return go(`${kit.base}/connect/check?${query}`);
    });
  }

  /** The connection these choices make, or what is wrong with them. */
  function connectionOf(a: Attempt, layout: Layout, map: Mapping, form: Form): { conn: Conn<Connection> } | { errors: string[] } {
    const errors: string[] = [];
    if (form.currency && !/^[A-Z]{3}$/.test(form.currency)) errors.push("The currency is a three-letter code such as QAR, EUR or USD.");
    const website = form.website ? publicHttps(/^https?:/i.test(form.website) ? form.website : `https://${form.website}`, 200) : null;
    if (form.website && !website) errors.push("The website must be an https address.");
    if (errors.length) return { errors };
    const words = Object.entries(form.words).slice(0, 20);
    const conn: Conn<Connection> = {
      id: kit.tokens.newId(),
      refresh: a.grant!.refresh,
      sheet: a.grant!.sheet,
      name: form.name || plain(layout.title, 80) || "Google Sheets",
      ...(website ? { website: website.toString() } : {}),
      ...(form.currency ? { currency: form.currency } : {}),
      map: pack(map),
      ...(words.length ? { words: Object.fromEntries(words) } : {}),
    };
    try {
      kit.tokens.issue(conn);
    } catch {
      return { errors: ["The names of your columns are too long to remember all of them: shorten the longest headings in row 1."] };
    }
    return { conn };
  }

  async function finish(req: Request, url: URL) {
    const id = url.searchParams.get("attempt") ?? "";
    const a = await attemptOf(req, id);
    if (!a?.grant) return notice(400, OVER);
    return reading(id, async () => {
      const form = formOf(url.searchParams);
      const l = await look(id, a, form);
      const made = l.found.problems.length ? { errors: [] as string[] } : connectionOf(a, l.layout, l.found.map, form);
      if (!("conn" in made)) return show(id, a, l, form, made.errors.length ? made.errors : ["Not connected yet:"]);
      if (!(await kit.store.add(`finished:${id}`, "1", a.expiresAt - now()))) return notice(400, OVER);
      await kit.store.delete(`attempt:${id}`);
      const code = b64u(randomBytes(32));
      const handover: Handover = { conn: made.conn, label: labelOf(made.conn), stateHash: sha256(a.state), at: now(), access: a.grant!.access };
      await kit.secrets.set(`code:${sha256(code)}`, JSON.stringify(handover), CODE_MS);
      const back = new URL(a.returnUrl);
      back.searchParams.set("state", a.state);
      back.searchParams.set("code", code);
      return go(back.toString(), { "set-cookie": cookie(id, "", 0) });
    });
  }

  /** BizPlug exchanges our one-time code for the connection token. */
  async function connectToken(body: Record<string, unknown>) {
    const { code, state } = body;
    if (typeof code !== "string" || !code || code.length > 512 || typeof state !== "string" || !state) throw bad("code and state are required.");
    const name = sha256(code);
    const h = await kept<Handover>(`code:${name}`);
    if (!h || !(await kit.store.add(`exchanged:${name}`, "1", CODE_MS))) throw bad("The code is unknown, used or expired; connect again.");
    await kit.store.delete(`code:${name}`);
    if (!same(sha256(state), h.stateHash) || now() - h.at >= CODE_MS) throw bad("The code is unknown, used or expired; connect again.");
    await keepAccess(h.conn.id, h.access);
    return json(200, { connection_token: kit.tokens.issue(h.conn), label: cap(h.label, 120) });
  }

  async function pages(req: Request, url: URL, path: string): Promise<Response | null> {
    if (path === "/connect") return start(url);
    if (path === "/connect/google") return toGoogle(req, url);
    if (path === "/oauth/callback") return callback(req, url);
    if (path === "/connect/check") return check(req, url);
    if (path === "/connect/add") return add(req, url);
    if (path === "/connect/finish") return finish(req, url);
    return null;
  }
  return { pages, connectToken };
}
