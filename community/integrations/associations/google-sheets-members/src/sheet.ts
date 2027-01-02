/**
 * A connected spreadsheet, read so that people may go on editing it. They sort rows, drag columns, rename a tab, insert
 * a column, all while a question is being answered. So:
 *
 *   - a tab is known by its id and a column by its heading; where they stand is looked up, never remembered for good;
 *   - every read of cells brings the headings of the same moment with it. When a column is no longer where the layout
 *     had it, nothing of that read is used: the layout is read again, and then the cells;
 *   - a column that is gone, or there twice, is never replaced by a guess. A part that needs it answers with its name.
 */
import { AdapterError, cap } from "../../../kit/src/index.ts";
import { column, headingKey, zoneOf } from "./cells.ts";
import { TABS, fieldOf, place as placeIn, placesOf, type FieldKey, type Mapping, type Tab, type TabKey } from "./convention.ts";
import { SheetsError, type Sheets } from "./google.ts";

export type Layout = { title: string; zone: string; tabs: Tab[] };
export type Columns = { zone: string; rows: number; at: (key: FieldKey, row: number) => unknown; has: (key: FieldKey) => boolean };

/** The spreadsheet is not as the layout says: somebody edited it in between. */
export class Moved extends Error {}

/** The layout of a spreadsheet: its tabs and their headings, only of the tabs with these ids when given. */
export async function readLayout(sheets: Sheets, id: string, only?: number[]): Promise<Layout> {
  const info = await sheets.info(id);
  const tabs = info.tabs.filter((t) => !only || only.includes(t.id)).slice(0, 60);
  const headings = await sheets.headings(id, tabs.map((t) => t.title)).catch(moved);
  return { title: info.title, zone: zoneOf(info.zone), tabs: tabs.map((t, i) => ({ id: t.id, title: t.title, headings: headings[i], columns: t.columns, rtl: t.rtl })) };
}

/** A 400 on a read is a range that is not there any more. */
const moved = (e: unknown): never => {
  throw e instanceof SheetsError ? new Moved() : e;
};

export const place = (map: Mapping, layout: Layout, key: FieldKey) => placeIn(map, layout.tabs, key);

/** The first thing in the way of using these columns, in words for the organization, or null. */
export function trouble(map: Mapping, layout: Layout, keys: FieldKey[]): string | null {
  for (const key of keys) {
    if (place(map, layout, key)) continue;
    const part = fieldOf(key).tab as TabKey;
    const tab = layout.tabs.find((t) => t.id === map.tabs[part]);
    if (!tab) return `The spreadsheet no longer has its "${TABS[part]}" tab: put it back, or connect the spreadsheet again.`;
    const heading = cap(map.heads[key] ?? fieldOf(key).name, 60);
    const twice = placesOf(tab, heading).length > 1;
    return `The "${cap(tab.title, 60)}" tab ${twice ? "has two columns" : "no longer has a column"} called "${heading}": ${twice ? "rename one" : "put it back"}, or connect the spreadsheet again.`;
  }
  return null;
}
export function need(map: Mapping, layout: Layout, keys: FieldKey[]): void {
  const wrong = trouble(map, layout, keys);
  if (wrong) throw new AdapterError("upstream_unavailable", wrong);
}

const sameHeading = (map: Mapping, key: FieldKey, found: unknown) => typeof found === "string" && headingKey(found) === headingKey(map.heads[key]!);

/** Whole columns of one moment, those of `keys` that are there. */
export async function readColumns(sheets: Sheets, id: string, map: Mapping, layout: Layout, keys: FieldKey[], shown = false): Promise<Columns> {
  const wanted = keys.flatMap((key) => {
    const p = place(map, layout, key);
    return p ? [{ key, tab: p.tab.title, name: column(p.col) }] : [];
  });
  const got = await sheets.columns(id, wanted, shown).catch(moved);
  if (wanted.some((w, i) => !sameHeading(map, w.key, got[i][0]))) throw new Moved();
  const by = new Map(wanted.map((w, i) => [w.key, got[i]]));
  return { zone: layout.zone, rows: Math.max(0, ...got.map((c) => c.length)), at: (key, row) => by.get(key)?.[row], has: (key) => by.has(key) };
}

/** One row's cells of these columns (all there: `need`), row 0 being the headings. */
export async function readRow(sheets: Sheets, id: string, map: Mapping, layout: Layout, keys: FieldKey[], row: number) {
  const places = keys.map((k) => place(map, layout, k)!);
  const got = await sheets.cells(id, places[0].tab.title, places.map((p) => column(p.col)), row).catch(moved);
  if (keys.some((k, i) => !sameHeading(map, k, got.headings[places[i].col]))) throw new Moved();
  return (key: FieldKey) => got.cells[keys.indexOf(key)] ?? { shown: "", value: null };
}
