/**
 * A stand-in for Google, built from its documentation (December 2026): the OAuth 2.0 server with the file picker inside
 * the consent screen (`trigger_onepick`), the token endpoint, and the parts of the Sheets API v4 and the Drive API v3
 * this adapter calls.
 * Nothing here reaches the network.
 *
 * What it keeps of the real one, because an adapter can get each of these wrong:
 *   - `drive.file`: a file that was not picked, or not made by the app, is not there (404), whoever owns it;
 *   - a code works once, with the redirect address and the PKCE verifier it was made for; access tokens end in an hour;
 *   - `fields` is a real mask: what it does not name is not in the answer;
 *   - an empty range has no `values`, empty cells at the end of a range are left out, the ones between are "";
 *   - FORMATTED_VALUE is what the cell shows, UNFORMATTED_VALUE what it holds: a date is a serial number;
 *   - a tab that is not there, or a column past the grid's edge, is a 400;
 *   - GridData leaves `startRow` and `startColumn` out when they are 0;
 *   - a spreadsheet in the trash is read and written like any other: only Drive says where it is (seen on the real one);
 *   - a batchUpdate is all or nothing, and appendCells writes after the last row that holds anything.
 */
import { createHash } from "node:crypto";
import type { FetchLike } from "../../../kit/src/index.ts";

export const SHEETS = "https://sheets.googleapis.com";
export const DRIVE = "https://www.googleapis.com";
export const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN = "https://oauth2.googleapis.com/token";
export const CLIENT_ID = "1234567890-test.apps.googleusercontent.com";
export const CLIENT_SECRET = "test-client-secret-not-a-real-one";
export const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
export const SPREADSHEET = "application/vnd.google-apps.spreadsheet";

export type Value = string | number | boolean | null;
/** What a cell holds, and what it shows when that is something else (a date, a number with leading zeros). */
export type Cell = Value | { v: Value; shown: string };
type Meta = { note?: string; dataValidation?: any; userEnteredFormat?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Grid = { id: number; title: string; rows: Cell[][]; rowCount: number; columnCount: number; frozen: number; rtl?: true; type: string; meta: Map<string, Meta>; widths: number[]; protectedBy?: string };
export type Book = { id: string; title: string; timeZone: string; mimeType: string; grids: Grid[]; trashed?: boolean };
export type Call = { method: string; path: string; query: URLSearchParams; body: any; token: string; to: "token" | "sheets" | "drive" }; // eslint-disable-line @typescript-eslint/no-explicit-any

const held = (c: Cell | undefined): Value => (c && typeof c === "object" ? c.v : (c ?? null));
const shows = (c: Cell | undefined): string => (c && typeof c === "object" ? c.shown : c === null || c === undefined ? "" : typeof c === "boolean" ? String(c).toUpperCase() : String(c));
const blank = (c: Cell | undefined) => held(c) === null || held(c) === "";

/** The serial number of a date and time of day: days since 30 December 1899. */
export const serial = (date: string, time = "00:00") => {
  const [h, m] = time.split(":").map(Number);
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000) + (h * 60 + m) / 1440;
};
/** A date cell as a sheet shows it to its owner. */
export const day = (date: string): Cell => ({ v: serial(date), shown: date.split("-").reverse().join("/") });
export const at = (date: string, time: string): Cell => ({ v: serial(date, time), shown: `${date.split("-").reverse().join("/")} ${time}` });

let ids = 100;
export function grid(title: string, rows: Cell[][], over: Partial<Grid> = {}): Grid {
  return { id: (ids += 7919), title, rows, rowCount: 1000, columnCount: Math.max(26, ...rows.map((r) => r.length)), frozen: 0, type: "GRID", meta: new Map(), widths: [], ...over };
}
export const book = (id: string, title: string, grids: Grid[], over: Partial<Book> = {}): Book => ({ id, title, timeZone: "Asia/Qatar", mimeType: SPREADSHEET, grids, ...over });

// ---------- a field mask ----------

