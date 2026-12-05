/**
 * The track/1 adapter for Airtable (DRAFT contract: ../../kit/contracts/track-1.md), over Airtable's Web API.
 *
 * Airtable has no idea of members: an organization keeps them in a base, in tables and fields named by a convention
 * (convention.ts; README: The base), and the adapter reads only what that convention names.
 *
 *   connect       a personal access token, a base id and the tables' names, checked with GET /v0/meta/bases and the
 *                 base's schema; the mapping (table ids, field names) is sealed with the token. Nothing is stored.
 *   organization  the organization's name (given at connect, else the base's), website and currency as given, the
 *                 Levels table's rows with their dues in minor units, what can be asked for.
 *   directory     Members whose "List in directory" checkbox is ticked and whose Status is Active (or a renewal
 *                 pending), with only the directory fields (Company, Category, About, Website, Public email, Public
 *                 phone): nothing else of a member is even asked for. Kept 10 minutes in memory.
 *   lookup        reference = Member number, verifier = Email: Status, Level and Renewal due, nothing else. Every
 *                 miss is the same NOT_FOUND, and the kit's lookup limits are counted before Airtable is asked.
 *   request       a new row in Requests (Kind, Status "Received", Level, Name, Email, Phone, Topic, Message, Reference,
 *                 Request ID); the Members table is never read nor written for it. One BizPlug request id makes one row.
 *   status        the row's Status; withdraw: Status "Withdrawn" while it is Received or under review.
 */
import { AdapterError, bad } from "../../../kit/src/index.ts";
import { cap, json, plain } from "../../../kit/src/index.ts";
import { createKit, type Conn } from "../../../kit/src/index.ts";
import { DIRECTORY_PAGE, NOT_FOUND, createTrackApp, lookupLimits, readDirectoryQuery, readLookup, readTrackRequest, requestKey, sameText } from "../../../kit/src/index.ts";
import { placeOnce } from "../../../kit/src/index.ts";
import { publicHttps } from "../../../kit/src/index.ts";
import { toMinor } from "../../../kit/src/index.ts";
import { type AdapterModule } from "../../../kit/src/index.ts";
import { type Env } from "../../../kit/src/index.ts";
import { type FetchLike } from "../../../kit/src/index.ts";
import { type Kv } from "../../../kit/src/index.ts";
import { AirtableClient, AtError, type AtRecord } from "./airtable.ts";
import { loadConfig } from "./config.ts";
import { KIND_LABEL, LISTED, STATUS_LABEL, TABLES, asText, dateOf, literal, membershipState, readOverrides, requestState, resolve, textOf, websiteOf, type FieldKey, type Mapping } from "./convention.ts";

