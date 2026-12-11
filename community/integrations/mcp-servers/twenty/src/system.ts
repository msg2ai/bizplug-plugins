/**
 * The client for a Twenty workspace's own MCP server: the one file that is all about Twenty. Each method is one
 * question the adapter asks, sent with the kit's McpClient as a `tools/call`.
 *
 *   POST https://{workspace}/mcp        Authorization: Bearer <the workspace's API key>
 *
 * Two tools are called, and no other, whatever the server lists or says: `find_records` and `create_records`.
 *
 * Where each shape comes from. **Nothing here was run against a Twenty workspace**: the stand-in in test/helpers.ts
 * answers as the sources below say Twenty does.
 *
 *   Twenty's pages, read on 11 December 2026 (https://docs.twenty.com/user-guide/ai/capabilities/mcp and
 *   https://docs.twenty.com/developers/extend/mcp): the address (`https://{workspace}/mcp`, the same on a
 *   self-hosted domain), Streamable HTTP in the revisions 2024-11-05 to 2026-07-28, an API key as
 *   `Authorization: Bearer` with its role's permissions, the tools' names, and that a record tool takes `objectName`.
 *
 *   Twenty's source (github.com/twentyhq/twenty at commit 00e21fb8, 11 December 2026), where the pages say nothing:
 *
 *   find_records    { objectName, select: [field...], filter?, orderBy?, limit?, offset? }, no other key
 *                   filter: { emails: { primaryEmail: { eq | ilike: "..." } } }, { or: [...] }; deleted records are
 *                   left out
 *                   -> { success, message, result: { records: [...], count, hasNextPage } }
 *   create_records  { objectName, records: [{ field: value }] }
 *                   -> { success, message, result: [{ id, ... }] }
 *                   (tool-provider/constants/generic-record-tool-factories.constant.ts,
 *                   record-crud/constants/record-filter-description.constant.ts, record-crud/services/)
 *   An answer       is one text part holding that object as JSON, with `isError` when `success` is false; these
 *                   tools give no structured content (api/mcp/services/mcp-tool-executor.service.ts)
 *   A person        name { firstName, lastName }, emails { primaryEmail }, phones { primaryPhoneNumber }
 *                   Twenty lower-cases an email it stores, and refuses a phone number it cannot read
 *                   (record-transformer/utils/transform-emails-value.util.ts, transform-phones-value.util.ts)
 *   A note          title, bodyV2 { markdown } (record-crud/json-schemas/shared-value-definitions.json-schema.ts)
 *
 *   Stated by Twenty's server to its clients, with no code found for it in the files read: "Attach a note or task
 *   to any record with targetRecordId" (api/mcp/utils/build-mcp-generic-mode-instructions.util.ts). The note's
 *   `targetRecordId` below rests on that sentence alone.
 *
 * `upsert_records` is not used: its description says it matches "by id or unique fields", and which fields are
 * unique in a workspace is the workspace's own. So a person is found first, by email, and made only when none is.
 *
 * Everything a workspace answers is data: it is read field by field, and nothing in it is followed.
 */
import { AdapterError, McpClient, McpToolError, getJson, setJson, type FetchLike, type Kv, type Lead, type McpState } from "../../../kit/src/index.ts";

export const SYSTEM = "Twenty";
/** The tools this adapter calls. A workspace whose key does not list both cannot be connected. */
export const TOOLS = ["find_records", "create_records"];
/** The most that is read of one answer: a page of at most 20 people with two fields each is far below it. */
const MAX_BYTES = 200_000;
const STATE_MS = 3_600_000;
/** How many people are read to find one by email. */
const FIND_LIMIT = 20;
/** A record's id as Twenty gives it (a UUID), and nothing else is passed on. */
const ID = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(record) : []);

// ---------------------------------------------------------------------------------------------------------------
// The mapping: how a lead becomes Twenty's fields. The one place to change when a real workspace answers otherwise.
// ---------------------------------------------------------------------------------------------------------------

/** People whose primary email is this one, whatever its case. `eq` finds what Twenty stored (lower case); `ilike` an older record typed with capitals. */
export function personFilter(email: string): Record<string, unknown> {
  const lower = email.toLowerCase();
  // % and _ mean "anything" in a pattern: escaped, and every person found is compared again, exactly (findPerson).
  const pattern = lower.replace(/[\\%_]/g, "\\$&");
  return { or: [{ emails: { primaryEmail: { eq: lower } } }, { emails: { primaryEmail: { ilike: pattern } } }] };
}

