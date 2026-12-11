/**
 * The lead/1 adapter for a Twenty CRM workspace's own MCP server (DRAFT contract: the kit's contracts/lead-1.md,
 * which BizPlug does not call yet).
 *
 * A business connects with its workspace's address and an API key. For a lead, the adapter asks the workspace's
 * `https://{workspace}/mcp` (src/system.ts) three things at most:
 *
 *   find    the person whose primary email is the lead's, whatever its case
 *   create  that person, only when there is none: name, email, and a phone number in international form
 *   create  a note on the person with everything the lead said
 *
 * A person who was already there is never changed: no tool that updates, merges or deletes is ever called. Nothing
 * of the workspace is answered to BizPlug but the person's id and `created` or `matched`.
 *
 * Nothing needs a database: a connection travels sealed in its token, the API key with it.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AdapterError, bad, cap, createKit, createLeadApp, isLocalHost, json, loadKitConfig, plain, publicHttps, type AdapterModule, type Conn, type Env, type FetchLike, type Kv, type Lead, type LeadRecord } from "../../../kit/src/index.ts";
import { SYSTEM, TOOLS, Workspace } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds, kept nowhere else. */
export type Connection = {
  /** The workspace's address without a path: https://acme.twenty.com */
  origin: string;
  name: string;
  /** The workspace's API key. Sealed in the token; never logged, never answered. */
  key: string;
};
type Connected = Conn<Connection>;
/** `lookup` answers the addresses a host name stands for (default: this machine's resolver). */
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; lookup?: (host: string) => Promise<string[]> };

/** An API key as it is sent in a header: visible characters only. */
const KEY = /^[\x21-\x7e]{20,2000}$/;
/** While one lead for a person is being sent, another for the same person waits: two at once could make two people. */
const PERSON_LOCK_MS = 30_000;

/** True for an address on the internet: not this machine, a private network, a link-local or a reserved one. */
export function publicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const a = mapped ?? address;
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number);
    return !(x === 0 || x === 10 || x === 127 || x >= 224 || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 192 && y === 0) || (x === 198 && (y === 18 || y === 19)));
  }
  if (isIP(a) !== 6) return false;
  const l = a.toLowerCase();
  return !(l === "::" || l === "::1" || /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith("ff") || l.startsWith("::ffff:") || l.startsWith("64:ff9b:"));
}

export function createAdapter(env: Env, deps: Deps = {}) {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const cfg = loadKitConfig(env, { id: "twenty", tokenPrefix: "twy" });
  const kit = createKit<Connection>(cfg, deps);
  const lookup = deps.lookup ?? (async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address));
  const label = (c: { name: string; origin: string }) => cap(`${SYSTEM}: ${c.name || new URL(c.origin).hostname}`, 120);
  const local = (origin: string) => cfg.local && origin.startsWith("http://");

  /**
   * The workspace of a connection, once its host name is seen to stand for public addresses only. A self-hosted
   * workspace is any address a business types: it must not lead this adapter into the network it runs in.
   */
  async function workspace(conn: { id: string; origin: string; key: string }): Promise<Workspace> {
    if (!local(conn.origin)) {
      let addresses: string[];
      try {
        addresses = await lookup(new URL(conn.origin).hostname);
      } catch {
        throw new AdapterError("upstream_unavailable", `${SYSTEM}'s address could not be found.`);
      }
      if (!addresses.length || !addresses.every(publicAddress)) throw new AdapterError("upstream_unavailable", `${SYSTEM}'s address is not a public one.`);
    }
    return new Workspace({ fetch: kit.fetch, store: kit.store, local: cfg.local }, conn);
  }

  /** "Acme.twenty.com/objects/people" is the workspace https://acme.twenty.com. Only its /mcp is ever called. */
  function originOf(typed: string): string | null {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
    let u: URL;
    try {
      u = new URL(withScheme);
    } catch {
      return null;
    }
    // On a developer's machine only: a Twenty run locally from its open-source project.
    if (cfg.local && u.protocol === "http:" && isLocalHost(u.hostname) && !u.username && !u.password) return u.origin;
    const origin = `${u.protocol}//${u.host}`;
    return u.protocol === "https:" && !u.username && !u.password && publicHttps(origin, 300) ? origin.toLowerCase() : null;
  }

  /** lead/1 §1 (stay/1 §10 `fields`): the workspace is asked, with the key, before a token is made. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const origin = text("workspace").length <= 300 ? originOf(text("workspace")) : null;
    if (!origin) throw bad("workspace must be your Twenty workspace's address, such as your-company.twenty.com or https://crm.your-company.com.");
    const key = text("api_key");
    if (!KEY.test(key)) throw bad("api_key must be an API key made in Twenty under Settings, Developers, API.");
    const name = plain(text("name"), 80);
    const conn: Connected = { id: kit.tokens.newId(), origin, name, key };
    const host = new URL(origin).hostname;
    let missing: string[];
    try {
      const w = await workspace(conn);
      missing = await w.missing();
      if (!missing.length) await w.check();
    } catch (e) {
      // Whatever went wrong on the way, the business reads one thing it can act on.
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad(`${SYSTEM} refused this API key. Check that it is this workspace's, and that it has not expired.`);
      if (e instanceof AdapterError) throw bad(`${host} did not answer as a Twenty workspace does. Check the address, and that the key's role may read people.`);
      throw e;
    }
    // A key that could never hand on a lead is refused now, with the reason, rather than left to fail in a chat.
    if (missing.length) throw bad(`This key's role does not give ${TOOLS.join(" and ")} on this workspace: it must be able to read and create people and create notes.`);
    return json(200, { connection_token: kit.tokens.issue(conn), label: label(conn) });
  }

  /** The Test button. It asks the workspace, so a key that was revoked shows here. */
  async function status(conn: Connected) {
    await (await workspace(conn)).check();
    return json(200, { ok: true, label: label(conn), billing: { state: "free" } });
  }

  /** lead/1 §2: found by email before anything is made; a person who is there keeps every field; the note is added. */
  async function deliver(conn: Connected, lead: Lead): Promise<{ reference: string; record: LeadRecord }> {
    const w = await workspace(conn);
    // A name only this adapter's key can make: the store says nothing of whose lead is on its way.
    const lock = `person:${kit.secrets.name("person", conn.id, lead.customer.email.toLowerCase())}`;
    if (!(await kit.store.add(lock, "", PERSON_LOCK_MS))) throw new AdapterError("unavailable", "Another lead is being sent just now; try again shortly.", 5);
    try {
      const before = await w.findPerson(lead.customer.email);
      const id = before ?? (await w.createPerson(lead));
      await w.addNote(id, lead);
      return { reference: id, record: before ? "matched" : "created" };
    } finally {
      await kit.store.delete(lock).catch(() => undefined);
    }
  }

  const handle = createLeadApp<Connection>(kit, { connect, status, deliver });
  return { handle, cfg, kit, contract: "lead/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "twenty", create: (env, deps) => createAdapter(env, deps) };
