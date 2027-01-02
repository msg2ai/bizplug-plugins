/**
 * The convention: which tab and which column is what. An organization keeps its own spreadsheet; a column is found by
 * its heading in row 1, wherever it stands. The tabs and most headings are the Airtable adapter's
 * (../../airtable-members/README.md), so a list can move from one to the other.
 *
 * Two rules keep a private column private:
 *   - a column that would be shown to anyone is used only under the convention's own heading, or when the organization
 *     picked it. Other usual headings ("Membership no.", "Expiry date") are recognised for the private ones alone;
 *   - the member number and the email, which open a look-up together, can never also be a published column.
 */
import { cap } from "../../../kit/src/index.ts";
import { headingKey } from "./cells.ts";

export const TABS = { members: "Members", levels: "Levels", events: "Events", requests: "Requests" } as const;
export type TabKey = keyof typeof TABS;
export const TAB_KEYS = Object.keys(TABS) as TabKey[];

export type Field = {
  key: string;
  tab: TabKey;
  /** The convention's heading. */
  name: string;
  /** What the cells hold: for the ready-made spreadsheet, the check page and the README. */
  kind: "text" | "date" | "time" | "tick" | "number" | "choice";
  help: string;
  /** Shown to anyone (a directory listing, an event, a level). Never recognised by another heading. */
  published?: true;
  /** Other usual headings, as headingKey writes them. */
  also?: string[];
  /** The words of a `choice`. */
  words?: string[];
};

/** Every column, in the order a connection token relies on: new ones go at the end. */
export const FIELDS = [
  { key: "number", tab: "members", name: "Member number", kind: "text", help: "The number or code you gave the member. With the email it opens a look-up; never shown.", also: ["member no", "member id", "member nr", "membership number", "membership no", "membership id", "membership nr", "member code", "رقم العضوية", "رقم العضو"] },
  { key: "email", tab: "members", name: "Email", kind: "text", help: "The email you have on record. A look-up is answered only to someone who knows it; never shown.", also: ["e mail", "email address", "e mail address", "member email", "contact email", "البريد الإلكتروني", "البريد الالكتروني", "الإيميل", "الايميل"] },
  { key: "status", tab: "members", name: "Status", kind: "choice", help: "Active, Lapsed, Pending, Pending renewal, Pending upgrade or Suspended. Without this column a membership is active until its renewal date.", also: ["membership status", "member status", "الحالة", "حالة العضوية"], words: ["Active", "Pending", "Pending renewal", "Pending upgrade", "Lapsed", "Suspended"] },
  { key: "level", tab: "members", name: "Level", kind: "text", help: "The member's membership level. Told to the member in a look-up.", also: ["membership level", "member level", "membership type", "tier", "plan", "نوع العضوية", "فئة العضوية", "مستوى العضوية"] },
  { key: "renewal_due", tab: "members", name: "Renewal due", kind: "date", help: "The date the membership runs until. Told to the member in a look-up.", also: ["renewal date", "expiry date", "expiry", "expires", "expires on", "expiration date", "valid until", "membership expires", "تاريخ الانتهاء", "تاريخ انتهاء العضوية", "تاريخ التجديد"] },
  { key: "listed", tab: "members", name: "List in directory", kind: "tick", help: "Tick it when the member agreed to be in the public directory. Only a ticked box lists anyone.", published: true },
  { key: "company", tab: "members", name: "Company", kind: "text", help: "The name shown in the directory.", published: true },
  { key: "category", tab: "members", name: "Category", kind: "text", help: "Shown in the directory; people can filter by it.", published: true },
  { key: "about", tab: "members", name: "About", kind: "text", help: "A sentence or two, shown in the directory.", published: true },
  { key: "website", tab: "members", name: "Website", kind: "text", help: "Shown in the directory as a link.", published: true },
  { key: "public_email", tab: "members", name: "Public email", kind: "text", help: "The address the member wants published. Not the Email column.", published: true },
  { key: "public_phone", tab: "members", name: "Public phone", kind: "text", help: "The phone number the member wants published.", published: true },
  { key: "level_name", tab: "levels", name: "Name", kind: "text", help: "The membership level's name.", published: true },
  { key: "level_description", tab: "levels", name: "Description", kind: "text", help: "Who it is for, what it gives.", published: true },
  { key: "level_dues", tab: "levels", name: "Dues", kind: "number", help: "A plain number, in the currency you give when you connect. For information: nothing is paid through BizPlug.", published: true },
  { key: "level_period", tab: "levels", name: "Period", kind: "text", help: "What the dues are for, such as Yearly.", published: true },
  { key: "level_open", tab: "levels", name: "Open to applications", kind: "tick", help: "Tick it to let people apply for this level.", published: true },
  { key: "event_name", tab: "events", name: "Name", kind: "text", help: "The event's name.", published: true },
  { key: "event_start", tab: "events", name: "Starts", kind: "time", help: "The date, or the date and time, in this spreadsheet's time zone.", published: true },
  { key: "event_end", tab: "events", name: "Ends", kind: "time", help: "Optional.", published: true },
  { key: "event_location", tab: "events", name: "Location", kind: "text", help: "Where it is.", published: true },
  { key: "event_public", tab: "events", name: "Public", kind: "tick", help: "Tick it to show the event to anyone. Only a ticked event is shown.", published: true },
  { key: "event_open", tab: "events", name: "Registration open", kind: "tick", help: "Tick it to let people ask for a seat.", published: true },
  { key: "request_id", tab: "requests", name: "Request ID", kind: "text", help: "Written by BizPlug, to find this row again. Please leave it as it is.", also: [] },
  { key: "request_status", tab: "requests", name: "Status", kind: "choice", help: "Yours to change as you work. The person sees it when they ask where their request stands.", also: [], words: ["Received", "In review", "Approved", "Declined", "Closed", "Withdrawn"] },
  { key: "request_kind", tab: "requests", name: "Kind", kind: "text", help: "Membership application, Enquiry or Seat at an event.", also: [] },
  { key: "request_received", tab: "requests", name: "Received", kind: "time", help: "When the request came in.", also: [] },
  { key: "request_name", tab: "requests", name: "Name", kind: "text", help: "Who asks.", also: [] },
  { key: "request_email", tab: "requests", name: "Email", kind: "text", help: "Where to answer.", also: [] },
  { key: "request_phone", tab: "requests", name: "Phone", kind: "text", help: "When they gave one.", also: [] },
  { key: "request_level", tab: "requests", name: "Level", kind: "text", help: "The level applied for.", also: [] },
  { key: "request_topic", tab: "requests", name: "Topic", kind: "text", help: "What it is about, in a line.", also: [] },
  { key: "request_message", tab: "requests", name: "Message", kind: "text", help: "What they wrote.", also: [] },
  { key: "request_reference", tab: "requests", name: "Reference", kind: "text", help: "The event, or a number they gave.", also: [] },
] as const satisfies readonly Field[];
export type FieldKey = (typeof FIELDS)[number]["key"];
export const KEYS = FIELDS.map((f) => f.key) as FieldKey[];
export const fieldOf = (key: FieldKey): Field => FIELDS.find((f) => f.key === key)!;
export const fieldsOf = (tab: TabKey): Field[] => FIELDS.filter((f) => f.tab === tab);

