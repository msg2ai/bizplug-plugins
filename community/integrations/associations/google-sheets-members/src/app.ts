/**
 * The track/1 adapter for Google Sheets (DRAFT contract: ../../../kit/contracts/track-1.md), over the Sheets API v4.
 *
 * Many small organizations keep their members in a spreadsheet and will go on doing so. This adapter reads that
 * spreadsheet as it is: a tab is known by its id, a column by its heading in row 1 (convention.ts), and people may
 * sort, drag, insert and rename while it is being read (sheet.ts).
 *
 *   connect       redirect (stay/1 §10): Google's sign-in with the file picker in it, access to the picked spreadsheet
 *                 only (`drive.file`), a page that shows what was found and what will be public, then the connection
 *   organization  name, website and currency as given at connect, the spreadsheet's time zone, the Levels tab
 *   directory     members whose "List in directory" box is ticked and whose membership is running; only the columns
 *                 marked as published are read for it
 *   events        rows of the Events tab ticked as Public, until they are over
 *   lookup        Member number and Email: the state, the level and the renewal date, nothing else. All the member
 *                 numbers are read to find the row, then five cells of that row. Every miss is the same answer after
 *                 the same questions to Google
 *   request       one new row in the Requests tab per BizPlug request id, everything a person typed as literal text
 *   state         the row's Status, found by its Request ID wherever it was sorted to; withdraw writes that one cell
 *
 * What it keeps: nothing of the spreadsheet beyond five minutes in memory. The refresh token is sealed in the
 * connection token; an access token (an hour) is sealed in the store.
 */
import {
  AdapterError,
  DIRECTORY_MAX_PAGE,
  DIRECTORY_PAGE,
  NOT_FOUND,
  bad,
  cap,
  createKit,
  createTrackApp,
  json,
  lookupLimits,
  placeOnce,
  readDirectoryQuery,
  readLookup,
  readTrackRequest,
  requestKey,
  sameText,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
  type TrackRequest,
} from "../../../kit/src/index.ts";
import { dateOf, numberKey, serialNow, textOf, today } from "./cells.ts";
import { loadConfig } from "./config.ts";
import { createConnect } from "./connect.ts";
import { KINDS, fieldsOf, requestState, requiredBy, unpack, wordKey, type FieldKey, type Kind, type Mapping, type Packed } from "./convention.ts";
import { Sheets, SheetsError, renew, type Access } from "./google.ts";
import { DIRECTORY, EVENTS, LEVELS, categoryId, eventsOf, levelsOf, listingsOf, stateOf, type Event, type Level, type Listing } from "./records.ts";
import { Moved, need, place, readColumns, readLayout, readRow, trouble, type Layout } from "./sheet.ts";

