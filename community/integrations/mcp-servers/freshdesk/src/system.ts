/**
 * The client for Freshdesk's own MCP server: the one file that is all about Freshdesk. Each method is one question
 * the adapter asks, sent with the kit's McpClient as a `tools/call`.
 *
 *   POST https://{account}.freshdesk.com/mcp        header  Authorization: <the API key itself, no "Bearer">
 *
 * What Freshdesk's pages say (read on 11 December 2026: support.freshdesk.com articles 50000012670, 50000014411 and
 * 50000014407): the address, that a custom domain is not served, the API key as the only sign-in, the names of the
 * 37 tools, that the server keeps nothing and passes every call to Freshdesk's REST API with the key's own
 * permissions, and that every successful tool call is one "action" of a yearly allowance.
 *
 * What they do NOT say: what a tool takes and what it answers. No input schema and no result is published. The four
 * tools this adapter calls are therefore sent the fields of the REST call each one stands for
 * (developers.freshdesk.com/api: Create a Ticket, View a Ticket, View a Contact), and their answers are read as that
 * REST call's JSON. ALL of that guess is in the block marked FIELD MAPPING below, and nowhere else. At connect the
 * adapter reads the server's own list of tools and refuses a server whose tools take other arguments than the mapping
 * sends (`check`), so a wrong guess stops a connection instead of writing a wrong ticket.
 *
 * Everything Freshdesk answers is data: it is read field by field, and nothing in it is followed. A ticket's subject,
 * its text, its notes and an error's words come from whoever wrote to the desk; none of them leaves this file.
 */
import { AdapterError, McpClient, McpRefused, McpToolError, getJson, setJson, type FetchLike, type Kv, type McpResult, type McpState, type McpTool } from "../../../kit/src/index.ts";
import { mcpUrl } from "./config.ts";

export const SYSTEM = "Freshdesk";
const STATE_MS = 3_600_000;

/** The tools this adapter calls, and no other: three reads and one write. */
export const TOOLS = { create: "createTicket", ticket: "fetchTicket", contact: "fetchContact", probe: "fetchSolutionCategories" } as const;

export type NewTicket = { name: string; email: string; subject: string; html: string };
/** A ticket, as far as this adapter reads one: never its subject, text, notes or conversation. */
export type Ticket = { id: number; status: number | null; requesterId: number | null; requesterEmail: string; updatedAt: string; gone: boolean };

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const id = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : typeof v === "string" && /^[1-9]\d{0,15}$/.test(v) ? Number(v) : null);

// ====================================================================================================================
// FIELD MAPPING: UNVERIFIED. Freshdesk publishes no schema for its MCP tools; this is its REST API's, assumed to be
// passed through. When a real account shows otherwise, this block is all that changes.
// ====================================================================================================================

/** REST "Create a Ticket": requester by `email` (and `name` for a new contact), `description` is HTML, Open, Low. */
const createArgs = (t: NewTicket) => ({ name: t.name, email: t.email, subject: t.subject, description: t.html, status: 2, priority: 1 });
/** REST "View a Ticket": `id`; `include=requester` embeds the requester's email, which is not answered otherwise. */
const ticketArgs = (n: number, embed: boolean) => ({ id: n, ...(embed ? { [EMBED]: "requester" } : {}) });
/** REST "View a Contact": `id`. */
const contactArgs = (n: number) => ({ id: n });
/** The argument that embeds the requester. A server whose fetchTicket does not list it is asked twice (fetchContact). */
const EMBED = "include";
/** The arguments each tool must take for the mapping above to be what it expects. */
const SENDS: Record<string, string[]> = {
  [TOOLS.create]: Object.keys(createArgs({ name: "", email: "", subject: "", html: "" })),
  [TOOLS.ticket]: ["id"],
  [TOOLS.contact]: ["id"],
  [TOOLS.probe]: [],
};

/**
 * What a tool answered, as an object: its structured content, or its text when that is one JSON object (a server that
 * passes a REST answer on may do either; which one Freshdesk's does is not documented).
 */
function answerOf(r: McpResult): Record<string, unknown> | null {
  if (r.data) return r.data;
  try {
    const v: unknown = JSON.parse(r.text);
    return record(v) ? v : null;
  } catch {
    return null;
  }
}