type Mask = Map<string, Mask | null>;
/** `a,b(c,d.e)`: names, and what is below each. */
function parseMask(text: string): Mask {
  let i = 0;
  const item = (): [string, Mask | null] => {
    let name = "";
    while (i < text.length && !",().".includes(text[i])) name += text[i++];
    if (!name) throw new Error("bad mask");
    if (text[i] === ".") return i++, [name, new Map([item()])];
    if (text[i] !== "(") return [name, null];
    i++;
    const below = list();
    if (text[i++] !== ")") throw new Error("bad mask");
    return [name, below];
  };
  const list = (): Mask => {
    const m: Mask = new Map();
    for (;;) {
      const [name, below] = item();
      const had = m.get(name);
      m.set(name, had && below ? new Map([...had, ...below]) : below);
      if (text[i] !== ",") return m;
      i++;
    }
  };
  const out = list();
  if (i !== text.length) throw new Error("bad mask");
  return out;
}
function masked(v: unknown, mask: Mask | null): unknown {
  if (!mask || mask.has("*")) return v;
  if (Array.isArray(v)) return v.map((x) => masked(x, mask));
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries([...mask].filter(([k]) => k in v).map(([k, m]) => [k, masked((v as Record<string, unknown>)[k], m)]));
}

// ---------- the stand-in ----------

class Refuse extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const badRange = (r: string) => new Refuse(400, "INVALID_ARGUMENT", `Unable to parse range: ${r}`);
const letters = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

type Area = { grid: Grid; r0: number; r1: number; c0: number; c1: number };