/** A connection, as its token carries it: sealed inside the connection token BizPlug holds, and kept nowhere else. */
export type Connection = {
  /** The refresh token of the person who connected: opens this one spreadsheet (drive.file). Google does not rotate it. */
  refresh: string;
  sheet: string;
  name: string;
  website?: string;
  currency?: string;
  map: Packed;
  /** What the organization said its own status words mean. */
  words?: Record<string, string>;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const MAX_KEPT = 1_000;
const KEEP_MS = 5 * 60_000;
/** A level or an event a request is about is looked at again when it was read longer ago than this. */
const FRESH_MS = 60_000;
/** While a column is missing the spreadsheet is looked at again this often: somebody is probably putting it back. */
const MENDED_MS = 15_000;

/** Kept in memory for a while, by connection; however many ask at one moment, it is read once. */
function memory<V>(now: () => number) {
  const kept = new Map<string, { at: number; value: V }>();
  const going = new Map<string, Promise<V>>();
  return {
    async get(id: string, read: () => Promise<V>, maxAge = KEEP_MS): Promise<V> {
      const hit = kept.get(id);
      if (hit && now() - hit.at < maxAge && now() >= hit.at) return hit.value;
      const same = going.get(id);
      if (same) return same;
      const work = read()
        .then((value) => {
          kept.delete(id);
          if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
          // Dropped while it was being read (disconnected): answered, not kept.
          if (going.get(id) === work) kept.set(id, { at: now(), value });
          return value;
        })
        .finally(() => going.get(id) === work && going.delete(id));
      going.set(id, work);
      return work;
    },
    drop: (id: string) => {
      kept.delete(id);
      going.delete(id);
    },
  };
}

/** What everything but the directory answers from: the Levels and Events tabs, and which parts work at the moment. */
type Front = { zone: string; levels: Level[]; events: Event[]; directory: boolean; noEvents: string | null; noRequests: string | null; broken: boolean };

export function createGoogleSheets(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const { now } = kit;
  const limits = lookupLimits(kit.store, now);

  // ---------- access ----------

  const access = memory<Access>(now);
  const good = (a: Access | null, refused?: string): a is Access => Boolean(a) && a!.token !== refused && a!.until - now() > 60_000;
  const keepAccess = (id: string, a: Access) => kit.secrets.set(`access:${id}`, JSON.stringify(a), Math.max(1, a.until - now()));
  /** An access token for a connection: one renewal at a time, however many calls wait for it. */
  async function accessOf(conn: Connected, refused?: string): Promise<string> {
    const get = (maxAge: number) =>
      access.get(
        conn.id,
        async () => {
          const kept = JSON.parse((await kit.secrets.get(`access:${conn.id}`)) ?? "null") as Access | null;
          if (good(kept, refused)) return kept;
          const fresh = await renew(cfg.google, kit.fetch, now(), conn.refresh);
          // Disconnected meanwhile: used for this answer, but not kept.
          if (!(await kit.revoked(conn.id, { fresh: true }))) await keepAccess(conn.id, fresh);
          return fresh;
        },
        maxAge,
      );
    const a = await get(3600_000);
    return good(a, refused) ? a.token : (await get(0)).token;
  }
  const sheetsOf = (conn: Connected) => new Sheets(cfg.google, kit.fetch, (refused) => accessOf(conn, refused));

  // ---------- the spreadsheet ----------

  const layouts = memory<Layout>(now);
  /** Something a part of this connection cannot do without is missing. */
  const broken = (map: Mapping, layout: Layout) => trouble(map, layout, Object.values(requiredBy(map)).flatMap((keys) => keys ?? [])) !== null;
  /** `work` on the layout as it is; again on a fresh one when somebody edited the spreadsheet in between. */
  async function steady<T>(conn: Connected, work: (map: Mapping, layout: Layout, sheets: Sheets) => Promise<T>, fresh = false): Promise<T> {
    const map = unpack(conn.map);
    const sheets = sheetsOf(conn);
    for (let i = 0; i < 3; i++) {
      try {
        const read = (maxAge: number) => layouts.get(conn.id, () => readLayout(sheets, conn.sheet, Object.values(map.tabs)), maxAge);
        let layout = await read(fresh || i > 0 ? 0 : KEEP_MS);
        if (broken(map, layout)) layout = await read(MENDED_MS);
        return await work(map, layout, sheets);
      } catch (e) {
        if (!(e instanceof Moved)) throw e;
      }
    }
    throw new AdapterError("upstream_unavailable", "The spreadsheet is being edited; try again shortly.", 5);
  }
  const wordsOf = (conn: Connected) => conn.words ?? {};
  /** The columns a membership's state is told from. */
  const stateKeys = (map: Mapping): FieldKey[] => (map.heads.status ? ["status"] : ["renewal_due"]);

  const fronts = memory<Front>(now);
  const readFront = (conn: Connected, maxAge: number) =>
    fronts.get(
      conn.id,
      () =>
        steady(conn, async (map, layout, sheets) => {
          const on = requiredBy(map);
          const wrong = (keys: FieldKey[] | null, none: string) => (keys ? trouble(map, layout, keys) : none);
          const noEvents = wrong(on.events, "This organization publishes no events.");
          const levels = on.levels !== null && !wrong(on.levels, "");
          const c = await readColumns(sheets, conn.sheet, map, layout, [...(levels ? LEVELS : []), ...(noEvents ? [] : EVENTS)]);
          return {
            zone: layout.zone,
            broken: broken(map, layout),
            levels: levels ? levelsOf(c, conn.id) : [],
            events: noEvents ? [] : eventsOf(c, conn.id),
            directory: !wrong(on.directory, "off"),
            noEvents,
            noRequests: wrong(on.requests, "This organization takes no requests through BizPlug yet."),
          };
        }),
      maxAge,
    );
  async function front(conn: Connected, maxAge = KEEP_MS): Promise<Front> {
    const f = await readFront(conn, maxAge);
    return f.broken ? readFront(conn, MENDED_MS) : f;
  }
  const upcoming = (f: Front) => f.events.filter((e) => e.until > now());

  const directories = memory<Listing[]>(now);
  const listings = (conn: Connected) =>
    directories.get(conn.id, () =>
      steady(conn, async (map, layout, sheets) => {
        need(map, layout, requiredBy(map).directory!);
        const c = await readColumns(sheets, conn.sheet, map, layout, [...DIRECTORY, ...stateKeys(map)]);
        return listingsOf(c, { words: wordsOf(conn), today: today(now(), layout.zone), id: (name, nth) => `m_${kit.secrets.name("member", conn.id, name, String(nth)).slice(0, 22)}` });
      }),
    );

  const labelOf = (conn: Connection) => {
    const on = requiredBy(unpack(conn.map));
    const parts = [on.directory && "directory", on.events && "events", on.requests && "requests"].filter(Boolean).join(", ");
    return cap(`Google Sheets: ${conn.name}${parts ? ` (${parts})` : ""}`, 120);
  };

  // ---------- track/1: reads ----------

  async function status(conn: Connected) {
    // Read now, whatever is remembered: this is what the organization's Test button asks.
    await steady(conn, async (map, layout) => need(map, layout, Object.values(requiredBy(map)).flatMap((keys) => keys ?? [])), true);
    return json(200, { ok: true, label: labelOf(conn), billing: { state: "free" } });
  }

  function kindsOf(f: Front): Kind[] {
    if (f.noRequests) return [];
    return [...(f.levels.some((l) => l.open) ? (["membership_application"] as const) : []), "enquiry", ...(upcoming(f).some((e) => e.open) ? (["event_seat"] as const) : [])];
  }

  async function organization(conn: Connected) {
    const f = await front(conn);
    const currency = conn.currency ?? null;
    return json(200, {
      name: conn.name,
      website: conn.website ?? null,
      timezone: f.zone || null,
      currency,
      levels: f.levels.map((l) => {
        // Dues only in the currency the organization named, and only when exact in its minor units: never rounded.
        const amount = currency && typeof l.dues === "number" ? toMinor(l.dues, currency) : null;
        return { id: l.id, name: l.name, ...(l.description ? { description: l.description } : {}), dues: amount === null ? null : { amount, currency, period: l.period ?? null }, open_to_applications: l.open };
      }),
      request_kinds: kindsOf(f).map((id) => ({ id, label: KINDS[id], needs_level: id === "membership_application", ...(id === "event_seat" ? { needs_reference: true, reference_label: "Event", reference_from: "events" } : {}) })),
      lookup: { reference_label: cap(unpack(conn.map).heads.number ?? "Member number", 80), verifiers: ["email"] },
      directory: f.directory,
      events: !f.noEvents,
      payments: "The organization invoices dues itself; nothing is paid through BizPlug.",
    });
  }

  const words = (s: string | undefined) => (s ?? "").normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
  async function directory(conn: Connected, url: URL) {
    const q = readDirectoryQuery(url);
    if (!requiredBy(unpack(conn.map)).directory) return json(404, { error: { code: "not_found", message: "This organization publishes no directory." } });
    const all = await listings(conn);
    const categories = new Map<string, { id: string; label: string; count: number }>();
    for (const l of all) {
      if (!l.category) continue;
      const id = categoryId(l.category);
      const c = categories.get(id);
      if (c) c.count++;
      else categories.set(id, { id, label: l.category, count: 1 });
    }
    // Every word asked for begins a word of the listing; "designers" finds "designer" too.
    const asked = words(q.q);
    const has = (l: Listing, w: string) => [l.name, l.category, l.description].some((text) => words(text).some((x) => x.startsWith(w) || (w.length > 3 && x.startsWith(w.replace(/s$/, "")))));
    const hits = all.filter((l) => (!q.category || (l.category && categoryId(l.category) === q.category)) && asked.every((w) => has(l, w)));
    return json(200, { total: hits.length, page: q.page, pages: Math.min(DIRECTORY_MAX_PAGE, Math.max(1, Math.ceil(hits.length / DIRECTORY_PAGE))), categories: [...categories.values()], listings: hits.slice((q.page - 1) * DIRECTORY_PAGE, q.page * DIRECTORY_PAGE) });
  }

  async function events(conn: Connected) {
    if (!requiredBy(unpack(conn.map)).events) return json(404, { error: { code: "not_found", message: "This organization publishes no events." } });
    const f = await front(conn);
    if (f.noEvents) throw new AdapterError("upstream_unavailable", f.noEvents);
    return json(200, { events: upcoming(f).slice(0, 10).map((e) => ({ id: e.id, name: e.name, start: e.start, ...(e.end ? { end: e.end } : {}), ...(e.location ? { location: e.location } : {}), registration_open: e.open })) });
  }

  // ---------- track/1: look-ups ----------

  async function lookup(conn: Connected, body: Record<string, unknown>) {
    const { reference, verifier } = readLookup(body, ["email"]);
    // Counted first, whatever follows: the limit says nothing about whether the number exists.
    if (!(await limits.allow(conn, reference))) return json(200, NOT_FOUND);
    const wanted = numberKey(reference);
    return steady(conn, async (map, layout, sheets) => {
      need(map, layout, requiredBy(map).lookup);
      const numbers = await readColumns(sheets, conn.sheet, map, layout, ["number"], true);
      const rows: number[] = [];
      for (let row = 1; row < numbers.rows; row++) if (numberKey(String(numbers.at("number", row) ?? "")) === wanted) rows.push(row);
      // One member with that number. Otherwise row 0, the headings, is read in its place: Google is asked the same
      // either way, so how long the answer takes does not tell whether a number exists.
      const row = rows.length === 1 ? rows[0] : 0;
      const keys = (["number", "email", "status", "level", "renewal_due"] as FieldKey[]).filter((k) => place(map, layout, k));
      const cell = await readRow(sheets, conn.sheet, map, layout, keys, row);
      // Sorted since the numbers were read: this is somebody else's row.
      if (row && numberKey(cell("number").shown) !== wanted) throw new Moved();
      if (!row || !sameText(verifier.email, textOf(cell("email").value, 200))) return json(200, NOT_FOUND);
      const state = stateOf(cell("status").value, cell("renewal_due").value, { byStatus: Boolean(map.heads.status), words: wordsOf(conn), today: today(now(), layout.zone) });
      const level = state === "none" ? "" : textOf(cell("level").value, 120);
      const due = state === "none" ? undefined : dateOf(cell("renewal_due").value);
      return json(200, { found: true, kind: "membership", reference, state, ...(level ? { level } : {}), ...(due ? { renewal_due: due } : {}) });
    });
  }

  // ---------- track/1: requests ----------

  /** Google refused a change: nothing was written. */
  const refusedWrite = (e: unknown, tab: string) => (e instanceof SheetsError ? new AdapterError("unavailable", `Google did not let BizPlug write to the "${cap(tab, 60)}" tab: whoever connected the spreadsheet must be able to edit it, and the tab must not be protected.`) : e);

  /** What the request is about, checked against what is open now. */
  function aboutOf(f: Front, r: TrackRequest): { level?: string; reference?: string } {
    if (r.kind === "membership_application") {
      const level = f.levels.find((l) => l.id === r.level && l.open);
      if (!level) throw bad("level must be one of /v1/organization's levels that are open to applications.");
      return { level: level.name, reference: r.reference };
    }
    if (r.kind !== "event_seat") return { reference: r.reference };
    const asked = r.reference ?? "";
    const named = upcoming(f).filter((e) => e.id === asked || wordKey(e.name) === wordKey(asked));
    if (named.length !== 1) throw bad("reference must be the id of one of /v1/events' events, or its exact name.");
    if (!named[0].open) throw new AdapterError("unavailable", "This event is not taking registrations.");
    return { reference: `${named[0].name}, ${named[0].start.slice(0, 16).replace("T", " ")}` };
  }

  async function submit(conn: Connected, body: Record<string, unknown>) {
    const f = await front(conn, FRESH_MS);
    if (f.noRequests) throw new AdapterError("unavailable", f.noRequests);
    const r = readTrackRequest(body, kindsOf(f));
    const about = aboutOf(f, r);
    const key = requestKey(conn, r.request_id);
    const answer = await placeOnce(kit.store, {
      key,
      method: r.method,
      expired: false,
      name: cfg.name,
      work: () =>
        steady(
          conn,
          async (map, layout, sheets) => {
            need(map, layout, requiredBy(map).requests!);
            const tab = place(map, layout, "request_id")!.tab;
            // A row an earlier try wrote (its answer lost on the way) is found by its Request ID, not written twice.
            const ids = await readColumns(sheets, conn.sheet, map, layout, ["request_id"]);
            for (let row = 1; row < ids.rows; row++) if (ids.at("request_id", row) === key) return { state: "received", id: kit.refs.mint(conn, "request", [key]) };
            const values: Partial<Record<FieldKey, string>> = {
              request_id: key,
              request_status: "Received",
              request_kind: KINDS[r.kind as Kind],
              request_name: r.customer.name,
              request_email: r.customer.email,
              request_phone: r.customer.phone,
              request_level: about.level,
              request_topic: r.topic,
              request_reference: about.reference,
            };
            // What has no column of its own is added to the message: nothing the person gave is lost.
            const loose = (["request_phone", "request_level", "request_topic", "request_reference"] as FieldKey[]).filter((k) => values[k] && !place(map, layout, k));
            values.request_message = [r.message, loose.map((k) => `${fieldsOf("requests").find((x) => x.key === k)!.name}: ${values[k]}`).join("\n")].filter(Boolean).join("\n\n");
            const cells: Record<string, unknown>[] = [];
            const write = (key: FieldKey, cell: Record<string, unknown>) => {
              const at = place(map, layout, key)?.col;
              if (at === undefined) return;
              while (cells.length <= at) cells.push({});
              cells[at] = cell;
            };
            // stringValue is taken as it is: "=IMPORTXML(...)" stays a text, "+974..." stays a phone number.
            for (const [k, v] of Object.entries(values)) if (v) write(k as FieldKey, { userEnteredValue: { stringValue: v } });
            write("request_received", { userEnteredValue: { numberValue: serialNow(now(), layout.zone) }, userEnteredFormat: { numberFormat: { type: "DATE_TIME", pattern: "yyyy-mm-dd hh:mm" } } });
            const fields = place(map, layout, "request_received") ? "userEnteredValue,userEnteredFormat.numberFormat" : "userEnteredValue";
            await sheets.update(conn.sheet, [{ appendCells: { sheetId: tab.id, rows: [{ values: cells }], fields } }]).catch((e) => Promise.reject(refusedWrite(e, tab.title)));
            return { state: "received", id: kit.refs.mint(conn, "request", [key]) };
          },
          true,
        ),
    });
    return json(200, { ...answer, kind: r.kind });
  }

  /** The key a request id stands for: only this connection's own. */
  function keyOf(conn: Connected, id: string): string {
    const parts = kit.refs.open(conn, "request", id);
    if (parts?.length !== 1 || !requiredBy(unpack(conn.map)).requests) throw new AdapterError("not_found", "No such request on this connection.");
    return parts[0];
  }
  async function requestRows(conn: Connected, map: Mapping, layout: Layout, sheets: Sheets) {
    need(map, layout, ["request_id", "request_status"]);
    const c = await readColumns(sheets, conn.sheet, map, layout, ["request_id", "request_status"]);
    return Array.from({ length: Math.max(0, c.rows - 1) }, (_, i) => ({ row: i + 1, id: c.at("request_id", i + 1), status: c.at("request_status", i + 1) }));
  }

  async function requestStateOf(conn: Connected, id: string) {
    const key = keyOf(conn, id);
    const row = await steady(conn, async (map, layout, sheets) => (await requestRows(conn, map, layout, sheets)).find((r) => r.id === key));
    // A row the organization deleted is a closed request.
    return json(200, { id, state: row ? requestState(textOf(row.status, 60)) : "closed" });
  }

  /**
   * One cell, in a sheet people are sorting: the row's Request ID comes back in the same step as the write. When it is
   * not ours, somebody sorted in between: that row gets back the Status it had, and ours is looked for again.
   */
  async function withdraw(conn: Connected, id: string) {
    const key = keyOf(conn, id);
    for (let i = 0; i < 3; i++) {
      const done = await steady(
        conn,
        async (map, layout, sheets) => {
          const rows = await requestRows(conn, map, layout, sheets);
          const mine = rows.find((r) => r.id === key);
          if (!mine) throw new AdapterError("unavailable", "This request is no longer open; contact the organization.");
          const state = requestState(textOf(mine.status, 60));
          if (state === "withdrawn") return true;
          if (state !== "received" && state !== "under_review") throw new AdapterError("unavailable", "This request has already been decided; contact the organization.");
          const { tab, col } = place(map, layout, "request_status")!;
          const ids = place(map, layout, "request_id")!.col;
          const write = (value: unknown) => [{ updateCells: { start: { sheetId: tab.id, rowIndex: mine.row, columnIndex: col }, rows: [{ values: [value === null || value === "" ? {} : { userEnteredValue: typeof value === "number" ? { numberValue: value } : typeof value === "boolean" ? { boolValue: value } : { stringValue: String(value) } }] }], fields: "userEnteredValue" } }];
          const after = await sheets.update(conn.sheet, write("Withdrawn"), { tab: tab.title, col: ids, row: mine.row }).catch((e) => Promise.reject(refusedWrite(e, tab.title)));
          if (after === key) return true;
          await sheets.update(conn.sheet, write(rows.find((r) => r.id === after)?.status ?? null)).catch((e) => Promise.reject(refusedWrite(e, tab.title)));
          return false;
        },
        true,
      );
      if (done) return json(200, { state: "withdrawn" });
    }
    throw new AdapterError("upstream_unavailable", "The spreadsheet is being edited; try again shortly.", 5);
  }

  const { pages, connectToken } = createConnect({ cfg, kit, labelOf, keepAccess });
  const handle = createTrackApp<Connection>(kit, {
    connectToken,
    pages,
    disconnected: async (conn) => {
      for (const m of [layouts, fronts, directories, access]) m.drop(conn.id);
      // Google is not told: its revoke ends every sign-in of this person with this app, the organization's new
      // connection included when it connects again. What is left opens nothing without the token BizPlug just forgot.
      await kit.store.delete(`access:${conn.id}`);
    },
    status,
    organization,
    directory,
    events,
    lookup,
    submit,
    requestState: requestStateOf,
    withdraw,
  });
  const notes = [cfg.google.clientId ? `OAuth redirect ${cfg.google.redirectUri}` : "no GOOGLE_CLIENT_ID: a spreadsheet cannot be connected until there is one (README: Deploy)"];
  return { handle, cfg, kit, notes, contract: "track/1" };
}

/** The adapter as a server runs it, alone or beside others (../../../kit/src/server.ts). */
export const googleSheets: AdapterModule = { id: "google-sheets-members", needs: { env: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] }, create: (env, deps) => createGoogleSheets(env, deps) };
