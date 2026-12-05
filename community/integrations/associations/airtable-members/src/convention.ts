/**
 * The field-mapping convention: which Airtable tables and fields hold what track/1 answers (README: The base). An
 * organization may rename any table or field with `field_names` (`key = Name`, one a line, such as
 * `members_table = People` or `number = Membership ID`); everything else has a default. Every name is checked against the base's own schema at connect, and only
 * what is found is ever read or written. Pure functions: nothing here calls Airtable.
 */
import { bad } from "../../../kit/src/index.ts";
import { cap, plain } from "../../../kit/src/index.ts";
import type { AtField, AtTable } from "./airtable.ts";

/** Each key the convention knows, its default field name, and where it lives. */
export const FIELDS = {
  // Members: the look-up (never shown) and the membership.
  number: { table: "members", name: "Member number" },
  email: { table: "members", name: "Email" },
  status: { table: "members", name: "Status" },
  level: { table: "members", name: "Level" },
  renewal_due: { table: "members", name: "Renewal due" },
  // Members: the directory. Only these are ever read for it, and only for members whose opt-in is ticked.
  listed: { table: "members", name: "List in directory" },
  company: { table: "members", name: "Company" },
  category: { table: "members", name: "Category" },
  about: { table: "members", name: "About" },
  website: { table: "members", name: "Website" },
  public_email: { table: "members", name: "Public email" },
  public_phone: { table: "members", name: "Public phone" },
  // Levels: what a membership costs and whether it takes applications.
  level_name: { table: "levels", name: "Name" },
  level_description: { table: "levels", name: "Description" },
  level_dues: { table: "levels", name: "Dues" },
  level_period: { table: "levels", name: "Period" },
  level_open: { table: "levels", name: "Open to applications" },
  // Requests: one record per application or enquiry, for the organization to review.
  request_id: { table: "requests", name: "Request ID" },
  request_kind: { table: "requests", name: "Kind" },
  request_status: { table: "requests", name: "Status" },
  request_level: { table: "requests", name: "Level" },
  request_name: { table: "requests", name: "Name" },
  request_email: { table: "requests", name: "Email" },
  request_phone: { table: "requests", name: "Phone" },
  request_topic: { table: "requests", name: "Topic" },
  request_message: { table: "requests", name: "Message" },
  request_reference: { table: "requests", name: "Reference" },
} as const;
export type FieldKey = keyof typeof FIELDS;
export type TableKey = "members" | "levels" | "requests";

export const TABLES: Record<TableKey, string> = { members: "Members", levels: "Levels", requests: "Requests" };

/** Fields the adapter puts in a formula: a `}` in their name could not be written there. */
const IN_FORMULA: FieldKey[] = ["number", "status", "listed", "request_id"];
/** Field types that hold a record id, not a name: never passed on as text. */
const LINKS = new Set(["multipleRecordLinks", "singleCollaborator", "multipleCollaborators", "multipleAttachments", "button"]);

/** What a connection keeps of the base: each table's id and the names of the fields found, by key. */
export type Mapping = {
  members: string;
  levels?: string;
  requests?: string;
  fields: Partial<Record<FieldKey, string>>;
};

/** The keys that name a table in `field_names` rather than a field. */
const TABLE_KEYS: Record<string, TableKey> = { members_table: "members", levels_table: "levels", requests_table: "requests" };

/**
 * `field_names`: `key = Name` per line (or `;` between them), a table (`members_table`, `levels_table`,
 * `requests_table`) or a field of the convention. Unknown keys are refused, so a typo is seen.
 */
export function readOverrides(text: string): { tables: Partial<Record<TableKey, string>>; fields: Partial<Record<FieldKey, string>> } {
  const out: Partial<Record<FieldKey, string>> = {};
  const tables: Partial<Record<TableKey, string>> = {};
  if (!text) return { tables, fields: out };
  if (text.length > 4000) throw bad("field_names is too long.");
  for (const raw of text.split(/[\n;]/)) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf("=");
    const key = (at > 0 ? line.slice(0, at) : "").trim().toLowerCase();
    const name = at > 0 ? line.slice(at + 1).trim() : "";
    if (!(key in FIELDS) && !(key in TABLE_KEYS)) throw bad(`field_names: "${cap(line, 60)}" is not "key = Name" with a key from the README (such as members_table, number, email, status, company).`);
    if (!name || name.length > 100) throw bad(`field_names: give a name for ${key}.`);
    if (key in TABLE_KEYS) tables[TABLE_KEYS[key]] = name;
    else out[key as FieldKey] = name;
  }
  return { tables, fields: out };
}

const findTable = (tables: AtTable[], want: string) => tables.find((t) => t.id === want) ?? tables.find((t) => t.name.trim().toLowerCase() === want.trim().toLowerCase());
const findField = (t: AtTable, want: string) => t.fields.find((f) => f.name.trim().toLowerCase() === want.trim().toLowerCase());

/**
 * The mapping for a base, checked against its schema. Members must have a number, an email and a status; the
 * directory is on only with a checkbox opt-in and a company name; requests only with a Requests table holding the
 * fields a request needs. A field named in `field_names` that is not there is an error; a default that is not there
 * is simply left out.
 */