export function fakeGoogle(o: { now?: () => number; on?: (c: Call) => Response | undefined | void | Promise<Response | undefined | void> } = {}) {
  const now = o.now ?? Date.now;
  const books = new Map<string, Book>();
  /** The files the app may open: what was picked, and what it made. */
  const granted = new Set<string>();
  const codes = new Map<string, { redirect: string; challenge: string }>();
  const access = new Map<string, number>();
  const refresh = new Set<string>();
  const calls: Call[] = [];
  const state = { on: o.on, viewOnly: false, made: 0, tokens: 0 };

  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=UTF-8" } });
  const error = (e: Refuse) => answer(e.status, { error: { code: e.status, message: e.message, status: e.code } });

  /**
   * The person's part, on Google's own pages: signs in, picks files and allows, or cancels. Answers where Google sends
   * the browser next. `trigger_onepick` shows the picker; without it there is only the consent.
   */
  function authorize(url: string, choice: { pick?: string[]; cancel?: boolean } = {}): string {
    const u = new URL(url);
    const q = u.searchParams;
    if (u.origin + u.pathname !== AUTHORIZE) throw new Error(`Not Google's sign-in: ${u.origin}${u.pathname}`);
    if (q.get("client_id") !== CLIENT_ID) throw new Error("Error 401: invalid_client");
    if (q.get("response_type") !== "code" || q.get("scope") !== DRIVE_FILE) throw new Error("Error 400: only drive.file is allowed with the picker");
    const picker = q.get("trigger_onepick") === "true";
    if (picker && q.get("prompt") !== "consent") throw new Error("Error 400: the picker needs prompt=consent");
    const back = new URL(q.get("redirect_uri")!);
    if (q.get("state")) back.searchParams.set("state", q.get("state")!);
    back.searchParams.set("iss", "https://accounts.google.com");
    if (choice.cancel) {
      back.searchParams.set("error", "access_denied");
      return back.toString();
    }
    const code = `4/0Test-code-${++state.tokens}`;
    codes.set(code, { redirect: q.get("redirect_uri")!, challenge: q.get("code_challenge_method") === "S256" ? (q.get("code_challenge") ?? "") : "" });
    if (picker && choice.pick?.length) {
      const types = (q.get("mimetypes") ?? "").split(",").filter(Boolean);
      for (const id of choice.pick) if (!types.length || types.includes(books.get(id)?.mimeType ?? "")) granted.add(id);
      back.searchParams.set("picked_file_ids", choice.pick.join(","));
    }
    back.searchParams.set("code", code);
    back.searchParams.set("scope", DRIVE_FILE);
    return back.toString();
  }

  function token(form: URLSearchParams): Response {
    if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) return answer(401, { error: "invalid_client", error_description: "The OAuth client was not found." });
    const issued = () => {
      const t = `ya29.test-access-${++state.tokens}`;
      access.set(t, now() + 3599_000);
      return t;
    };
    if (form.get("grant_type") === "refresh_token") {
      if (!refresh.has(form.get("refresh_token") ?? "")) return answer(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      return answer(200, { access_token: issued(), expires_in: 3599, scope: DRIVE_FILE, token_type: "Bearer" });
    }
    const code = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    const verifier = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (form.get("grant_type") !== "authorization_code" || !code || code.redirect !== form.get("redirect_uri") || (code.challenge && code.challenge !== verifier)) return answer(400, { error: "invalid_grant", error_description: "Bad Request" });
    const r = `1//test-refresh-${++state.tokens}`;
    refresh.add(r);
    return answer(200, { access_token: issued(), expires_in: 3599, refresh_token: r, scope: DRIVE_FILE, token_type: "Bearer" });
  }

  // ---------- Sheets ----------

  /** A range in A1 notation, cut at the end of the grid. */
  function area(b: Book, a1: string): Area {
    const m = /^(?:'((?:[^']|'')+)'|([^'!]+))!(?:([A-Z]+)?(\d+)?)(?::([A-Z]+)?(\d+)?)?$/.exec(a1);
    if (!m) throw badRange(a1);
    const title = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
    const g = b.grids.find((x) => x.title === title);
    if (!g) throw badRange(a1);
    const range = a1.includes(":", a1.lastIndexOf("!"));
    const c0 = m[3] ? letters(m[3]) : 0;
    const r0 = m[4] ? Number(m[4]) - 1 : 0;
    const c1 = range ? (m[5] ? letters(m[5]) + 1 : g.columnCount) : c0 + 1;
    const r1 = range ? (m[6] ? Number(m[6]) : g.rowCount) : r0 + 1;
    if (r0 >= g.rowCount || c0 >= g.columnCount || c1 > g.columnCount) throw new Refuse(400, "INVALID_ARGUMENT", `Range (${a1}) exceeds grid limits. Max rows: ${g.rowCount}, max columns: ${g.columnCount}`);
    return { grid: g, r0, r1, c0, c1 };
  }

  function valuesOf(a: Area, columns: boolean, render: string): unknown[][] {
    const cell = (r: number, c: number) => {
      const x = a.grid.rows[r]?.[c];
      return render === "FORMATTED_VALUE" ? shows(x) : (held(x) ?? "");
    };
    const lines: unknown[][] = [];
    const [outer, inner] = columns ? [[a.c0, a.c1], [a.r0, Math.min(a.r1, a.grid.rows.length)]] : [[a.r0, Math.min(a.r1, a.grid.rows.length)], [a.c0, a.c1]];
    for (let i = outer[0]; i < outer[1]; i++) {
      const line: unknown[] = [];
      for (let j = inner[0]; j < inner[1]; j++) line.push(columns ? cell(j, i) : cell(i, j));
      while (line.length && line[line.length - 1] === "") line.pop();
      lines.push(line);
    }
    while (lines.length && !lines[lines.length - 1].length) lines.pop();
    return lines;
  }

  const effective = (v: Value) => (v === null || v === "" ? undefined : typeof v === "number" ? { numberValue: v } : typeof v === "boolean" ? { boolValue: v } : /^#(N\/A|REF!|VALUE!|DIV\/0!|NAME\?|NUM!|ERROR!)$/.test(v) ? { errorValue: { type: "N_A", message: v } } : { stringValue: v });

  function spreadsheet(b: Book, ranges: string[], gridData: boolean) {
    const areas = ranges.map((r) => area(b, r));
    return {
      spreadsheetId: b.id,
      properties: { title: b.title, locale: "en_US", timeZone: b.timeZone },
      sheets: b.grids
        .filter((g) => !areas.length || areas.some((a) => a.grid === g))
        .map((g, index) => ({
          properties: { sheetId: g.id, title: g.title, index, sheetType: g.type, ...(g.rtl ? { rightToLeft: true } : {}), gridProperties: { rowCount: g.rowCount, columnCount: g.columnCount } },
          ...(gridData
            ? {
                data: (areas.length ? areas.filter((a) => a.grid === g) : [{ grid: g, r0: 0, r1: g.rowCount, c0: 0, c1: g.columnCount }]).map((a) => ({
                  ...(a.r0 ? { startRow: a.r0 } : {}),
                  ...(a.c0 ? { startColumn: a.c0 } : {}),
                  rowData: Array.from({ length: Math.max(0, Math.min(a.r1, g.rows.length) - a.r0) }, (_, i) => ({
                    values: Array.from({ length: a.c1 - a.c0 }, (_, j) => {
                      const x = g.rows[a.r0 + i]?.[a.c0 + j];
                      return blank(x) ? {} : { userEnteredValue: effective(held(x)), effectiveValue: effective(held(x)), formattedValue: shows(x) };
                    }),
                  })),
                })),
              }
            : {}),
        })),
      spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${b.id}/edit`,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function write(g: Grid, r: number, c: number, cell: any, fields: string) {
    if (!fields) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid requests: At least one field must be specified.");
    if (c >= g.columnCount || r >= g.rowCount) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid requests: the cell is past the end of the grid.");
    const names = parseMask(fields);
    if (names.has("userEnteredValue")) {
      const v = cell.userEnteredValue ?? {};
      const kinds = Object.keys(v);
      if (kinds.length > 1) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid value: one kind only.");
      while (g.rows.length <= r) g.rows.push([]);
      const row = g.rows[r];
      while (row.length <= c) row.push(null);
      if ("numberValue" in v) {
        const format = cell.userEnteredFormat?.numberFormat?.type;
        const ms = Math.round(v.numberValue * 86_400_000) + Date.UTC(1899, 11, 30);
        row[c] = format === "DATE_TIME" ? { v: v.numberValue, shown: new Date(ms).toISOString().slice(0, 16).replace("T", " ") } : v.numberValue;
      } else if ("formulaValue" in v) row[c] = { v: 0, shown: `FORMULA ${v.formulaValue}` };
      else row[c] = v.stringValue ?? v.boolValue ?? null;
    }
    const at = `${r},${c}`;
    const m = { ...g.meta.get(at) };
    if (names.has("note")) m.note = cell.note;
    if (names.has("dataValidation")) m.dataValidation = cell.dataValidation;
    if (names.has("userEnteredFormat")) m.userEnteredFormat = cell.userEnteredFormat;
    g.meta.set(at, m);
  }

  /** The requests of one batchUpdate, on a copy: all of them, or none. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function apply(b: Book, requests: any[]): { grids: Grid[]; replies: unknown[] } {
    const grids: Grid[] = b.grids.map((g) => ({ ...g, rows: g.rows.map((r) => [...r]), meta: new Map(g.meta), widths: [...g.widths] }));
    const find = (id: unknown) => {
      const g = grids.find((x) => x.id === (id ?? 0));
      if (!g) throw new Refuse(400, "INVALID_ARGUMENT", `Invalid requests: No grid with id: ${id ?? 0}`);
      if (g.protectedBy) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid requests: You are trying to edit a protected cell or object. Please contact the spreadsheet owner to remove protection if you need to edit.");
      return g;
    };
    const replies: unknown[] = [];
    for (const q of requests) {
      const [kind] = Object.keys(q);
      const x = q[kind];
      if (kind === "appendCells") {
        const g = find(x.sheetId);
        let last = g.rows.length;
        while (last > 0 && !g.rows[last - 1].some((c) => !blank(c))) last--;
        g.rowCount = Math.max(g.rowCount, last + x.rows.length);
        x.rows.forEach((row: any, i: number) => row.values.forEach((c: any, j: number) => write(g, last + i, j, c, x.fields))); // eslint-disable-line @typescript-eslint/no-explicit-any
        replies.push({});
      } else if (kind === "updateCells") {
        const s = x.start ?? { sheetId: x.range?.sheetId, rowIndex: x.range?.startRowIndex, columnIndex: x.range?.startColumnIndex };
        const g = find(s.sheetId);
        x.rows.forEach((row: any, i: number) => row.values.forEach((c: any, j: number) => write(g, (s.rowIndex ?? 0) + i, (s.columnIndex ?? 0) + j, c, x.fields))); // eslint-disable-line @typescript-eslint/no-explicit-any
        replies.push({});
      } else if (kind === "setDataValidation" || kind === "repeatCell") {
        const g = find(x.range.sheetId);
        const rule = kind === "setDataValidation" ? { dataValidation: x.rule } : { userEnteredFormat: x.cell.userEnteredFormat };
        for (let c = x.range.startColumnIndex ?? 0; c < (x.range.endColumnIndex ?? g.columnCount); c++) {
          if (c >= g.columnCount) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid requests: the range is past the end of the grid.");
          // Kept once for the column, under its first row.
          const key = `${x.range.startRowIndex ?? 0},${c}`;
          g.meta.set(key, { ...g.meta.get(key), ...rule });
        }
        replies.push({});
      } else if (kind === "addSheet") {
        const p = x.properties;
        if (grids.some((g) => g.title === p.title)) throw new Refuse(400, "INVALID_ARGUMENT", `Invalid requests[0].addSheet: A sheet with the name "${p.title}" already exists. Please enter another name.`);
        if (p.sheetId !== undefined && grids.some((g) => g.id === p.sheetId)) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid requests[0].addSheet: the sheet id is taken.");
        const g = grid(p.title, [], { ...(p.sheetId !== undefined ? { id: p.sheetId } : {}), columnCount: p.gridProperties?.columnCount ?? 26, rowCount: p.gridProperties?.rowCount ?? 1000, frozen: p.gridProperties?.frozenRowCount ?? 0 });
        grids.push(g);
        replies.push({ addSheet: { properties: { sheetId: g.id, title: g.title } } });
      } else if (kind === "insertDimension") {
        const g = find(x.range.sheetId);
        const [from, n] = [x.range.startIndex, x.range.endIndex - x.range.startIndex];
        if (x.range.dimension !== "COLUMNS" || from >= g.columnCount) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid requests: range.startIndex is past the end of the grid.");
        g.columnCount += n;
        if (g.widths.length > from) g.widths.splice(from, 0, ...Array.from({ length: n }, () => 100));
        for (const r of g.rows) if (r.length > from) r.splice(from, 0, ...Array.from({ length: n }, () => null));
        g.meta = new Map([...g.meta].map(([k, m]) => { const [r, c] = k.split(",").map(Number); return [`${r},${c >= from ? c + n : c}`, m] as const; }));
        replies.push({});
      } else if (kind === "updateDimensionProperties") {
        const g = find(x.range.sheetId);
        if (x.range.dimension !== "COLUMNS" || x.fields !== "pixelSize" || x.range.endIndex > g.columnCount) throw new Refuse(400, "INVALID_ARGUMENT", "Invalid requests: updateDimensionProperties.");
        for (let c = x.range.startIndex; c < x.range.endIndex; c++) g.widths[c] = x.properties.pixelSize;
        replies.push({});
      } else if (kind === "appendDimension") {
        const g = find(x.sheetId);
        if (x.dimension === "COLUMNS") g.columnCount += x.length;
        else g.rowCount += x.length;
        replies.push({});
      } else throw new Refuse(400, "INVALID_ARGUMENT", `Unknown name "${kind}" at 'requests[0]': Cannot find field.`);
    }
    return { grids, replies };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function sheets(method: string, u: URL, body: any): Response {
    const q = u.searchParams;
    const mask = q.get("fields") ? parseMask(q.get("fields")!) : null;
    if (method === "POST" && u.pathname === "/v4/spreadsheets") {
      const b = book(`made-by-the-app-${++state.made}`.padEnd(44, "x"), body.properties?.title ?? "Untitled spreadsheet", [], { timeZone: body.properties?.timeZone ?? "Etc/GMT" });
      b.grids = (body.sheets ?? [{ properties: { sheetId: 0, title: "Sheet1" } }]).map((s: any) => grid(s.properties.title, [], { ...(s.properties.sheetId !== undefined ? { id: s.properties.sheetId } : {}), frozen: s.properties.gridProperties?.frozenRowCount ?? 0, columnCount: s.properties.gridProperties?.columnCount ?? 26 })); // eslint-disable-line @typescript-eslint/no-explicit-any
      books.set(b.id, b);
      granted.add(b.id);
      return answer(200, masked(spreadsheet(b, [], false), mask));
    }
    const m = /^\/v4\/spreadsheets\/([A-Za-z0-9_-]+)(\/values:batchGet|:batchUpdate)?$/.exec(u.pathname);
    const b = m && granted.has(m[1]) ? books.get(m[1]) : undefined;
    if (!m || !b) throw new Refuse(404, "NOT_FOUND", "Requested entity was not found.");
    if (method === "GET" && !m[2]) {
      // "If a field mask is set, the includeGridData parameter is ignored": cells come when the mask names them.
      const data = mask ? Boolean((mask.get("sheets") as Mask | null | undefined)?.has("data")) : q.get("includeGridData") === "true";
      return answer(200, masked(spreadsheet(b, q.getAll("ranges"), data), mask));
    }
    if (method === "GET" && m[2] === "/values:batchGet") {
      const columns = q.get("majorDimension") === "COLUMNS";
      const valueRanges = q.getAll("ranges").map((r) => {
        const values = valuesOf(area(b, r), columns, q.get("valueRenderOption") ?? "FORMATTED_VALUE");
        return { range: r, majorDimension: columns ? "COLUMNS" : "ROWS", ...(values.length ? { values } : {}) };
      });
      return answer(200, masked({ spreadsheetId: b.id, valueRanges }, mask));
    }
    if (method === "POST" && m[2] === ":batchUpdate") {
      if (state.viewOnly) throw new Refuse(403, "PERMISSION_DENIED", "The caller does not have permission");
      if (!Array.isArray(body?.requests) || !body.requests.length) throw new Refuse(400, "INVALID_ARGUMENT", "Must specify at least one request.");
      const { grids, replies } = apply(b, body.requests);
      // The tests hold on to a tab: its new contents go into the object they hold.
      b.grids = grids.map((g) => {
        const had = b.grids.find((x) => x.id === g.id);
        return had ? Object.assign(had, g) : g;
      });
      return answer(200, masked({ spreadsheetId: b.id, replies, ...(body.includeSpreadsheetInResponse ? { updatedSpreadsheet: spreadsheet(b, body.responseRanges ?? [], true) } : {}) }, mask));
    }
    throw new Refuse(404, "NOT_FOUND", "Requested entity was not found.");
  }

  // ---------- Drive ----------

  function drive(method: string, u: URL): Response {
    const m = /^\/drive\/v3\/files\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
    const b = m && granted.has(m[1]) ? books.get(m[1]) : undefined;
    if (method !== "GET" || !b) throw new Refuse(404, "NOT_FOUND", `File not found: ${m?.[1]}.`);
    return answer(200, masked({ kind: "drive#file", id: b.id, name: b.title, mimeType: b.mimeType, trashed: b.trashed === true }, u.searchParams.get("fields") ? parseMask(u.searchParams.get("fields")!) : new Map([["kind", null], ["id", null], ["name", null], ["mimeType", null]])));
  }

  const fetch: FetchLike = async (address, init) => {
    const u = new URL(address);
    const to = u.origin === SHEETS ? "sheets" : u.origin === DRIVE ? "drive" : u.origin + u.pathname === TOKEN ? "token" : null;
    if (!to) throw new TypeError(`The stand-in for Google was asked for another address: ${u.origin}${u.pathname}`);
    const text = init.body as string | undefined;
    const call: Call = { method: init.method, path: decodeURIComponent(u.pathname), query: u.searchParams, body: to === "token" ? Object.fromEntries(new URLSearchParams(text)) : text ? JSON.parse(text) : undefined, token: /^Bearer (.+)$/.exec(init.headers?.authorization ?? "")?.[1] ?? "", to };
    calls.push(call);
    const custom = await state.on?.(call);
    if (custom) return custom;
    if (to === "token") return token(new URLSearchParams(text));
    try {
      if ((access.get(call.token) ?? 0) <= now()) throw new Refuse(401, "UNAUTHENTICATED", "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.");
      return to === "drive" ? drive(init.method, u) : sheets(init.method, u, call.body);
    } catch (e) {
      if (e instanceof Refuse) return error(e);
      if (e instanceof Error && e.message === "bad mask") return error(new Refuse(400, "INVALID_ARGUMENT", "Invalid field mask"));
      throw e;
    }
  };

  return {
    fetch,
    calls,
    books,
    granted,
    access,
    refresh,
    state,
    authorize,
    add: (b: Book) => (books.set(b.id, b), b),
    /** The calls made to the Sheets API, as `GET /values:batchGet` and the like, without the spreadsheet's id. */
    asked: () => calls.filter((c) => c.to === "sheets"),
    /** Every range the adapter read. */
    ranges: () => calls.filter((c) => c.to === "sheets").flatMap((c) => c.query.getAll("ranges")),
  };
}
export type FakeGoogle = ReturnType<typeof fakeGoogle>;
