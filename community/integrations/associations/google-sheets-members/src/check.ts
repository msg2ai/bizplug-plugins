/**
 * A spreadsheet looked over before it is connected: what will work, what stands in the way, and what each column is
 * used for. In the organization's words and with the rows as its spreadsheet numbers them. Nothing here is kept.
 */
import { REFERENCE, toMinor } from "../../../kit/src/index.ts";
import { column, dateOf, isEmail, numberKey, textOf, websiteOf } from "./cells.ts";
import { FIELDS, RUNNING, place, requiredBy, unknownWord, wordKey, type FieldKey, type Resolved } from "./convention.ts";
import { DIRECTORY, eventsOf, levelsOf, listingsOf, stateOf, type Listing } from "./records.ts";
import type { Columns, Layout } from "./sheet.ts";

export type Part = "lookup" | "directory" | "events" | "requests";
/** public: anyone can see it. choice: the box that puts a member there. lookup: only to answer the member. never: not read. */
export type Use = "public" | "choice" | "lookup" | "never";
export type Report = {
  parts: { key: Part; on: boolean; says: string }[];
  /** fix: something is lost until it is put right. note: as it should be, and good to know. */
  findings: { weight: "fix" | "note"; text: string }[];
  /** The members' tab, column by column, with one listed member's published cells. */
  columns: { letter: string; heading: string; use: Use; sample?: string }[];
  sampleRow?: number;
  otherTabs: string[];
  /** Status words that are not among the usual ones, the most used first. */
  words: { word: string; count: number; means: string }[];
  preview: Listing[];
};

const SHOWN_ROWS = 5;
/** Rows as the spreadsheet numbers them: the first member is in row 2. */
export function rowList(rows: number[]): string {
  const n = rows.map((r) => String(r + 1));
  if (n.length === 1) return `row ${n[0]}`;
  const first = n.length > SHOWN_ROWS + 1 ? n.slice(0, SHOWN_ROWS) : n.slice(0, -1);
  return `rows ${first.join(", ")} and ${n.length > SHOWN_ROWS + 1 ? `${n.length - SHOWN_ROWS} more` : n[n.length - 1]}`;
}
const count = (n: number, one: string, many: string) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

