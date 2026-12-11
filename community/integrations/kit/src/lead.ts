/**
 * The `lead/1` contract (DRAFT, contracts/lead-1.md): a person who asked a business for something, handed to the
 * business's own system (a CRM, a help desk) as that person's record with one message on it.
 *
 *   lead    one per BizPlug lead id, however often it is sent: the person (name, email, optional phone and company),
 *           where it came from, one plain-text message, and the statement the person agreed to in the chat
 *   answer  the system's own reference for the person's record, and whether that record was `created` or `matched`
 *           (one with that email was already there: the message is added, and nothing the business holds is changed)
 *
 * Nothing is read back: there is no call that looks a person up, lists records or answers what the system holds.
 * Nothing is priced, so there is no signed offer. The kit keeps nothing of a lead: under the lead id's name it keeps
 * only the answer (the reference and `created` or `matched`) and a hash that tells a repeat from another lead.
 *
 * BizPlug does not call lead/1 yet.
 */
import { createHash } from "node:crypto";
import { b64u } from "./b64.ts";
import { AdapterError, bad } from "./errors.ts";
import { readCustomer, type Customer } from "./customer.ts";
import { createContractApp, json, plain, within, type Handler } from "./app.ts";
import { placeOnce } from "./once.ts";
import { isoSeconds } from "./stay.ts";
import type { Conn, Kit } from "./kit.ts";

/** BizPlug's own id for a lead: one id, one lead. */
export const LEAD_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** The system's own reference for the person's record, as an adapter answers it. */
export const LEAD_REFERENCE = /^[A-Za-z0-9._:-]{1,128}$/;
/** What became of the person's record (lead/1 §4). */
export const LEAD_RECORDS = ["created", "matched"] as const;
export type LeadRecord = (typeof LEAD_RECORDS)[number];
/** The longest message, source line and consent statement a lead carries. */
export const MAX_LEAD_MESSAGE = 2000;
export const MAX_LEAD_SOURCE = 120;
export const MAX_LEAD_CONSENT = 300;
/** A lead is sent when the person confirmed it: `consent.confirmed_at` is at most this old, and not in the future. */
export const LEAD_CONSENT_MS = 24 * 3600_000;
const CLOCK_SKEW_MS = 5 * 60_000;

const FIELDS = ["lead_id", "customer", "company", "source", "message", "consent"];
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** POST /v1/lead (lead/1 §3): what BizPlug sends once the person confirmed it in the chat. */
export type Lead = {
  /** BizPlug's id for the lead: one id, one lead. */
  lead_id: string;
  customer: Customer;
  /** The organisation the person named, when they named one. */
  company?: string;
  /** One line: where the lead came from (the plug-in and what the person asked for). */
  source: string;
  /** What the person wrote, as plain text, line breaks kept. */
  message: string;
  /** The statement the person agreed to in the chat, and when. */
  consent: { statement: string; confirmed_at: string };
};

/** A long text a person typed: no tags, no control characters, line breaks kept (at most two in a row). "" when it is too long. */
const text = (v: unknown, max: number) => {
  if (typeof v !== "string") return "";
  const t = v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return t.length <= max ? t : "";
};
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const tooLong = (v: unknown, max: number) => typeof v === "string" && v.length > max;

/**
 * A lead, read strictly: every field the contract names and no other, each no longer than the contract allows (a
 * text that is too long is refused, never cut: what reaches the business is what the person confirmed).
 */
