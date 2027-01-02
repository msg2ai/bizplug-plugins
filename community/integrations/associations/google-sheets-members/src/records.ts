/** What the rows say, in track/1's words. Used by the answers (app.ts) and by the check page, so what an organization sees before connecting is what BizPlug will get. */
import { createHash } from "node:crypto";
import { addDays, zonedToUtc } from "../../../kit/src/index.ts";
import { dateOf, isEmail, momentOf, textOf, websiteOf } from "./cells.ts";
import { RUNNING, membershipState, wordKey, type FieldKey } from "./convention.ts";
import type { Columns } from "./sheet.ts";

export type Listing = { id: string; name: string; category?: string; description?: string; website?: string; email?: string; phone?: string };
export type Level = { id: string; name: string; description?: string; dues: unknown; period?: string; open: boolean };
export type Event = { id: string; name: string; start: string; end?: string; location?: string; open: boolean; from: number; until: number };

export const DIRECTORY: FieldKey[] = ["listed", "company", "category", "about", "website", "public_email", "public_phone"];
export const LEVELS: FieldKey[] = ["level_name", "level_description", "level_dues", "level_period", "level_open"];
export const EVENTS: FieldKey[] = ["event_name", "event_start", "event_end", "event_location", "event_public", "event_open"];

const short = (...parts: string[]) => createHash("sha256").update(parts.join("\u001f")).digest("hex").slice(0, 20);

/** A membership's state: from its Status, or, in a sheet without that column, from the date it runs until (that day included). */
export function stateOf(status: unknown, due: unknown, o: { byStatus: boolean; words: Record<string, string>; today: string }): string {
  if (o.byStatus) return membershipState(textOf(status, 60), o.words);
  const date = dateOf(due);
  return date === undefined ? "none" : date >= o.today ? "active" : "lapsed";
}

/** The members to list, by name: the box ticked, the membership running, a name to show. Nothing but the published columns is in it. */
export function listingsOf(c: Columns, o: { words: Record<string, string>; today: string; id: (name: string, nth: number) => string }): Listing[] {
  const out: Listing[] = [];
  const seen = new Map<string, number>();
  for (let row = 1; row < c.rows; row++) {
    // Only a ticked box is a yes. "yes", "x" or TRUE typed as text may be about something else.
    if (c.at("listed", row) !== true || !RUNNING.includes(stateOf(c.at("status", row), c.at("renewal_due", row), { ...o, byStatus: c.has("status") }))) continue;
    const name = textOf(c.at("company", row), 120);
    if (!name) continue;
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    const category = textOf(c.at("category", row), 80);
    const description = textOf(c.at("about", row), 500);
    const website = websiteOf(textOf(c.at("website", row), 300));
    const email = textOf(c.at("public_email", row), 200);
    const phone = textOf(c.at("public_phone", row), 40);
    out.push({ id: o.id(name, nth), name, ...(category ? { category } : {}), ...(description ? { description } : {}), ...(website ? { website } : {}), ...(isEmail(email) ? { email } : {}), ...(phone ? { phone } : {}) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** A category's id: its words in plain letters, or a short mark when it is written in another script. */
export function categoryId(label: string): string {
  const latin = wordKey(label).normalize("NFKD").replace(/\p{M}+/gu, "");
  const slug = latin.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  return slug && !/[^\u0000-\u007f]/.test(latin) ? slug : `c-${short(wordKey(label))}`;
}

export function levelsOf(c: Columns, connection: string): Level[] {
  const out: Level[] = [];
  for (let row = 1; row < c.rows; row++) {
    const name = textOf(c.at("level_name", row), 120);
    const id = `lv_${short(connection, name)}`;
    if (!name || out.some((l) => l.id === id)) continue;
    const description = textOf(c.at("level_description", row), 500);
    const period = textOf(c.at("level_period", row), 40);
    out.push({ id, name, ...(description ? { description } : {}), dues: c.at("level_dues", row), ...(period ? { period } : {}), open: c.at("level_open", row) === true });
  }
  return out.slice(0, 100);
}

/** The events ticked as public, soonest first, past ones too: `until` says when each is over. */
export function eventsOf(c: Columns, connection: string): Event[] {
  const out: Event[] = [];
  const zone = c.zone || "UTC";
  // A date alone begins with its day and is over with it.
  const from = (m: string) => (m.length > 10 ? Date.parse(m) : zonedToUtc(m, 0, zone));
  const until = (m: string) => (m.length > 10 ? Date.parse(m) : zonedToUtc(addDays(m, 1), 0, zone));
  for (let row = 1; row < c.rows; row++) {
    if (c.at("event_public", row) !== true) continue;
    const name = textOf(c.at("event_name", row), 160);
    const start = momentOf(c.at("event_start", row), c.zone);
    // Letters and digits only: the id comes back as a request's reference.
    const id = `ev${short(connection, name, start ?? "")}`;
    if (!name || !start || out.some((e) => e.id === id)) continue;
    const said = momentOf(c.at("event_end", row), c.zone);
    const end = said && until(said) > from(start) ? said : undefined;
    const location = textOf(c.at("event_location", row), 200);
    out.push({ id, name, start, ...(end ? { end } : {}), ...(location ? { location } : {}), open: c.at("event_open", row) === true, from: from(start), until: until(end ?? start) });
  }
  return out.sort((a, b) => a.from - b.from);
}
