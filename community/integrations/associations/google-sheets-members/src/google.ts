/**
 * Google, as far as this adapter needs it.
 *
 *   OAuth 2.0 for web servers (https://developers.google.com/identity/protocols/oauth2/web-server), with the file picker
 *   inside the consent screen (https://developers.google.com/workspace/drive/picker/guides/overview-desktop). The one
 *   scope is `drive.file`: the files the person picked, and the ones this app made. Nothing else in their Drive.
 *
 *   Sheets API v4 (https://developers.google.com/workspace/sheets/api/reference/rest):
 *     GET  /v4/spreadsheets/{id}                    title, time zone, tabs; and a few cells, both as shown and as held
 *     GET  /v4/spreadsheets/{id}/values:batchGet    rows or columns, several ranges in one call
 *     POST /v4/spreadsheets                         a new spreadsheet
 *     POST /v4/spreadsheets/{id}:batchUpdate        changes, all of them or none
 *
 *   Drive API v3 (https://developers.google.com/workspace/drive/api/reference/rest/v3/files/get), for one thing the Sheets
 *   API does not say: a spreadsheet in the trash is read and written like any other until it is deleted for good.
 *     GET  /drive/v3/files/{id}?fields=trashed
 *
 * Limits of the Sheets API: 300 reads and 300 writes a minute for the whole app, 60 of each per person; over it a 429
 * (https://developers.google.com/workspace/sheets/api/limits). A batch counts as one.
 */
import { createHash } from "node:crypto";
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";
import type { GoogleApp } from "./config.ts";
import { column, quoted } from "./cells.ts";

export const SCOPE = "https://www.googleapis.com/auth/drive.file";
export const SPREADSHEET = "application/vnd.google-apps.spreadsheet";
/** BizPlug waits 8 seconds for a read and 20 for a request. */
const READ_MS = 3_000;
const WRITE_MS = 8_000;
const GONE = "Google no longer lets BizPlug open this spreadsheet: it was deleted, or access was taken away. Connect the spreadsheet again.";
const IN_TRASH = "The spreadsheet is in the trash in Google Drive: take it out of the trash there, or connect another one.";
const ENDED = "Google no longer accepts this connection. Connect the spreadsheet again.";