export function readLead(body: Record<string, unknown>, now: number = Date.now()): Lead {
  const extra = Object.keys(body).find((k) => !FIELDS.includes(k));
  if (extra) throw bad(`${plain(extra, 40) || "A field"} is not a field of a lead.`);
  if (typeof body.lead_id !== "string" || !LEAD_ID.test(body.lead_id)) throw bad("lead_id must be 8 to 64 letters, digits, _ or -.");
  const c = record(body.customer) ? body.customer : {};
  const odd = Object.keys(c).find((k) => !["name", "email", "phone"].includes(k));
  if (odd) throw bad(`customer.${plain(odd, 40)} is not a field of a lead.`);
  if (tooLong(c.name, 120) || tooLong(c.email, 200) || tooLong(c.phone, 40)) throw bad("customer.name is at most 120 characters, customer.email 200 and customer.phone 40.");
  if (c.phone !== undefined && c.phone !== null && typeof c.phone !== "string") throw bad("customer.phone must be a text.");
  const customer = readCustomer({ customer: { ...c, name: plain(c.name, 120) } });
  if (body.company !== undefined && body.company !== null && (typeof body.company !== "string" || body.company.length > 120)) throw bad("company must be a text of at most 120 characters.");
  const company = plain(body.company, 120);
  if (tooLong(body.source, MAX_LEAD_SOURCE)) throw bad(`source is at most ${MAX_LEAD_SOURCE} characters.`);
  const source = plain(body.source, MAX_LEAD_SOURCE);
  if (!source) throw bad("source is required: one line that says where the lead came from.");
  const message = text(body.message, MAX_LEAD_MESSAGE);
  if (!message) throw bad(`message is required: plain text of at most ${MAX_LEAD_MESSAGE} characters.`);
  const consent = record(body.consent) ? body.consent : {};
  if (tooLong(consent.statement, MAX_LEAD_CONSENT)) throw bad(`consent.statement is at most ${MAX_LEAD_CONSENT} characters.`);
  const statement = plain(consent.statement, MAX_LEAD_CONSENT);
  if (!statement) throw bad("consent.statement is required: what the person agreed to in the chat.");
  const at = typeof consent.confirmed_at === "string" && DATE_TIME.test(consent.confirmed_at) ? Date.parse(consent.confirmed_at) : NaN;
  if (Number.isNaN(at)) throw bad("consent.confirmed_at must be the date and time the person confirmed, such as 2027-03-01T12:00:00Z.");
  if (at > now + CLOCK_SKEW_MS || at < now - LEAD_CONSENT_MS) throw bad("consent.confirmed_at must be within the last 24 hours: a lead is sent when the person confirmed it.");
  return { lead_id: body.lead_id, customer, ...(company ? { company } : {}), source, message, consent: { statement, confirmed_at: isoSeconds(at) } };
}

/** A short name for what a lead says, the email's case aside: a repeat of a lead id has the same one. Nothing of the lead can be read from it. */
export const leadMark = (lead: Lead): string =>
  b64u(createHash("sha256").update(JSON.stringify([lead.customer.email.toLowerCase(), lead.customer.name, lead.customer.phone ?? "", lead.company ?? "", lead.source, lead.message, lead.consent.statement, lead.consent.confirmed_at])).digest().subarray(0, 16));

export type LeadAdapter<T extends object> = {
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /**
   * Hands the lead to the business's system: finds the person's record by email (any case) or makes one, adds the
   * message to it, and answers the system's own reference for the record and which of the two happened. A record
   * that was already there keeps every field it has. Throw AdapterError("unavailable") only when certainly nothing
   * was made: the lead may then be sent again at once. Called once per lead id.
   */
  deliver: (conn: Conn<T>, lead: Lead) => Promise<{ reference: string; record: LeadRecord }>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  deadlines?: { read: number; write: number };
};

/** lead/1's routes. BizPlug's signature is required on every call. */
export function createLeadApp<T extends object>(kit: Kit<T>, adapter: LeadAdapter<T>): Handler {
  async function lead(conn: Conn<T>, body: Record<string, unknown>): Promise<Response> {
    const request = readLead(body, kit.now());
    const answer = await placeOnce(kit.store, {
      // A name only this adapter's key can make: a copy of the store does not say which lead ids were sent.
      key: kit.secrets.name("lead", conn.id, request.lead_id),
      // The same id with another person or message is refused, never sent as a second lead.
      method: leadMark(request),
      expired: false,
      name: kit.cfg.name,
      work: async () => {
        const made = await adapter.deliver(conn, request);
        if (typeof made.reference !== "string" || !LEAD_REFERENCE.test(made.reference) || !(LEAD_RECORDS as readonly unknown[]).includes(made.record)) throw new AdapterError("upstream_unavailable", "The system did not say where it put the lead.");
        return { reference: made.reference, record: made.record };
      },
    }).catch((e) => {
      if (e instanceof AdapterError && e.message.includes("another way")) throw bad("This lead_id was already sent with other details.");
      if (e instanceof AdapterError && e.message.includes("being placed")) throw new AdapterError("upstream_unavailable", "This lead is being sent; try again shortly.", 5);
      throw e;
    });
    return json(200, { state: "received", lead_id: request.lead_id, ...answer });
  }

  return createContractApp<T>(kit, {
    contract: "lead/1",
    signed: ["/v1/"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    deadlines: adapter.deadlines,
    route(conn, m, path, _url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/lead" && m === "POST") return within(d.write, lead(conn, body));
      return null;
    },
  });
}