/** A phone number in the international form Twenty reads without being told a country: + and 8 to 15 digits. Null for any other. */
export function internationalPhone(phone: string | undefined): string | null {
  const digits = (phone ?? "").replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

/** A new person. The first word of the name is the first name and the rest the last name: Twenty has two fields, a lead one. */
export function personRecord(lead: Lead, withPhone: boolean): Record<string, unknown> {
  const [first, ...rest] = lead.customer.name.split(" ");
  const phone = withPhone ? internationalPhone(lead.customer.phone) : null;
  return {
    name: { firstName: first, lastName: rest.join(" ") },
    emails: { primaryEmail: lead.customer.email.toLowerCase() },
    ...(phone ? { phones: { primaryPhoneNumber: phone } } : {}),
  };
}

/** A person's words as Markdown shows them unchanged: what would make a link, a picture, a heading or a list is escaped. */
export const literal = (text: string): string => text.replace(/[\\`*_[\]<>~|]/g, "\\$&").replace(/^(\s*)(#{1,6}\s|[-+]\s|\d+[.)]\s)/gm, "$1\\$2");

/** The note: everything the lead said, so nothing of it depends on a field of the person. Attached by `targetRecordId` (see the top of this file). */
export function noteRecord(personId: string, lead: Lead): Record<string, unknown> {
  const c = lead.customer;
  const lines = [
    `Lead from: ${literal(lead.source)}`,
    `Name: ${literal(c.name)}`,
    `Email: ${literal(c.email)}`,
    ...(c.phone ? [`Phone: ${literal(c.phone)}`] : []),
    ...(lead.company ? [`Company: ${literal(lead.company)}`] : []),
    "",
    literal(lead.message),
    "",
    `Agreed in the chat on ${lead.consent.confirmed_at}: ${literal(lead.consent.statement)}`,
    `BizPlug lead ${lead.lead_id}`,
  ];
  // Two spaces before a line break keep the lines apart.
  return { title: `Lead: ${lead.source}`.slice(0, 120), bodyV2: { markdown: lines.join("  \n") }, targetRecordId: personId };
}

// ---------------------------------------------------------------------------------------------------------------

export type WorkspaceDeps = { fetch: FetchLike; store: Kv; local: boolean };

export class Workspace {
  private client: Promise<McpClient> | undefined;
  private readonly deps: WorkspaceDeps;
  private readonly conn: { id: string; origin: string; key: string };

  constructor(deps: WorkspaceDeps, conn: { id: string; origin: string; key: string }) {
    this.deps = deps;
    this.conn = conn;
  }

  /** One client for this request; what an earlier one learned about the server (never the key) is not asked again. */
  private open(): Promise<McpClient> {
    const kept = `mcp:${this.conn.id}`;
    this.client ??= getJson<McpState>(this.deps.store, kept)
      .catch(() => null)
      .then(
        (resume) =>
          new McpClient({
            url: `${this.conn.origin}/mcp`,
            fetch: this.deps.fetch,
            system: SYSTEM,
            authorization: `Bearer ${this.conn.key}`,
            maxBytes: MAX_BYTES,
            local: this.deps.local,
            ...(resume ? { resume } : {}),
            remember: (state) => setJson(this.deps.store, kept, state, STATE_MS),
          }),
      );
    return this.client;
  }

  /** One of TOOLS, and what it answered as `result`. A tool that reports an error throws McpToolError: it did nothing. */
  private async ask(tool: "find_records" | "create_records", args: Record<string, unknown>): Promise<unknown> {
    const mcp = await this.open();
    const { data, text } = await mcp.call(tool, args, { write: tool === "create_records" });
    let answer: unknown = data;
    if (!answer) {
      try {
        answer = JSON.parse(text);
      } catch {
        answer = null;
      }
    }
    if (!record(answer) || answer.success !== true) throw new AdapterError("upstream_unavailable", `${SYSTEM} answered ${tool} in a form this adapter does not read.`);
    return answer.result;
  }

  /** Which of TOOLS the server does not list for this key. */
  async missing(): Promise<string[]> {
    return (await this.open()).missing(TOOLS);
  }

  /** The smallest read there is: the key works, and its role may read people. */
  async check(): Promise<void> {
    await this.ask("find_records", { objectName: "person", select: ["id"], limit: 1 });
  }

  /**
   * The id of the person with this primary email, whatever its case: the oldest when there are several. Null when
   * there is none. When the workspace has more look-alikes than were read and none of those read is the one, nobody
   * can say, and nothing is made.
   */
  async findPerson(email: string): Promise<string | null> {
    const r = await this.ask("find_records", { objectName: "person", select: ["id", "emails"], filter: personFilter(email), orderBy: [{ createdAt: "AscNullsFirst" }], limit: FIND_LIMIT });
    const found = record(r) ? r : {};
    const lower = email.toLowerCase();
    const same = list(found.records).find((p) => record(p.emails) && typeof p.emails.primaryEmail === "string" && p.emails.primaryEmail.toLowerCase() === lower && typeof p.id === "string" && ID.test(p.id));
    if (same) return same.id as string;
    if (found.hasNextPage === true) throw new AdapterError("upstream_unavailable", `${SYSTEM} could not say whether this person is already there.`);
    return null;
  }

  private async create(objectName: "person" | "note", fields: Record<string, unknown>): Promise<string> {
    const r = await this.ask("create_records", { objectName, records: [fields] });
    const made = (Array.isArray(r) ? list(r) : list(record(r) ? r.records : []))[0];
    if (!made || typeof made.id !== "string" || !ID.test(made.id)) throw new AdapterError("upstream_unavailable", `${SYSTEM} did not say which ${objectName} it made.`);
    return made.id;
  }

  /** A new person, and their id. A phone number Twenty refuses must not lose the lead: it is then left to the note. */
  async createPerson(lead: Lead): Promise<string> {
    if (!internationalPhone(lead.customer.phone)) return this.create("person", personRecord(lead, false));
    try {
      return await this.create("person", personRecord(lead, true));
    } catch (e) {
      // The tool ran and reported an error: it made nothing.
      if (!(e instanceof McpToolError)) throw e;
      return this.create("person", personRecord(lead, false));
    }
  }

  /** The lead as a note on the person. */
  async addNote(personId: string, lead: Lead): Promise<void> {
    await this.create("note", noteRecord(personId, lead));
  }
}