export type Connection = {
  /** The organization's personal access token. */
  token: string;
  baseId: string;
  name: string;
  website?: string;
  currency?: string;
  map: Mapping;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

type Level = { id: string; name: string; description?: string; dues?: unknown; period?: string; open: boolean };
type Listing = { id: string; name: string; category?: string; description?: string; website?: string; email?: string; phone?: string };

const CACHE_MS = 10 * 60_000;
const MAX_CACHED = 500;
/** The directory reads at most this many pages of 100 members (Airtable allows 5 calls a second per base). */
const DIRECTORY_PAGES = 5;
const KINDS = { application: "membership_application", enquiry: "enquiry" } as const;

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "other";
const words = (s: string | undefined) => (s ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

function cache<V>() {
  const m = new Map<string, { at: number; v: V }>();
  return {
    get: (k: string, now: number) => {
      const hit = m.get(k);
      return hit && now - hit.at < CACHE_MS && now >= hit.at ? hit.v : undefined;
    },
    set: (k: string, v: V, now: number) => {
      m.delete(k);
      if (m.size >= MAX_CACHED) m.delete(m.keys().next().value!);
      m.set(k, { at: now, v });
    },
    drop: (k: string) => void m.delete(k),
  };
}

export function createAirtable(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const { now } = kit;
  const limits = lookupLimits(kit.store, now);
  const clientFor = (token: string) => new AirtableClient(cfg.api, token, kit.fetch);
  const client = (conn: Connected) => clientFor(conn.token);
  const levelCache = cache<Level[]>();
  const dirCache = cache<Listing[]>();
  const upstream = (e: unknown) => (e instanceof AtError ? new AdapterError("upstream_unavailable", `Airtable refused the request (${e.status} ${cap(e.type, 60)}): check the base and its fields.`) : e);
  /** The fields of `keys` that the mapping found, by key. */
  const named = (conn: Connected, keys: FieldKey[]) => keys.map((k) => conn.map.fields[k]).filter((x): x is string => Boolean(x));
  const cell = (conn: Connected, r: AtRecord, k: FieldKey) => (conn.map.fields[k] ? r.fields[conn.map.fields[k]!] : undefined);

  async function levels(conn: Connected): Promise<Level[]> {
    if (!conn.map.levels) return [];
    const hit = levelCache.get(conn.id, now());
    if (hit) return hit;
    const rows = await client(conn).list(conn.baseId, conn.map.levels, { fields: named(conn, ["level_name", "level_description", "level_dues", "level_period", "level_open"]) }).catch((e) => Promise.reject(upstream(e)));
    const out: Level[] = [];
    for (const r of rows) {
      const name = textOf(cell(conn, r, "level_name"), 120);
      if (!name || !/^[A-Za-z0-9._:-]{1,64}$/.test(r.id)) continue;
      const description = plain(textOf(cell(conn, r, "level_description"), 500), 500);
      const period = textOf(cell(conn, r, "level_period"), 40);
      out.push({ id: r.id, name, ...(description ? { description } : {}), dues: cell(conn, r, "level_dues"), ...(period ? { period } : {}), open: cell(conn, r, "level_open") === true });
    }
    levelCache.set(conn.id, out, now());
    return out;
  }

  /** What can be asked for: requests only with a Requests table; an application only while a level takes them. */
  const kindsOf = (conn: Connected, ls: Level[]) => (conn.map.requests ? [...(ls.some((l) => l.open) ? [KINDS.application] : []), KINDS.enquiry] : []);
  const labelOf = (conn: Connection) => cap(`Airtable: ${conn.name}${conn.map.fields.listed ? " (directory on)" : ""}`, 120);

  // ---------- connect ----------

  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const token = text(f, "token");
    if (!token || token.length > 512 || /[^\x21-\x7e]/.test(token)) throw bad("An Airtable personal access token is required.");
    const baseId = text(f, "base_id");
    if (!/^app[A-Za-z0-9]{14}$/.test(baseId)) throw bad("base_id must be the base's id: app followed by 14 letters and digits (in the base's address, airtable.com/app.../...).");
    const website = text(f, "website");
    if (website && !publicHttps(website, 300)) throw bad("website must be an https address.");
    const currency = text(f, "currency").toUpperCase();
    if (currency && !/^[A-Z]{3}$/.test(currency)) throw bad("currency must be a three-letter code such as QAR, EUR or USD.");
    const overrides = readOverrides(text(f, "field_names"));
    const c = clientFor(token);
    let baseName: string | null;
    let tables;
    try {
      baseName = await c.baseName(baseId);
      if (baseName === null) throw bad("This token cannot open that base: add the base to the token's access (airtable.com/create/tokens).");
      tables = await c.tables(baseId);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Airtable refused this personal access token.");
      if (e instanceof AtError) throw bad(`Airtable did not let this token read the base's schema (${e.status}): give it the schema.bases:read, data.records:read and data.records:write scopes and this base.`);
      throw e;
    }
    const map = resolve(tables, { members: text(f, "members_table") || TABLES.members, levels: text(f, "levels_table") || TABLES.levels, requests: text(f, "requests_table") || TABLES.requests }, overrides);
    const name = plain(text(f, "organization_name"), 80) || plain(baseName, 80) || "Airtable base";
    const conn: Connected = { id: kit.tokens.newId(), token, baseId, name, ...(website ? { website: publicHttps(website, 300)!.toString() } : {}), ...(currency ? { currency } : {}), map };
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(conn) });
  }

  // ---------- reads ----------

  async function status(conn: Connected) {
    // A token that was revoked, or a base it lost, shows here.
    await levels(conn);
    if (!conn.map.levels) await client(conn).list(conn.baseId, conn.map.members, { fields: named(conn, ["number"]), maxRecords: 1, pageSize: 1 }).catch((e) => Promise.reject(upstream(e)));
    return json(200, { ok: true, label: labelOf(conn), billing: { state: "free" } });
  }

  async function organization(conn: Connected) {
    const ls = await levels(conn);
    const currency = conn.currency ?? null;
    return json(200, {
      name: cap(conn.name, 120),
      website: conn.website ?? null,
      timezone: null,
      currency,
      levels: ls.map((l) => {
        // Dues only in the currency the organization named, and only when exact in minor units: never rounded.
        const amount = currency && typeof l.dues === "number" ? toMinor(l.dues, currency) : null;
        return { id: l.id, name: l.name, ...(l.description ? { description: l.description } : {}), dues: amount === null ? null : { amount, currency, period: l.period ?? null }, open_to_applications: l.open };
      }),
      request_kinds: kindsOf(conn, ls).map((k) => ({ id: k, label: KIND_LABEL[k], needs_level: k === KINDS.application })),
      lookup: { reference_label: cap(conn.map.fields.number ?? "Member number", 80), verifiers: ["email"] },
      directory: Boolean(conn.map.fields.listed),
      events: false,
      payments: "The organization invoices dues itself; nothing is paid through BizPlug.",
    });
  }

  /** Every listing the directory may show. Only the directory fields are asked for: a member's email, number or notes never leave Airtable. */
  async function listings(conn: Connected): Promise<Listing[]> {
    const hit = dirCache.get(conn.id, now());
    if (hit) return hit;
    const m = conn.map.fields;
    const formula = `AND({${m.listed}}, OR(${LISTED.map((s) => `LOWER(TRIM(${asText(m.status!)}))=${literal(s)}`).join(", ")}))`;
    const rows = await client(conn)
      .list(conn.baseId, conn.map.members, { filterByFormula: formula, fields: named(conn, ["listed", "status", "company", "category", "about", "website", "public_email", "public_phone"]) }, DIRECTORY_PAGES)
      .catch((e) => Promise.reject(upstream(e)));
    const out: Listing[] = [];
    for (const r of rows) {
      // Checked again here: a formula Airtable read otherwise must not list anyone who did not agree.
      if (cell(conn, r, "listed") !== true || !LISTED.includes(textOf(cell(conn, r, "status"), 40).trim().toLowerCase())) continue;
      const name = textOf(cell(conn, r, "company"), 120);
      if (!name) continue;
      const category = textOf(cell(conn, r, "category"), 80);
      const description = textOf(cell(conn, r, "about"), 500);
      const website = websiteOf(textOf(cell(conn, r, "website"), 300));
      const emailText = textOf(cell(conn, r, "public_email"), 200);
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailText) ? emailText : "";
      const phone = textOf(cell(conn, r, "public_phone"), 40);
      out.push({ id: `m_${kit.secrets.name("member", conn.id, r.id).slice(0, 22)}`, name, ...(category ? { category } : {}), ...(description ? { description } : {}), ...(website ? { website } : {}), ...(email ? { email } : {}), ...(phone ? { phone } : {}) });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    dirCache.set(conn.id, out, now());
    return out;
  }

  async function directory(conn: Connected, url: URL) {
    const q = readDirectoryQuery(url);
    if (!conn.map.fields.listed) return json(404, { error: { code: "not_found", message: "This organization publishes no directory." } });
    const all = await listings(conn);
    const counts = new Map<string, { id: string; label: string; count: number }>();
    for (const l of all) if (l.category) {
      const id = slug(l.category);
      const at = counts.get(id);
      if (at) at.count++;
      else counts.set(id, { id, label: l.category, count: 1 });
    }
    const tokens = words(q.q);
    const hits = all.filter((l) => (!q.category || (l.category && slug(l.category) === q.category)) && tokens.every((t) => [l.name, l.category, l.description].some((f) => words(f).some((w) => w.startsWith(t) || (t.length > 3 && w.startsWith(t.replace(/s$/, "")))))));
    return json(200, { total: hits.length, page: q.page, pages: Math.max(1, Math.ceil(hits.length / DIRECTORY_PAGE)), categories: [...counts.values()], listings: hits.slice((q.page - 1) * DIRECTORY_PAGE, q.page * DIRECTORY_PAGE) });
  }

  async function lookup(conn: Connected, body: Record<string, unknown>) {
    const { reference, verifier } = readLookup(body, ["email"]);
    // Counted first, whatever follows: the limit says nothing about whether the reference exists.
    if (!(await limits.allow(conn, reference))) return json(200, NOT_FOUND);
    let rows: AtRecord[] = [];
    try {
      rows = await client(conn).list(conn.baseId, conn.map.members, { filterByFormula: `TRIM(${asText(conn.map.fields.number!)})=${literal(reference)}`, fields: named(conn, ["number", "email", "status", "level", "renewal_due"]), maxRecords: 2, pageSize: 2 });
    } catch (e) {
      if (!(e instanceof AtError)) throw e;
      throw upstream(e);
    }
    // One member with that number and that email, or the same answer as for nobody.
    const r = rows.length === 1 ? rows[0] : null;
    if (!r || !sameText(verifier.email, textOf(cell(conn, r, "email"), 200))) return json(200, NOT_FOUND);
    const state = membershipState(textOf(cell(conn, r, "status"), 60));
    const level = state !== "none" ? textOf(cell(conn, r, "level"), 120) : "";
    const due = state !== "none" ? dateOf(cell(conn, r, "renewal_due")) : undefined;
    return json(200, { found: true, kind: "membership", reference, state, ...(level ? { level } : {}), ...(due ? { renewal_due: due } : {}) });
  }

  // ---------- requests ----------

  async function submit(conn: Connected, body: Record<string, unknown>) {
    const ls = await levels(conn);
    const kinds = kindsOf(conn, ls);
    if (!kinds.length) throw new AdapterError("unavailable", "This organization takes no requests through BizPlug yet.");
    const r = readTrackRequest(body, kinds);
    const level = r.kind === KINDS.application ? ls.find((l) => l.id === r.level && l.open) : undefined;
    if (r.kind === KINDS.application && !level) throw bad("level must be one of /v1/organization's levels that are open to applications.");
    const key = requestKey(conn, r.request_id);
    const m = conn.map.fields;
    const table = conn.map.requests!;
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method: "host_confirms",
      expired: false,
      name: cfg.name,
      work: async () => {
        try {
          // A row an earlier attempt made (its answer lost) is found by its Request ID, not made twice.
          const found = await c.list(conn.baseId, table, { filterByFormula: `${asText(m.request_id!)}=${literal(key)}`, fields: [m.request_id!], maxRecords: 1, pageSize: 1 });
          const row =
            found[0] ??
            (await c.create(conn.baseId, table, {
              [m.request_id!]: key,
              [m.request_kind!]: KIND_LABEL[r.kind],
              [m.request_status!]: STATUS_LABEL.received,
              [m.request_name!]: r.customer.name,
              [m.request_email!]: r.customer.email,
              [m.request_message!]: r.message,
              ...(m.request_topic ? { [m.request_topic]: r.topic } : {}),
              ...(m.request_phone && r.customer.phone ? { [m.request_phone]: r.customer.phone } : {}),
              ...(m.request_level && level ? { [m.request_level]: level.name } : {}),
              ...(m.request_reference && r.reference ? { [m.request_reference]: r.reference } : {}),
            }));
          return { state: "received", id: kit.refs.mint(conn, "request", [row.id, key]) };
        } catch (e) {
          if (e instanceof AtError && e.status === 422) throw bad(`Airtable refused the request (${cap(e.type, 60)}): check the Requests table's fields.`);
          throw upstream(e);
        }
      },
    });
    return json(200, { ...answer, kind: r.kind });
  }

  /** The row behind a request id, and that it is the row this adapter made for it (its Request ID), or not_found. */
  async function rowOf(conn: Connected, id: string): Promise<{ row: AtRecord | null; key: string }> {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts || parts.length !== 2 || !/^rec[A-Za-z0-9]{3,30}$/.test(parts[0]) || !conn.map.requests) throw new AdapterError("not_found", "No such request on this connection.");
    const row = await client(conn).get(conn.baseId, conn.map.requests, parts[0]).catch((e) => Promise.reject(upstream(e)));
    // Airtable looks a record id up in the whole base when it is not in the table: only our own row counts.
    if (row && textOf(cell(conn, row, "request_id"), 64) !== parts[1]) return { row: null, key: parts[1] };
    return { row, key: parts[1] };
  }

  async function requestStateOf(conn: Connected, id: string) {
    const { row } = await rowOf(conn, id);
    // A row the organization deleted is a closed request.
    return json(200, { id, state: row ? requestState(textOf(cell(conn, row, "request_status"), 60)) : "closed" });
  }

  async function withdraw(conn: Connected, id: string) {
    const { row } = await rowOf(conn, id);
    if (!row) throw new AdapterError("unavailable", "This request is no longer open; contact the organization.");
    const state = requestState(textOf(cell(conn, row, "request_status"), 60));
    if (state === "withdrawn") return json(200, { state: "withdrawn" });
    if (state !== "received" && state !== "under_review") throw new AdapterError("unavailable", "This request has already been decided; contact the organization.");
    await client(conn).update(conn.baseId, conn.map.requests!, row.id, { [conn.map.fields.request_status!]: STATUS_LABEL.withdrawn }).catch((e) => Promise.reject(upstream(e)));
    return json(200, { state: "withdrawn" });
  }

  const handle = createTrackApp<Connection>(kit, {
    connect,
    disconnected: (conn) => {
      levelCache.drop(conn.id);
      dirCache.drop(conn.id);
    },
    status,
    organization,
    directory,
    lookup,
    submit,
    requestState: requestStateOf,
    withdraw,
  });
  return { handle, cfg, kit, contract: "track/1" };
}

/** The adapter as a server runs it, alone or beside others. */
export const airtable: AdapterModule = { id: "airtable", create: (env, deps) => createAirtable(env, deps) };