/** Google answered and refused (a 4xx): nothing was changed. */
export class SheetsError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Google answered ${status}`);
    this.status = status;
  }
}

type Json = Record<string, unknown>;
const record = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const broken = () => new AdapterError("upstream_unavailable", "Google's answer was not in the documented form; try again shortly.", 5);
const limited = () => new AdapterError("upstream_unavailable", "Google's limit for spreadsheets was reached; try again shortly.", 30);
const silent = () => new AdapterError("upstream_unavailable", "Google did not answer in time; try again shortly.", 5);

async function ask(fetchImpl: FetchLike, url: string, init: { method: string; headers: Record<string, string>; body?: string }, ms: number): Promise<{ status: number; body: unknown }> {
  try {
    // A redirect is never followed: the token must not travel to another address.
    const r = await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(ms) });
    const raw = await r.text();
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    return { status: r.status, body };
  } catch {
    throw silent();
  }
}

// ---------- signing in ----------

export type Access = { token: string; until: number };

/** Where the browser goes to sign in. `pick`: with the file picker, spreadsheets only; else only the consent, to make a new one. */
export function signInUrl(app: GoogleApp, o: { state: string; verifier: string; pick: boolean }): string {
  const u = new URL(app.authorizeUrl);
  const q: Record<string, string> = {
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    response_type: "code",
    scope: SCOPE,
    // A refresh token, on every sign-in: the connection goes on when nobody is there.
    access_type: "offline",
    prompt: "consent",
    state: o.state,
    code_challenge: createHash("sha256").update(o.verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...(o.pick ? { trigger_onepick: "true", mimetypes: SPREADSHEET } : {}),
  };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
}

async function tokens(app: GoogleApp, fetchImpl: FetchLike, now: number, form: Record<string, string>): Promise<{ access: Access; refresh: string; scope: string } | null> {
  const { status, body } = await ask(fetchImpl, app.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...form }).toString() }, READ_MS);
  if (status === 200 && record(body) && text(body.access_token)) {
    const seconds = typeof body.expires_in === "number" ? body.expires_in : 3600;
    return { access: { token: text(body.access_token), until: now + seconds * 1000 }, refresh: text(body.refresh_token), scope: text(body.scope) };
  }
  // The code or the refresh token is over: only a new sign-in helps.
  if (status === 400 && record(body) && body.error === "invalid_grant") return null;
  // Anything else is this adapter's own set-up (invalid_client...) or Google's trouble, not the organization's.
  if (status >= 400 && status < 500) console.error("google-sheets-members: Google's token endpoint refused this adapter:", status, record(body) ? text(body.error).slice(0, 40) : "");
  throw new AdapterError("upstream_unavailable", "Google's sign-in is not answering; try again shortly.", 30);
}

/** The code of a finished sign-in, for its tokens. Null when Google no longer takes the code. */
export const exchange = (app: GoogleApp, fetchImpl: FetchLike, now: number, code: string, verifier: string) => tokens(app, fetchImpl, now, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: app.redirectUri });

/** A new access token. Google keeps the refresh token as it is. */
export async function renew(app: GoogleApp, fetchImpl: FetchLike, now: number, refresh: string): Promise<Access> {
  const t = await tokens(app, fetchImpl, now, { grant_type: "refresh_token", refresh_token: refresh });
  if (!t) throw new AdapterError("unauthorized", ENDED);
  return t.access;
}

// ---------- spreadsheets ----------

export type Info = { title: string; zone: string; tabs: { id: number; title: string; columns: number; rtl: boolean }[] };
/** One cell as the sheet shows it and as it is held. */
export type Shown = { shown: string; value: unknown };
export type At = { tab: string; row: number; col: number };

const heldBy = (v: unknown): unknown => (record(v) ? (v.numberValue ?? v.stringValue ?? v.boolValue ?? null) : null);

export class Sheets {
  private readonly google: Pick<GoogleApp, "sheets" | "drive">;
  private readonly fetchImpl: FetchLike;
  /** The access token to use; called with the one Google just refused, for another. */
  private readonly access: (refused?: string) => Promise<string>;

  constructor(google: Pick<GoogleApp, "sheets" | "drive">, fetchImpl: FetchLike, access: (refused?: string) => Promise<string>) {
    this.google = google;
    this.fetchImpl = fetchImpl;
    this.access = access;
  }

  private async call(method: "GET" | "POST", address: string, query: [string, string][], body?: unknown): Promise<Json> {
    const url = `${address}?${new URLSearchParams(query)}`;
    let refused: string | undefined;
    for (let left = 1; ; left--) {
      const token = await this.access(refused);
      const r = await ask(this.fetchImpl, url, { method, headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, method === "GET" ? READ_MS : WRITE_MS);
      if (r.status === 200) {
        if (!record(r.body)) throw broken();
        return r.body;
      }
      if (r.status === 401) {
        // An access token that ended early: nothing was done, so a write is safe to send again too.
        if (left <= 0) throw new AdapterError("unauthorized", ENDED);
        refused = token;
        continue;
      }
      if (r.status === 429) throw limited();
      if (r.status >= 500 && method === "GET" && left > 0) continue;
      if (r.status < 400 || r.status >= 500) throw new AdapterError("upstream_unavailable", `Google answered ${r.status}; try again shortly.`, 5);
      const error = record(r.body) && record(r.body.error) ? r.body.error : {};
      const reasons = [...list(error.details), ...list(error.errors)].map((d) => (record(d) ? text(d.reason) : ""));
      // Drive says it with a 403 where Sheets has a 429.
      if (reasons.some((x) => /^(userR|r)ateLimitExceeded$/.test(x))) throw limited();
      if (reasons.includes("SERVICE_DISABLED")) {
        console.error(`google-sheets-members: the Google ${address.startsWith(`${this.google.drive}/drive/`) ? "Drive" : "Sheets"} API is not enabled in this adapter's Google Cloud project (README: Deploy)`);
        throw new AdapterError("upstream_unavailable", "This adapter cannot use Google Sheets at the moment.", 300);
      }
      if (r.status === 404 || (r.status === 403 && method === "GET")) throw new AdapterError("unauthorized", GONE);
      throw new SheetsError(r.status);
    }
  }

  private path = (id: string, more = "") => `${this.google.sheets}/v4/spreadsheets/${encodeURIComponent(id)}${more}`;

  /** The title, the time zone and the tabs that are grids (a chart on a tab of its own is none). Not of one in the trash. */
  async info(id: string): Promise<Info> {
    const [r, file] = await Promise.all([
      this.call("GET", this.path(id), [["fields", "properties(title,timeZone),sheets.properties(sheetId,title,sheetType,rightToLeft,gridProperties.columnCount)"]]),
      this.call("GET", `${this.google.drive}/drive/v3/files/${encodeURIComponent(id)}`, [["fields", "trashed"], ["supportsAllDrives", "true"]]),
    ]);
    if (file.trashed === true) throw new AdapterError("upstream_unavailable", IN_TRASH);
    if (!record(r.properties) || !Array.isArray(r.sheets)) throw broken();
    const tabs = r.sheets.flatMap((s) => {
      const p = record(s) && record(s.properties) ? s.properties : null;
      // A first tab's id is 0, and a 0 may be left out of an answer.
      return p && (p.sheetType ?? "GRID") === "GRID" && text(p.title) ? [{ id: Number(p.sheetId ?? 0), title: text(p.title), columns: record(p.gridProperties) ? Number(p.gridProperties.columnCount ?? 0) : 0, rtl: p.rightToLeft === true }] : [];
    });
    return { title: text(r.properties.title), zone: text(r.properties.timeZone), tabs };
  }

  private async values(id: string, ranges: string[], query: [string, string][]): Promise<unknown[][][]> {
    if (!ranges.length) return [];
    const r = await this.call("GET", this.path(id, "/values:batchGet"), [...ranges.map((x): [string, string] => ["ranges", x]), ...query, ["fields", "valueRanges.values"]]);
    const got = list(r.valueRanges);
    // "The order of the ValueRanges is the same as the order of the requested ranges." An empty one has no values.
    if (got.length !== ranges.length) throw broken();
    return got.map((x) => list(record(x) ? x.values : null).map(list));
  }

  /** Row 1 of each tab, as shown. */
  async headings(id: string, titles: string[]): Promise<string[][]> {
    return (await this.values(id, titles.map((t) => `${quoted(t)}!1:1`), [["valueRenderOption", "FORMATTED_VALUE"]])).map((rows) => list(rows[0]).map((v) => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v))));
  }

  /** Whole columns, heading included, in the order asked, all as they are at one moment. As held, or `shown`. */
  async columns(id: string, wanted: { tab: string; name: string }[], shown = false): Promise<unknown[][]> {
    const ranges = wanted.map((w) => `${quoted(w.tab)}!${w.name}1:${w.name}`);
    return (await this.values(id, ranges, [["majorDimension", "COLUMNS"], ["valueRenderOption", shown ? "FORMATTED_VALUE" : "UNFORMATTED_VALUE"], ["dateTimeRenderOption", "SERIAL_NUMBER"]])).map((columns) => list(columns[0]));
  }

  /** A few cells and the headings above them, both as shown and as held, all as they are at one moment. */
  async cells(id: string, tab: string, names: string[], row: number): Promise<{ headings: string[]; cells: Shown[] }> {
    const ranges = [`${quoted(tab)}!1:1`, ...names.map((n) => `${quoted(tab)}!${n}${row + 1}`)];
    const r = await this.call("GET", this.path(id), [...ranges.map((x): [string, string] => ["ranges", x]), ["fields", "sheets.data.rowData.values(formattedValue,effectiveValue)"]]);
    const [headings, ...cells] = gridOf(r, ranges.length);
    return { headings: headings.map((c) => c.shown), cells: cells.map((c) => c[0] ?? { shown: "", value: null }) };
  }

  /** A new spreadsheet: its id. */
  async create(body: unknown): Promise<string> {
    const id = text((await this.call("POST", `${this.google.sheets}/v4/spreadsheets`, [["fields", "spreadsheetId"]], body)).spreadsheetId);
    if (!id) throw broken();
    return id;
  }

  /** Changes, all of them or none. With `then`, what one cell holds after them, read in the same step. */
  async update(id: string, requests: unknown[], then?: { tab: string; col: number; row: number }): Promise<unknown> {
    const more = then ? { includeSpreadsheetInResponse: true, responseIncludeGridData: true, responseRanges: [`${quoted(then.tab)}!${column(then.col)}${then.row + 1}`] } : {};
    const r = await this.call("POST", this.path(id, ":batchUpdate"), [["fields", then ? "updatedSpreadsheet.sheets.data.rowData.values(formattedValue,effectiveValue)" : "spreadsheetId"]], { requests, ...more });
    return then ? gridOf(record(r.updatedSpreadsheet) ? r.updatedSpreadsheet : {}, 1)[0][0]?.value : undefined;
  }
}

/** The first row of each range asked for in one tab: one GridData for each, in that order. */
function gridOf(r: Json, ranges: number): Shown[][] {
  const sheet = list(r.sheets)[0];
  const data = list(record(sheet) ? sheet.data : null);
  if (data.length !== ranges) throw broken();
  return data.map((d) => {
    const row = list(record(d) ? d.rowData : null)[0];
    return list(record(row) ? row.values : null).map((c) => (record(c) ? { shown: text(c.formattedValue), value: heldBy(c.effectiveValue) } : { shown: "", value: null }));
  });
}