/** A tab as the spreadsheet has it: its id stays when it is renamed. Headings are row 1, "" where a cell is empty. */
export type Tab = { id: number; title: string; headings: string[]; columns?: number; rtl?: boolean };
/** What was found: each used tab's id, and each used column's heading. A column that is not here is never read. */
export type Mapping = { tabs: Partial<Record<TabKey, number>>; heads: Partial<Record<FieldKey, string>> };
/** What the organization picked itself. "-": do not use this column. */
export type Choices = { tabs?: Partial<Record<TabKey, number>>; heads?: Partial<Record<FieldKey, string>> };
export type Resolved = {
  map: Mapping;
  /** What stands in the way of connecting. */
  problems: string[];
  /** Why a part is not on, in the organization's words. A part that is on is not here. */
  off: Partial<Record<"directory" | "levels" | "events" | "requests", string>>;
};

/** Where a heading stands: one place, none, or two (then nobody guesses). */
export function placesOf(tab: Tab, heading: string): number[] {
  const key = headingKey(heading);
  return key ? tab.headings.flatMap((h, i) => (headingKey(h) === key ? [i] : [])) : [];
}

const REQUIRED: Record<Exclude<TabKey, "members">, FieldKey[]> = {
  levels: ["level_name"],
  events: ["event_name", "event_start", "event_public"],
  requests: ["request_id", "request_status", "request_kind", "request_name", "request_email", "request_message"],
};
const DIRECTORY: FieldKey[] = ["listed", "company", "category", "about", "website", "public_email", "public_phone"];
const PRIVATE: FieldKey[] = ["number", "email"];
const listed = (keys: FieldKey[]) => keys.map((k) => fieldOf(k).name).join(", ");