export function inspect(layout: Layout, found: Resolved, held: Columns, shown: Columns, o: { words: Record<string, string>; today: string; now: number; currency: string }): Report {
  const { map } = found;
  const on = requiredBy(map);
  const findings: Report["findings"] = [];
  const fix = (text: string) => void findings.push({ weight: "fix", text });
  const note = (text: string) => void findings.push({ weight: "note", text });
  const name = (key: FieldKey) => `"${map.heads[key]}"`;
  const title = (id: number | undefined) => layout.tabs.find((t) => t.id === id)?.title ?? "";
  const filled = (key: FieldKey, row: number) => {
    const v = held.at(key, row);
    return v !== undefined && v !== null && v !== "";
  };
  /** The rows of a tab where `test` holds. */
  const rows = (test: (row: number) => boolean) => Array.from({ length: Math.max(0, held.rows - 1) }, (_, i) => i + 1).filter(test);

  // ---------- members ----------
  const byStatus = held.has("status");
  const stateAt = (row: number) => stateOf(held.at("status", row), held.at("renewal_due", row), { ...o, byStatus });
  const isMember = (row: number) => (["number", "email", "company", "status"] as FieldKey[]).some((k) => filled(k, row));
  const numberAt = (row: number) => numberKey(String(shown.at("number", row) ?? ""));
  const emailAt = (row: number) => textOf(held.at("email", row), 200);
  let canAsk = 0;
  if (map.heads.number && map.heads.email) {
    const by = new Map<string, number[]>();
    for (const row of rows((r) => Boolean(numberAt(r)))) by.set(numberAt(row), [...(by.get(numberAt(row)) ?? []), row]);
    const twice = [...by.values()].filter((r) => r.length > 1);
    if (twice.length) {
      const some = twice.slice(0, 3).map((r) => `${String(shown.at("number", r[0])).trim()} is in ${rowList(r)}`);
      fix(`The same member number more than once: ${some.join("; ")}${twice.length > 3 ? `; and ${twice.length - 3} more numbers` : ""}. None of them can ask about their membership until each has a number of its own.`);
    }
    const noNumber = rows((r) => !numberAt(r) && Boolean(emailAt(r)));
    if (noNumber.length) fix(`Members with no member number cannot ask about their membership: ${rowList(noNumber)}.`);
    const odd = rows((r) => Boolean(numberAt(r)) && !REFERENCE.test(numberAt(r)));
    if (odd.length) fix(`A member number is made of digits and the letters A to Z, with spaces or . _ / # - between them. Nobody can ask with the one in ${rowList(odd)}.`);
    const noEmail = rows((r) => Boolean(numberAt(r)) && !emailAt(r));
    if (noEmail.length) fix(`Members with no email in ${name("email")} cannot ask about their membership: ${rowList(noEmail)}.`);
    const notOne = rows((r) => Boolean(emailAt(r)) && !isEmail(emailAt(r)));
    if (notOne.length) fix(`Each cell of ${name("email")} must hold one email address, and nothing else: look at ${rowList(notOne)}.`);
    canAsk = [...by.values()].filter((r) => r.length === 1 && REFERENCE.test(numberAt(r[0])) && isEmail(emailAt(r[0]))).length;
  }
  if (map.heads.renewal_due) {
    const text = rows((r) => filled("renewal_due", r) && !dateOf(held.at("renewal_due", r)));
    if (text.length) fix(`${name("renewal_due")} is not a date in ${rowList(text)}. Select those cells, choose Format, Number, Date, and type the date again if it does not change.`);
    if (!byStatus) {
      note(`There is no Status column, so a membership runs until its ${name("renewal_due")} date.`);
      const none = rows((r) => isMember(r) && !filled("renewal_due", r));
      if (none.length) fix(`Members with no renewal date count as not running: ${rowList(none)}.`);
    }
  }
  const tally = new Map<string, { word: string; count: number }>();
  if (byStatus) {
    for (const row of rows(() => true)) {
      const word = textOf(held.at("status", row), 60);
      if (!unknownWord(word, {})) continue;
      const had = tally.get(wordKey(word));
      if (had) had.count++;
      else tally.set(wordKey(word), { word, count: 1 });
    }
  }
  const words = [...tally].sort((a, b) => b[1].count - a[1].count).slice(0, 12).map(([key, w]) => ({ ...w, means: o.words[key] ?? "" }));

  // ---------- directory ----------
  let preview: Listing[] = [];
  let sampleRow: number | undefined;
  if (on.directory) {
    preview = listingsOf(held, { ...o, id: (n, nth) => `${n}#${nth}` });
    const ticked = rows((r) => held.at("listed", r) === true);
    const said = rows((r) => filled("listed", r) && typeof held.at("listed", r) !== "boolean");
    if (said.length) fix(`Only a ticked box puts a member in the directory, never a word, and ${name("listed")} has words in ${rowList(said)}. Select the column, choose Insert, Checkbox, and tick the members who agreed.`);
    const running = (r: number) => RUNNING.includes(stateAt(r));
    const nameless = ticked.filter((r) => running(r) && !textOf(held.at("company", r), 120));
    if (nameless.length) fix(`Ticked, but there is no name in ${name("company")}, so not listed: ${rowList(nameless)}.`);
    const ended = ticked.filter((r) => !running(r));
    if (ended.length) note(`Ticked, but the membership is not running, so not listed: ${rowList(ended)}.`);
    const listed = ticked.filter((r) => running(r) && !nameless.includes(r));
    const noLink = listed.filter((r) => textOf(held.at("website", r), 300) && !websiteOf(textOf(held.at("website", r), 300)));
    if (noLink.length) fix(`${name("website")} is not a web address in ${rowList(noLink)}: left out of the directory.`);
    const noMail = listed.filter((r) => textOf(held.at("public_email", r), 200) && !isEmail(textOf(held.at("public_email", r), 200)));
    if (noMail.length) fix(`${name("public_email")} is not an email address in ${rowList(noMail)}: left out of the directory.`);
    if (preview.length > 1000) note(`The directory shows the first 1,000 of your ${preview.length.toLocaleString("en")} listed members.`);
    sampleRow = listed[0];
  }

  // ---------- levels, events ----------
  if (on.levels) {
    const tab = `"${title(map.tabs.levels)}"`;
    const currency = /^[A-Z]{3}$/.test(o.currency) ? o.currency : "";
    const text = rows((r) => filled("level_name", r) && filled("level_dues", r) && typeof held.at("level_dues", r) !== "number");
    if (text.length) fix(`Dues must be a plain number, without a currency sign or words: look at ${rowList(text)} of ${tab}.`);
    const numbers = rows((r) => filled("level_name", r) && typeof held.at("level_dues", r) === "number");
    if (numbers.length && !currency) fix(`${tab} has dues, but there is no currency. Fill it in below, or the levels are shown without their dues.`);
    if (currency) for (const r of numbers) if (toMinor(held.at("level_dues", r) as number, currency) === null) fix(`Dues of ${held.at("level_dues", r)} cannot be shown exactly in ${currency} ("${textOf(held.at("level_name", r), 60)}", row ${r + 1} of ${tab}): the level is shown without them.`);
  }
  const levels = on.levels ? levelsOf(held, "") : [];
  const coming = on.events ? eventsOf(held, "").filter((e) => e.until > o.now) : [];
  if (on.events) {
    const lost = rows((r) => held.at("event_public", r) === true && !dateOf(held.at("event_start", r)));
    if (lost.length) fix(`${name("event_start")} is not a date in ${rowList(lost)} of "${title(map.tabs.events)}", so the event is not shown. Select the cell, choose Format, Number, Date time.`);
    const said = rows((r) => filled("event_public", r) && typeof held.at("event_public", r) !== "boolean");
    if (said.length) fix(`Only a ticked box makes an event public, and ${name("event_public")} has words in ${rowList(said)} of "${title(map.tabs.events)}". Select the column and choose Insert, Checkbox.`);
  }

  const asks = [levels.some((l) => l.open) && "membership applications", "questions", coming.some((e) => e.open) && "requests for a seat at an event"].filter(Boolean) as string[];
  const askList = asks.length > 1 ? `${asks.slice(0, -1).join(", ")} and ${asks[asks.length - 1]}` : asks[0];
  const lookup = Boolean(map.heads.number && map.heads.email && (map.heads.status || map.heads.renewal_due));
  const members = layout.tabs.find((t) => t.id === map.tabs.members);
  const useAt = new Map<number, { use: Use; key: FieldKey }>();
  if (members) for (const f of FIELDS) {
    const at = f.tab === "members" ? place(map, layout.tabs, f.key) : undefined;
    // A column used for both (the date a membership is told from) is a look-up column: the directory never shows it.
    if (at) useAt.set(at.col, { key: f.key, use: f.key === "listed" ? "choice" : DIRECTORY.includes(f.key) ? "public" : "lookup" });
  }
  return {
    parts: [
      { key: "lookup", on: lookup, says: lookup ? !canAsk ? "Nobody can ask yet: it takes a member with a number and an email." : `${count(canAsk, "member", "members")} can ask where their membership stands, with their member number and email.` : "Needs a member number, an email, and a status or a renewal date." },
      { key: "directory", on: Boolean(on.directory), says: on.directory ? (preview.length ? `${count(preview.length, "member", "members")} in it, for anyone to search: ${preview.slice(0, 4).map((l) => l.name).join("; ")}${preview.length > 4 ? "; and more" : ""}.` : `Nobody is in it yet: tick ${name("listed")} for the members who agreed.`) : found.off.directory ?? "" },
      { key: "events", on: Boolean(on.events), says: on.events ? `${coming.length || "None"} coming up${coming.length ? "" : " yet: tick the box of an event to make it public"}.` : found.off.events ?? "" },
      { key: "requests", on: Boolean(on.requests), says: on.requests ? `New rows in "${title(map.tabs.requests)}": ${askList}. It is the only tab BizPlug writes to.` : found.off.requests ?? "" },
    ],
    findings: findings.sort((a, b) => Number(a.weight === "note") - Number(b.weight === "note")),
    columns: (members?.headings ?? []).map((heading, i) => {
      const u = useAt.get(i);
      const sample = u?.use === "public" && sampleRow !== undefined ? textOf(held.at(u.key, sampleRow), 60) : "";
      return { letter: column(i), heading, use: u?.use ?? "never", ...(sample ? { sample } : {}) };
    }),
    ...(sampleRow !== undefined ? { sampleRow: sampleRow + 1 } : {}),
    otherTabs: layout.tabs.filter((t) => !Object.values(map.tabs).includes(t.id)).map((t) => t.title),
    words,
    preview,
  };
}