export function resolve(tables: AtTable[], names: { members: string; levels: string; requests: string }, overrides: Partial<Record<FieldKey, string>>): Mapping {
  const members = findTable(tables, names.members);
  if (!members) throw bad(`No table is called "${cap(names.members, 60)}" in this base. Name the members table in field_names (members_table = ...), or call it Members.`);
  const levels = findTable(tables, names.levels);
  const requests = findTable(tables, names.requests);
  const byKey: Record<TableKey, AtTable | undefined> = { members, levels, requests };
  const fields: Partial<Record<FieldKey, string>> = {};
  const types: Partial<Record<FieldKey, AtField>> = {};
  for (const key of Object.keys(FIELDS) as FieldKey[]) {
    const def = FIELDS[key];
    const table = byKey[def.table];
    const asked = overrides[key];
    const f = table ? findField(table, asked ?? def.name) : undefined;
    if (asked && !f) throw bad(`field_names: no field is called "${cap(asked, 60)}" in the ${table ? `"${table.name}"` : def.table} table${table ? "" : " (that table is not in the base)"}.`);
    if (!f) continue;
    if (IN_FORMULA.includes(key) && /[{}]/.test(f.name)) throw bad(`The field "${cap(f.name, 60)}" has a { or } in its name; rename it in Airtable.`);
    fields[key] = f.name;
    types[key] = f;
  }
  for (const key of ["number", "email", "status"] as const) if (!fields[key]) throw bad(`The "${members.name}" table needs a field "${FIELDS[key].name}" (or name yours with field_names: ${key} = ...).`);
  for (const key of ["number", "email", "status", "level", "category", "company", "level_name", "level_period"] as const) {
    if (types[key] && LINKS.has(types[key]!.type)) throw bad(`The field "${types[key]!.name}" is a ${types[key]!.type} field, which holds record ids, not text: use a lookup or text field for ${key}.`);
  }
  // The directory: only with an explicit opt-in, a checkbox each member (or the organization for them) ticks.
  if (fields.listed && types.listed!.type !== "checkbox") throw bad(`"${fields.listed}" must be a checkbox field: it is each member's agreement to be listed.`);
  if (!fields.listed || !fields.company) for (const k of ["listed", "company", "category", "about", "website", "public_email", "public_phone"] as const) delete fields[k];
  // Requests: only into a table that can hold one.
  const canRequest = Boolean(requests && fields.request_id && fields.request_kind && fields.request_status && fields.request_email && fields.request_name && fields.request_message);
  if (!canRequest) for (const k of Object.keys(FIELDS) as FieldKey[]) if (FIELDS[k].table === "requests") delete fields[k];
  if (!levels || !fields.level_name) for (const k of Object.keys(FIELDS) as FieldKey[]) if (FIELDS[k].table === "levels") delete fields[k];
  return {
    members: members.id,
    ...(levels && fields.level_name ? { levels: levels.id } : {}),
    ...(canRequest ? { requests: requests!.id } : {}),
    fields,
  };
}

/**
 * A text as an Airtable formula string literal. Airtable documents no escape rule for formula strings, so the
 * adapter never relies on one: a value with a quote, a backslash or a control character is refused, not escaped.
 * Every value the adapter puts in a formula (a track/1 reference, a request key) cannot hold one anyway.
 */
export function literal(v: string): string {
  if (/["'\\\u0000-\u001f\u007f]/.test(v) || v.length > 200) throw bad("That value cannot be looked up.");
  return `"${v}"`;
}
/** A field in a formula, as text whatever its type (a number, an autonumber): `{Name}&""`. */
export const asText = (name: string) => `({${name}}&"")`;

/** A cell as one line of text: a string, a number, a select's name; a lookup's or multiple select's values joined. */
export function textOf(v: unknown, max: number): string {
  if (typeof v === "string") return plain(v, max);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { name?: unknown }).name === "string") return plain((v as { name: string }).name, max);
  if (Array.isArray(v)) return cap(v.map((x) => (typeof x === "string" && /^rec[A-Za-z0-9]{14}$/.test(x) ? "" : textOf(x, max))).filter(Boolean).join(", "), max);
  return "";
}

/** A date cell (`2027-06-30`) or a date-time cell's date, or undefined. */
export const dateOf = (v: unknown): string | undefined => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : Array.isArray(v) && v.length === 1 ? dateOf(v[0]) : undefined);

/** A website cell as a link: https or http, no user or password; a bare host gets https. */
export function websiteOf(text: string): string {
  if (!text) return "";
  const withScheme = /^https?:\/\//i.test(text) ? text : /^[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(text) ? `https://${text}` : "";
  try {
    const u = new URL(withScheme);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? cap(u.toString(), 300) : "";
  } catch {
    return "";
  }
}

/** A member's Status in track/1's lookup states: the usual words, else the organization's own word in snake case. */
export function membershipState(v: string): string {
  const s = v.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  if (!s) return "none";
  const known: Record<string, string> = { active: "active", current: "active", lapsed: "lapsed", expired: "lapsed", pending: "pending_new", pending_new: "pending_new", applied: "pending_new", pending_renewal: "pending_renewal", pending_upgrade: "pending_upgrade", suspended: "suspended", none: "none" };
  return known[s] ?? s.slice(0, 40);
}

/** Statuses the directory lists: a membership that is running. */
export const LISTED = ["active", "current", "pending renewal", "pending upgrade"];

/** A request's Status in track/1's states. Empty is a request nobody has touched yet. */
export function requestState(v: string): string {
  const s = v.trim().toLowerCase().replace(/[^a-z]+/g, " ").trim();
  if (!s || s === "received" || s === "new") return "received";
  if (["approved", "accepted"].includes(s)) return "approved";
  if (["declined", "rejected"].includes(s)) return "declined";
  if (s === "withdrawn") return "withdrawn";
  if (["closed", "done", "answered"].includes(s)) return "closed";
  // In review, in progress, or the organization's own word for it.
  return "under_review";
}

/** The words the adapter writes into a request's Kind and Status. */
export const KIND_LABEL: Record<string, string> = { membership_application: "Membership application", enquiry: "Enquiry" };
export const STATUS_LABEL = { received: "Received", withdrawn: "Withdrawn" } as const;
