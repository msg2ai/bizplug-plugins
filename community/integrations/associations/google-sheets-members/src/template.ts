/**
 * The ready-made spreadsheet, and the parts of it that can be added to an organization's own: tabs with every column of
 * the convention (convention.ts), each explained in a note on its heading, boxes to tick where the adapter wants a tick,
 * lists where it wants a word. No example members: nothing in it could ever be shown by mistake.
 *
 * Adding never writes over anything: a tab is added beside the others, a column is inserted after the last heading.
 */
import { randomInt } from "node:crypto";
import { TABS, TAB_KEYS, fieldsOf, placesOf, type FieldKey, type Field, type Resolved, type Tab, type TabKey } from "./convention.ts";
import { headingKey } from "./cells.ts";
import type { Part } from "./check.ts";

/** The colours of the check page: yellow for what anyone can see, blue for what only answers the member. */
const YELLOW = { red: 1, green: 0.898, blue: 0.604 };
const BLUE = { red: 0.796, green: 0.863, blue: 0.98 };
const FORMAT: Partial<Record<Field["kind"], { type: string; pattern: string }>> = { date: { type: "DATE", pattern: "yyyy-mm-dd" }, time: { type: "DATE_TIME", pattern: "yyyy-mm-dd hh:mm" } };
/** Kept as text, so 00042 keeps its zeros and +974 its plus sign. */
const AS_TEXT: string[] = ["number", "public_phone", "request_phone"];

/** Wide enough for the heading and for what stands below it: at Google's usual 100 pixels long headings and times are cut off. */
const ROOM: Record<string, number> = { email: 200, about: 300, website: 200, public_email: 200, level_description: 300, request_kind: 170, request_email: 200, request_topic: 200, request_message: 360, request_reference: 200, company: 180, event_name: 180, event_location: 180, request_name: 150 };
const widthOf = (f: Field) => Math.max(100, f.name.length * 7 + 24, f.kind === "time" ? 130 : 0, ROOM[f.key] ?? 0);

/** The changes that write these columns from `col` on: headings with their notes, then what the cells below them take. */
function columnsAt(sheetId: number, col: number, fields: Field[], coloured: boolean): unknown[] {
  const heading = (f: Field) => ({ userEnteredValue: { stringValue: f.name }, note: f.help, ...(coloured ? { userEnteredFormat: { textFormat: { bold: true }, backgroundColorStyle: { rgbColor: f.published ? YELLOW : BLUE } } } : {}) });
  const below = (i: number) => ({ sheetId, startRowIndex: 1, startColumnIndex: col + i, endColumnIndex: col + i + 1 });
  return [
    { updateCells: { start: { sheetId, rowIndex: 0, columnIndex: col }, rows: [{ values: fields.map(heading) }], fields: `userEnteredValue,note${coloured ? ",userEnteredFormat(textFormat,backgroundColorStyle)" : ""}` } },
    ...fields.map((f, i) => ({ updateDimensionProperties: { range: { sheetId, dimension: "COLUMNS", startIndex: col + i, endIndex: col + i + 1 }, properties: { pixelSize: widthOf(f) }, fields: "pixelSize" } })),
    ...fields.flatMap((f, i) => {
      const format = FORMAT[f.kind] ?? (AS_TEXT.includes(f.key) ? { type: "TEXT", pattern: "@" } : undefined);
      const rule = f.kind === "tick" ? { condition: { type: "BOOLEAN" }, showCustomUi: true } : f.words ? { condition: { type: "ONE_OF_LIST", values: f.words.map((w) => ({ userEnteredValue: w })) }, showCustomUi: true } : undefined;
      return [...(format ? [{ repeatCell: { range: below(i), cell: { userEnteredFormat: { numberFormat: format } }, fields: "userEnteredFormat.numberFormat" } }] : []), ...(rule ? [{ setDataValidation: { range: below(i), rule } }] : [])];
    }),
  ];
}

const properties = (key: TabKey, sheetId: number) => ({ sheetId, title: TABS[key], gridProperties: { rowCount: 1000, columnCount: fieldsOf(key).length, frozenRowCount: 1 } });

/** A new spreadsheet with the four tabs, still empty: `additions` fills them in. */
export const newSpreadsheet = (title: string, timeZone: string) => ({ properties: { title, timeZone }, sheets: TAB_KEYS.map((key, i) => ({ properties: properties(key, i + 1) })) });

const TAB_OF: Record<Part, TabKey> = { lookup: "members", directory: "members", events: "events", requests: "requests" };
/** What only this adapter would have a column for: a box to tick, or its own request rows. Others may be there under another name. */
const ownColumns = (part: Part): FieldKey[] => (part === "directory" ? ["listed"] : part === "events" ? ["event_public"] : part === "requests" ? ["request_id", "request_status", "request_kind", "request_name", "request_email", "request_message"] : []);

/** The changes that add what a part is missing: a tab, or columns of one that is there. Empty when nothing can be added. */
export function additions(tabs: Tab[], found: Resolved, part: Part | "levels"): unknown[] {
  const key = part === "levels" ? "levels" : TAB_OF[part];
  const tab = tabs.find((t) => t.id === found.map.tabs[key]) ?? tabs.find((t) => headingKey(t.title) === headingKey(TABS[key]));
  if (!tab) {
    // A members' tab under another name is picked on the page, not doubled.
    if (key === "members" && tabs.some((t) => t.headings.some((h) => h.trim()))) return [];
    let sheetId = 0;
    while (!sheetId || tabs.some((t) => t.id === sheetId)) sheetId = randomInt(1, 2 ** 31 - 1);
    return [{ addSheet: { properties: properties(key, sheetId) } }, ...columnsAt(sheetId, 0, fieldsOf(key), true)];
  }
  const last = tab.headings.reduce((n, h, i) => (h.trim() ? i + 1 : n), 0);
  // Ours, made a moment ago and not filled in yet (the first try did not get through).
  if (!last && tab.columns === fieldsOf(key).length) return columnsAt(tab.id, 0, fieldsOf(key), true);
  const missing = part === "levels" ? [] : fieldsOf(key).filter((f) => ownColumns(part).includes(f.key as FieldKey) && !found.map.heads[f.key as FieldKey] && !placesOf(tab, f.name).length);
  if (!last || !missing.length) return [];
  // Inserted, so a column without a heading that stands there moves aside with what is in it.
  const room = last < (tab.columns ?? 0) ? { insertDimension: { range: { sheetId: tab.id, dimension: "COLUMNS", startIndex: last, endIndex: last + missing.length }, inheritFromBefore: false } } : { appendDimension: { sheetId: tab.id, dimension: "COLUMNS", length: missing.length } };
  return [room, ...columnsAt(tab.id, last, missing, false)];
}
