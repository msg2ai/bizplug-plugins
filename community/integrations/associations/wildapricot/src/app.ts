/**
 * The track/1 adapter for Wild Apricot (DRAFT contract: ../../kit/contracts/track-1.md).
 *
 *   organization  GET /accounts/{id} and /membershiplevels: name, site, time zone, currency, the levels with their
 *                 published dues (MembershipFee, in minor units) and what can be asked for.
 *   directory     the members of the member group the organization chose at connect, with an active membership,
 *                 showing only fields that are Public in Wild Apricot and that the member has not restricted
 *                 (privacy.ts). Read in pages of 100 (GET /contacts?$async=false) and kept 10 minutes in memory.
 *   lookup        reference = the contact's Wild Apricot id (its "User ID"), verifier = the email on record: the
 *                 membership's state, level and renewal date, nothing else. Every miss is the same NOT_FOUND, and the
 *                 kit's lookup limits are counted before Wild Apricot is asked.
 *   request       membership_application: the contact (found by email, or made) gets the level with Status
 *                 PendingNew and no invoice; the organization approves or rejects it in Wild Apricot. enquiry: a
 *                 dated line on the contact's admin-only notes field. One BizPlug request id makes one of either.
 *   status        an application: the contact's membership Status; an enquiry: received, or withdrawn.
 *   withdraw      an application still PendingNew: RejectPendingMembership; an enquiry: a line saying so.
 *
 * Neither the answer to a request nor its status ever says whether the email was already known to the organization.
 */
import { AdapterError, NOT_FOUND, bad, cap, createKit, createTrackApp, json, lookupLimits, placeOnce, plain, readDirectoryQuery, readLookup, readTrackRequest, requestKey, sameText, toMinor, DIRECTORY_PAGE, type AdapterModule, type Conn, type Env, type FetchLike, type Kv, type TrackRequest } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { connectAccount, type Connection } from "./connection.ts";
import { archived, indexFields, LISTED_STATES, listingOf, type FieldIndex, type Listing } from "./privacy.ts";
import { WaClient, WaError, type WaAccount, type WaContact, type WaLevel } from "./wildapricot.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const CACHE_MS = 10 * 60_000;
const MAX_CACHED = 500;
/** The directory reads at most this many pages of 100 contacts. */
const DIRECTORY_PAGES = 10;
const NOTES_MAX = 8_000;
const KINDS = { application: "membership_application", enquiry: "enquiry" } as const;