/** The mapping for a spreadsheet: the organization's choices, else the convention's headings, else usual names. */
export function resolve(tabs: Tab[], choices: Choices): Resolved {
  const problems: string[] = [];
  const off: Resolved["off"] = {};
  const map: Mapping = { tabs: {}, heads: {} };

  /** The heading a field is found under in a tab, or undefined. */
  const find = (f: Field, tab: Tab, say: (problem: string) => void): string | undefined => {
    const asked = choices.heads?.[f.key as FieldKey];
    if (asked === "-") return undefined;
    for (const name of asked ? [asked] : [f.name, ...(f.also ?? [])]) {
      const places = placesOf(tab, name);
      if (places.length > 1) return void say(`The "${cap(tab.title, 60)}" tab has two columns called "${cap(name, 60)}": rename one, so it is clear which to use.`);
      if (places.length) return headingKey(tab.headings[places[0]]) === headingKey(f.name) ? f.name : tab.headings[places[0]].trim();
    }
    if (asked) say(`The "${cap(tab.title, 60)}" tab has no column called "${cap(asked, 60)}".`);
    return undefined;
  };
  const quiet = () => undefined;

  const found: Partial<Record<TabKey, Tab>> = {};
  for (const key of TAB_KEYS) {
    const asked = choices.tabs?.[key];
    if (asked === -1) continue;
    found[key] = tabs.find((t) => (asked === undefined ? headingKey(t.title) === headingKey(TABS[key]) : t.id === asked));
  }
  if (!found.members && choices.tabs?.members === undefined) {
    // Called something else: the one tab that has a member number and an email.
    const likely = tabs.filter((t) => !Object.values(found).includes(t) && PRIVATE.every((k) => find(fieldOf(k), t, quiet)));
    if (likely.length === 1) found.members = likely[0];
    // One tab and nothing else: there is nothing to pick, only its columns.
    else if (tabs.length === 1 && !Object.values(found).includes(tabs[0])) found.members = tabs[0];
  }

  for (const key of TAB_KEYS) {
    const tab = found[key];
    if (!tab) continue;
    map.tabs[key] = tab.id;
    for (const f of fieldsOf(key)) {
      const heading = find(f, tab, (p) => problems.includes(p) || problems.push(p));
      if (heading) map.heads[f.key as FieldKey] = heading;
    }
  }

  const drop = (keys: FieldKey[]) => keys.forEach((k) => delete map.heads[k]);
  const missing = (keys: FieldKey[]) => keys.filter((k) => !map.heads[k]);

  const members = found.members;
  if (!members) {
    problems.push(`No tab is called "${TABS.members}", and no single tab has both a member number and an email. Pick the tab your members are in.`);
    off.directory = "Needs the tab your members are in.";
  } else {
    // The two that open a look-up are never also shown, whatever was picked.
    for (const k of DIRECTORY) {
      const same = map.heads[k] && PRIVATE.find((p) => map.heads[p] && headingKey(map.heads[p]!) === headingKey(map.heads[k]!));
      if (same) {
        problems.push(`"${cap(map.heads[k]!, 60)}" opens a look-up, so it is never shown: pick another column for ${fieldOf(k).name}, or none.`);
        delete map.heads[k];
      }
    }
    const need = missing(PRIVATE);
    if (need.length) problems.push(`The "${cap(members.title, 60)}" tab needs ${need.length > 1 ? "columns" : "a column"} for ${listed(need)}.`);
    if (!map.heads.status && !map.heads.renewal_due) problems.push(`The "${cap(members.title, 60)}" tab needs a Status column, or a Renewal due column to tell from.`);
    const without = missing(["listed", "company"]);
    if (without.length) {
      off.directory = `The "${cap(members.title, 60)}" tab has no ${without.map((k) => `"${fieldOf(k).name}"`).join(" and no ")} column.`;
      drop(DIRECTORY);
    }
  }
  for (const key of ["levels", "events", "requests"] as const) {
    const without = map.tabs[key] === undefined ? null : missing(REQUIRED[key]);
    if (without && !without.length) continue;
    off[key] = without ? `The "${cap(found[key]!.title, 60)}" tab has no ${without.map((k) => `"${fieldOf(k).name}"`).join(", ")} column.` : `There is no "${TABS[key]}" tab.`;
    delete map.tabs[key];
    drop(fieldsOf(key).map((f) => f.key as FieldKey));
  }
  return { map, problems, off };
}