/** REST's ticket: `id`, `status` (2 Open, 3 Pending, 4 Resolved, 5 Closed, more the account made), `requester_id`. */
function ticketOf(d: Record<string, unknown> | null): Ticket | null {
  const n = d ? id(d.id) : null;
  if (!d || n === null) return null;
  const requester = record(d.requester) ? d.requester : {};
  return {
    id: n,
    status: Number.isInteger(d.status) ? (d.status as number) : null,
    requesterId: id(d.requester_id) ?? id(requester.id),
    requesterEmail: str(requester.email),
    updatedAt: str(d.updated_at),
    gone: d.deleted === true || d.spam === true,
  };
}

/** REST's contact: `email`. */
const contactEmailOf = (d: Record<string, unknown> | null) => (d ? str(d.email) : "");

// ====================================================================================================================
// End of the field mapping.
// ====================================================================================================================

/** What the server's own list of tools says against the mapping: which tools are absent, which take other arguments. */
export type Fit = { missing: string[]; unfit: string[]; embeds: boolean };

function fit(tools: McpTool[]): Fit {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const names = Object.values(TOOLS);
  const takes = (tool: string) => {
    const p = byName.get(tool)?.inputSchema?.properties;
    return record(p) ? Object.keys(p) : null;
  };
  return {
    missing: names.filter((n) => !byName.has(n)),
    // A tool that lists its arguments must list every one the mapping sends. One that lists none cannot be checked.
    unfit: names.filter((n) => byName.has(n) && takes(n) !== null && !SENDS[n].every((a) => takes(n)!.includes(a))),
    embeds: takes(TOOLS.ticket)?.includes(EMBED) === true,
  };
}

export type DeskDeps = { fetch: FetchLike; store: Kv };

export class Desk {
  private client: Promise<McpClient> | undefined;
  private readonly deps: DeskDeps;
  private readonly account: { id: string; subdomain: string; apiKey: string };

  constructor(deps: DeskDeps, account: { id: string; subdomain: string; apiKey: string }) {
    this.deps = deps;
    this.account = account;
  }

  /** One client for this request; what an earlier one learned about the server (never the key) is not asked again. */
  private open(): Promise<McpClient> {
    const kept = `mcp:${this.account.id}`;
    this.client ??= getJson<McpState>(this.deps.store, kept)
      .catch(() => null)
      .then(
        (resume) =>
          new McpClient({
            url: mcpUrl(this.account.subdomain),
            fetch: this.deps.fetch,
            system: SYSTEM,
            // Freshdesk's page shows the key as the whole header: "Authorization": "<API-KEY>".
            authorization: this.account.apiKey,
            ...(resume ? { resume } : {}),
            remember: (state) => setJson(this.deps.store, kept, state, STATE_MS),
          }),
      );
    return this.client;
  }

  /** The server's tools against the mapping. No tool is called: by Freshdesk's definition this spends no action. */
  async check(): Promise<Fit> {
    return fit(await (await this.open()).tools());
  }

  /** One small read that Freshdesk itself must allow: the help centre's categories, which hold nobody's data. 1 action. */
  async probe(): Promise<void> {
    await (await this.open()).call(TOOLS.probe, {});
  }

  /** Opens a ticket. 1 action. Its number, or null when Freshdesk made it and answered in a form that names none. */
  async create(t: NewTicket): Promise<number | null> {
    return ticketOf(answerOf(await (await this.open()).call(TOOLS.create, createArgs(t), { write: true })))?.id ?? null;
  }

  /** One ticket by its number. 1 action. Null when the answer is no ticket. */
  async ticket(n: number, embed: boolean): Promise<Ticket | null> {
    return ticketOf(answerOf(await (await this.open()).call(TOOLS.ticket, ticketArgs(n, embed))));
  }

  /** The email of one contact. 1 action. Empty when the answer names none. */
  async contactEmail(n: number): Promise<string> {
    return contactEmailOf(answerOf(await (await this.open()).call(TOOLS.contact, contactArgs(n))));
  }
}

/** A failure that says nothing about one ticket: the key no longer works, or Freshdesk said "later" (its limits). */
export const aboutTheDesk = (e: unknown): boolean => e instanceof AdapterError && (e.code === "unauthorized" || (e.code === "upstream_unavailable" && e.retryAfter !== undefined && !(e instanceof McpToolError) && !(e instanceof McpRefused)));