/** Wild Apricot's membership Status in track/1's lookup states. */
const MEMBERSHIP: Record<string, string> = { Active: "active", Lapsed: "lapsed", PendingNew: "pending_new", PendingRenewal: "pending_renewal", PendingUpgrade: "pending_upgrade" };

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "other";
const words = (s: string | undefined) => (s ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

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

export function createWildApricot(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "wildapricot", tokenPrefix: "wap" });
  const kit = createKit<Connection>(cfg, deps);
  const { now } = kit;
  const limits = lookupLimits(kit.store, now);
  const clientFor = (apiKey: string) => new WaClient(kit as never, cfg.waApi, cfg.waOauth, apiKey);
  const client = (conn: Connected) => clientFor(conn.apiKey);
  const orgCache = cache<{ account: WaAccount; levels: WaLevel[] }>();
  const fieldCache = cache<FieldIndex>();
  const dirCache = cache<Listing[]>();

  async function org(conn: Connected) {
    const hit = orgCache.get(conn.id, now());
    if (hit) return hit;
    const c = client(conn);
    const [account, levels] = await Promise.all([c.account(conn.accountId), c.levels(conn.accountId)]);
    const v = { account, levels: Array.isArray(levels) ? levels.filter((l) => typeof l?.Id === "number") : [] };
    orgCache.set(conn.id, v, now());
    return v;
  }

  async function fieldsOf(conn: Connected) {
    const hit = fieldCache.get(conn.id, now());
    if (hit) return hit;
    const idx = indexFields(await client(conn).contactFields(conn.accountId));
    fieldCache.set(conn.id, idx, now());
    return idx;
  }

  /** Every request is written to the notes field too (and only there, for an enquiry or a member's application): without one, none is taken. */
  const kindsOf = (conn: Connected, levels: WaLevel[]) => (conn.notesField ? [...(levels.some((l) => l.PublicCanApply) ? [KINDS.application] : []), KINDS.enquiry] : []);

  async function status(conn: Connected) {
    const { account, levels } = await org(conn);
    return json(200, { ok: true, label: cap(`Wild Apricot: ${account.Name ?? conn.accountName}${conn.groupId ? " (directory on)" : ""}`, 120), billing: { state: "free" }, request_kinds: kindsOf(conn, levels) });
  }

  async function organization(conn: Connected) {
    const { account, levels } = await org(conn);
    const currency = typeof account.Currency?.Code === "string" && /^[A-Z]{3}$/.test(account.Currency.Code) ? account.Currency.Code : null;
    const site = typeof account.PrimaryDomainName === "string" && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(account.PrimaryDomainName) ? `https://${account.PrimaryDomainName.toLowerCase()}` : null;
    return json(200, {
      name: cap(account.Name ?? conn.accountName, 120),
      website: site,
      timezone: account.TimeZone?.Name ? cap(account.TimeZone.Name, 80) : null,
      currency,
      levels: levels.map((l) => {
        const minor = currency && typeof l.MembershipFee === "number" ? toMinor(l.MembershipFee, currency) : null;
        return {
          id: String(l.Id),
          name: cap(plain(l.Name ?? "", 120), 120),
          ...(l.Description ? { description: plain(l.Description, 500) } : {}),
          dues: minor === null ? null : { amount: minor, currency, period: l.RenewalPeriod?.Kind ?? null },
          open_to_applications: l.PublicCanApply === true,
        };
      }),
      request_kinds: kindsOf(conn, levels).map((k) => ({ id: k, label: k === KINDS.application ? "Membership application" : "Enquiry", needs_level: k === KINDS.application })),
      lookup: { reference_label: "Wild Apricot member ID", verifiers: ["email"] },
      directory: Boolean(conn.groupId),
      events: true,
      payments: "The organization invoices dues itself; nothing is paid through BizPlug.",
    });
  }

  /** Every listing the directory may show, as Wild Apricot holds it now (or up to 10 minutes ago). */
  async function listings(conn: Connected): Promise<Listing[]> {
    const hit = dirCache.get(conn.id, now());
    if (hit) return hit;
    const c = client(conn);
    const [group, idx] = await Promise.all([c.group(conn.accountId, conn.groupId!), fieldsOf(conn)]);
    const inGroup = new Set((group.ContactIds ?? []).filter((x) => typeof x === "number"));
    const rows = inGroup.size ? await c.contacts(conn.accountId, { $filter: "Member eq true" }, DIRECTORY_PAGES) : [];
    const out: Listing[] = [];
    for (const r of rows) {
      if (!inGroup.has(r.Id) || r.MembershipEnabled !== true || !LISTED_STATES.has(String(r.Status)) || archived(r)) continue;
      const l = listingOf(r, idx, conn.fields, `m_${kit.secrets.name("member", conn.id, String(r.Id)).slice(0, 22)}`);
      if (l) out.push(l);
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    dirCache.set(conn.id, out, now());
    return out;
  }

  async function directory(conn: Connected, url: URL) {
    const q = readDirectoryQuery(url);
    if (!conn.groupId) return json(404, { error: { code: "not_found", message: "This organization publishes no directory." } });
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
    const pages = Math.max(1, Math.ceil(hits.length / DIRECTORY_PAGE));
    return json(200, { total: hits.length, page: q.page, pages, categories: [...counts.values()], listings: hits.slice((q.page - 1) * DIRECTORY_PAGE, q.page * DIRECTORY_PAGE) });
  }

  async function events(conn: Connected) {
    const rows = await client(conn).events(conn.accountId, 20);
    const list = rows.filter((e) => e.AccessLevel === "Public" && typeof e.Id === "number" && day(e.StartDate)).slice(0, 10);
    return json(200, {
      events: list.map((e) => ({
        id: String(e.Id),
        name: cap(plain(e.Name ?? "", 160), 160),
        start: e.StartTimeSpecified === false ? day(e.StartDate) : e.StartDate,
        ...(day(e.EndDate) ? { end: e.EndTimeSpecified === false ? day(e.EndDate) : e.EndDate } : {}),
        ...(e.Location ? { location: plain(e.Location, 200) } : {}),
        registration_open: e.RegistrationEnabled === true,
      })),
    });
  }

  const renewalDue = (c: WaContact) => day((c.FieldValues ?? []).find((v) => v.SystemCode === "RenewalDue" || v.FieldName === "Renewal due")?.Value);

  async function lookup(conn: Connected, body: Record<string, unknown>) {
    const { reference, verifier } = readLookup(body, ["email"]);
    // Counted first, whatever follows: the limit says nothing about whether the reference exists.
    if (!(await limits.allow(conn, reference))) return json(200, NOT_FOUND);
    const id = /^\d{1,12}$/.test(reference) ? Number(reference) : NaN;
    let c: WaContact | null = null;
    try {
      c = Number.isSafeInteger(id) ? await client(conn).contact(conn.accountId, id) : null;
    } catch (e) {
      if (!(e instanceof WaError)) throw e; // 404 and every other refusal: the same answer as a wrong email.
    }
    if (!c || !sameText(verifier.email, c.Email) || archived(c)) return json(200, NOT_FOUND);
    const enabled = c.MembershipEnabled === true;
    const state = c.Status ? (enabled ? (MEMBERSHIP[c.Status] ?? "unknown") : "suspended") : "none";
    return json(200, {
      found: true,
      kind: "membership",
      reference,
      state,
      ...(c.MembershipLevel?.Name && state !== "none" ? { level: cap(plain(c.MembershipLevel.Name, 120), 120) } : {}),
      ...(state !== "none" && renewalDue(c) ? { renewal_due: renewalDue(c) } : {}),
    });
  }

  const nameParts = (name: string) => {
    const [first, ...rest] = name.split(" ");
    return { FirstName: cap(first, 60), LastName: cap(rest.join(" ") || first, 60) };
  };
  const mark = (key: string) => `[bizplug:${key}]`;
  const notesOf = (c: WaContact, field?: string) => {
    if (!field) return "";
    const v = (c.FieldValues ?? []).find((x) => x.FieldName?.toLowerCase() === field.toLowerCase());
    return typeof v?.Value === "string" ? v.Value : "";
  };
  /** A dated line for the notes field, with the request's mark so a repeat finds it. */
  const noteLine = (key: string, what: string, r: TrackRequest) =>
    `${new Date(now()).toISOString().slice(0, 10)} BizPlug ${mark(key)} ${what}: ${r.topic} - ${r.message.replace(/\s+/g, " ")}${r.customer.phone ? ` (tel. ${r.customer.phone})` : ""}${r.reference ? ` (ref. ${r.reference})` : ""}`;
  const withNote = (old: string, line: string) => cap(old ? `${old}\n${line}` : line, NOTES_MAX);

  async function byEmail(conn: Connected, email: string): Promise<WaContact | undefined> {
    const found = await client(conn).contacts(conn.accountId, { simpleQuery: email });
    return found.find((c) => sameText(email, c.Email));
  }

  async function submit(conn: Connected, body: Record<string, unknown>) {
    const { levels } = await org(conn);
    const kinds = kindsOf(conn, levels);
    if (!kinds.length) throw new AdapterError("unavailable", "This organization takes no requests through BizPlug yet.");
    const r = readTrackRequest(body, kinds);
    const level = r.kind === KINDS.application ? levels.find((l) => String(l.Id) === r.level && l.PublicCanApply) : undefined;
    if (r.kind === KINDS.application && !level) throw bad("level must be one of /v1/organization's levels that are open to applications.");
    const key = requestKey(conn, r.request_id);
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method: "host_confirms",
      expired: false,
      name: cfg.name,
      work: async () => {
        const existing = await byEmail(conn, r.customer.email);
        // A request an earlier attempt made (its answer lost) is found by its mark.
        if (existing && notesOf(existing, conn.notesField).includes(mark(key))) {
          const mode = r.kind === KINDS.application && existing.Status === "PendingNew" && existing.MembershipLevel?.Id === level?.Id ? "a" : "n";
          return { state: "received", id: kit.refs.mint(conn, "request", [mode, existing.Id, key]) };
        }
        const what = r.kind === KINDS.application ? `Membership application (${cap(level!.Name ?? String(level!.Id), 60)})` : "Enquiry";
        const line = noteLine(key, what, r);
        const notes = (old: string) => (conn.notesField ? [{ FieldName: conn.notesField, Value: withNote(old, line) }] : []);
        const phone = r.customer.phone ? [{ SystemCode: "Phone", Value: r.customer.phone }] : [];
        try {
          if (!existing) {
            const made = await c.createContact(conn.accountId, {
              ...nameParts(r.customer.name),
              Email: r.customer.email,
              ...(level ? { MembershipEnabled: true, MembershipLevel: { Id: level.Id }, Status: "PendingNew", RecreateInvoice: false } : { MembershipEnabled: false }),
              FieldValues: [...phone, ...notes("")],
            });
            if (!made || typeof made.Id !== "number") throw new AdapterError("upstream_unavailable", "Wild Apricot's answer had no contact id.");
            return { state: "received", id: kit.refs.mint(conn, "request", [level ? "a" : "n", made.Id, key]) };
          }
          // A known contact that is not a member yet may apply; a member's application is passed on as a note only,
          // and answers the same: nobody learns from the answer that this email is already a member.
          const applies = Boolean(level) && !existing.Status && existing.MembershipEnabled !== true;
          await c.updateContact(conn.accountId, existing.Id, {
            Id: existing.Id,
            ...(applies ? { MembershipEnabled: true, MembershipLevel: { Id: level!.Id }, Status: "PendingNew", RecreateInvoice: false } : {}),
            FieldValues: notes(notesOf(existing, conn.notesField)),
          });
          return { state: "received", id: kit.refs.mint(conn, "request", [applies ? "a" : "n", existing.Id, key]) };
        } catch (e) {
          if (e instanceof WaError && e.status === 400) throw bad(`Wild Apricot refused the request (400).`);
          throw e;
        }
      },
    });
    dirCache.drop(conn.id);
    return json(200, { ...answer, kind: r.kind });
  }

  function open(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts || parts.length !== 3 || !/^[an]$/.test(parts[0]) || !/^\d+$/.test(parts[1])) throw new AdapterError("not_found", "No such request on this connection.");
    return { mode: parts[0] as "a" | "n", contactId: Number(parts[1]), key: parts[2] };
  }

  async function contactOrNull(conn: Connected, id: number) {
    try {
      return await client(conn).contact(conn.accountId, id);
    } catch (e) {
      if (e instanceof WaError && e.status === 404) return null;
      throw e;
    }
  }

  async function requestState(conn: Connected, id: string) {
    const r = open(conn, id);
    if ((await kit.store.get(`withdrawn:${r.key}`)) !== null) return json(200, { id, state: "withdrawn" });
    if (r.mode === "n") return json(200, { id, state: "received" });
    const c = await contactOrNull(conn, r.contactId);
    if (!c || archived(c)) return json(200, { id, state: "closed" });
    const state = c.MembershipEnabled === true && c.Status === "PendingNew" ? "under_review" : c.MembershipEnabled === true && c.Status && c.Status !== "Lapsed" ? "approved" : c.Status === "Lapsed" ? "closed" : "declined";
    return json(200, { id, state });
  }

  async function withdraw(conn: Connected, id: string) {
    const r = open(conn, id);
    if ((await kit.store.get(`withdrawn:${r.key}`)) !== null) return json(200, { state: "withdrawn" });
    const c = await contactOrNull(conn, r.contactId);
    if (r.mode === "a") {
      if (!c || c.Status !== "PendingNew") throw new AdapterError("unavailable", "This application has already been decided; contact the organization.");
      await client(conn).rejectPending(conn.accountId, r.contactId).catch((e) => Promise.reject(e instanceof WaError ? new AdapterError("unavailable", "Wild Apricot did not allow withdrawing this application; contact the organization.") : e));
    }
    if (c && conn.notesField) {
      const line = `${new Date(now()).toISOString().slice(0, 10)} BizPlug ${mark(r.key)} withdrawn by the person.`;
      await client(conn).updateContact(conn.accountId, c.Id, { Id: c.Id, FieldValues: [{ FieldName: conn.notesField, Value: withNote(notesOf(c, conn.notesField), line) }] });
    }
    await kit.store.set(`withdrawn:${r.key}`, "1", 400 * 86_400_000);
    return json(200, { state: "withdrawn" });
  }

  const handle = createTrackApp<Connection>(kit, {
    async connect(body) {
      const account = await connectAccount(body, clientFor);
      const conn = { id: kit.tokens.newId(), ...account };
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Wild Apricot: ${account.accountName}${account.groupId ? " (directory on)" : ""}`, 120) });
    },
    disconnected: (conn) => {
      orgCache.drop(conn.id);
      fieldCache.drop(conn.id);
      dirCache.drop(conn.id);
    },
    status,
    organization,
    directory,
    events,
    lookup,
    submit,
    requestState,
    withdraw,
  });
  return { handle, cfg, kit, contract: "track/1" };
}

/** The track/1 adapter as a server runs it. */
export const wildapricot: AdapterModule = { id: "wildapricot", create: (env, deps) => createWildApricot(env, deps) };