/** Where a column stands, or undefined when it is not used, gone, or there twice. */
export function place(map: Mapping, tabs: Tab[], key: FieldKey): { tab: Tab; col: number } | undefined {
  const heading = map.heads[key];
  const tab = tabs.find((t) => t.id === map.tabs[fieldOf(key).tab]);
  if (!heading || !tab) return undefined;
  const at = placesOf(tab, heading);
  return at.length === 1 ? { tab, col: at[0] } : undefined;
}

/** The columns each part cannot do without; null for a part that is not on. */
export function requiredBy(map: Mapping) {
  const state: FieldKey[] = map.heads.status ? ["status"] : ["renewal_due"];
  const tab = (key: Exclude<TabKey, "members">) => (map.tabs[key] === undefined ? null : REQUIRED[key]);
  return { lookup: [...PRIVATE, ...state], directory: map.heads.listed ? (["listed", "company", ...state] as FieldKey[]) : null, levels: tab("levels"), events: tab("events"), requests: tab("requests") };
}

/** A mapping as a connection token carries it: 1 is the convention's own heading, 0 a column that is not used. */
export type Packed = { t: (number | null)[]; h: (string | 0 | 1)[] };
export function pack(map: Mapping): Packed {
  const h = KEYS.map((k) => (map.heads[k] === undefined ? 0 : map.heads[k] === fieldOf(k).name ? 1 : map.heads[k]!));
  while (h.length && h[h.length - 1] === 0) h.pop();
  return { t: TAB_KEYS.map((k) => map.tabs[k] ?? null), h };
}
export function unpack(p: Packed): Mapping {
  const map: Mapping = { tabs: {}, heads: {} };
  TAB_KEYS.forEach((k, i) => typeof p.t[i] === "number" && (map.tabs[k] = p.t[i]!));
  KEYS.forEach((k, i) => p.h[i] && (map.heads[k] = p.h[i] === 1 ? fieldOf(k).name : String(p.h[i])));
  return map;
}

/** The states of a membership (track/1 §5) an organization's own word can be given. */
export const STATES = { active: "Active", pending_new: "Pending", pending_renewal: "Pending renewal", pending_upgrade: "Pending upgrade", lapsed: "Lapsed", suspended: "Suspended" } as const;
export type State = keyof typeof STATES;
/** The states the directory lists: a membership that is running. */
export const RUNNING: string[] = ["active", "pending_renewal", "pending_upgrade"];
const USUAL: Record<string, string> = { active: "active", current: "active", lapsed: "lapsed", expired: "lapsed", pending: "pending_new", "pending new": "pending_new", applied: "pending_new", "pending renewal": "pending_renewal", "pending upgrade": "pending_upgrade", suspended: "suspended", none: "none", فعال: "active", فعالة: "active", نشط: "active", نشطة: "active", ساري: "active", سارية: "active", منتهي: "lapsed", منتهية: "lapsed", موقوف: "suspended", موقوفة: "suspended" };
export const wordKey = (word: string) => word.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
/** True when nobody has said what a status word means: neither the usual words nor the organization. */
export const unknownWord = (word: string, words: Record<string, string>) => Boolean(wordKey(word)) && !Object.hasOwn(words, wordKey(word)) && !Object.hasOwn(USUAL, wordKey(word).replace(/[_-]+/g, " "));

/** A Status cell in track/1's words: what the organization said it means, the usual words, else its own in snake case. */
export function membershipState(word: string, words: Record<string, string>): string {
  const w = wordKey(word);
  if (Object.hasOwn(words, w)) return words[w];
  const usual = w.replace(/[_-]+/g, " ");
  if (Object.hasOwn(USUAL, usual)) return USUAL[usual];
  return w.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "none";
}

/** A request's Status in track/1's states. Empty: a request nobody has touched yet. */
export function requestState(word: string): string {
  const w = wordKey(word).replace(/[^a-z]+/g, " ").trim();
  if (!wordKey(word) || w === "received" || w === "new") return "received";
  if (["approved", "accepted", "confirmed"].includes(w)) return "approved";
  if (["declined", "rejected", "refused"].includes(w)) return "declined";
  if (w === "withdrawn") return "withdrawn";
  if (["closed", "done", "answered"].includes(w)) return "closed";
  // In review, in progress, or the organization's own word for it.
  return "under_review";
}

/** What can be asked for, and the word written in the Kind column. */
export const KINDS = { membership_application: "Membership application", enquiry: "Enquiry", event_seat: "Seat at an event" } as const;
export type Kind = keyof typeof KINDS;
