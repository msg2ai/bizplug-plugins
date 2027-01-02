/**
 * The adapter's own pages, for the person who connects a spreadsheet: plain HTML and CSS, no script, nothing loaded
 * from anywhere. The check page shows the organization's own columns the way its spreadsheet does, letters and all, each
 * filled with the colour of who gets to see it.
 */
import { createHash } from "node:crypto";
import { headingKey } from "./cells.ts";
import type { Report, Use } from "./check.ts";
import { STATES, TABS, TAB_KEYS, fieldOf, fieldsOf, placesOf, wordKey, type Choices, type Field, type FieldKey, type Resolved, type Tab, type TabKey } from "./convention.ts";
import type { Layout } from "./sheet.ts";

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** A heading as a form carries it: short, whatever the heading's length and script. */
export const mark = (heading: string) => `~${createHash("sha256").update(headingKey(heading)).digest("base64url").slice(0, 10)}`;

const CSS = `
:root{color-scheme:light dark;--ink:#16243a;--quiet:#536079;--line:#c3cad6;--paper:#fff;--bar:#edf0f5;--anyone:#ffe59a;--member:#cbdcfa;--wrong:#a4262c;--act:#16243a;--on-act:#fff;--ring:#2b6cff}
@media(prefers-color-scheme:dark){:root{--ink:#e6ebf4;--quiet:#a8b3c7;--line:#3d495e;--paper:#131a26;--bar:#1e2735;--anyone:#5d4d14;--member:#22427a;--wrong:#ff9d9d;--act:#e6ebf4;--on-act:#131a26;--ring:#7fa8ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.5 "Segoe UI",system-ui,-apple-system,"Noto Sans","Noto Sans Arabic",sans-serif;font-variant-numeric:tabular-nums;-webkit-text-size-adjust:100%}
main{max-width:60rem;margin:0 auto;padding:2.5rem 1.25rem 5rem}
main>*,form>*{max-width:42rem}
h1{font-size:1.75rem;line-height:1.2;font-weight:650;margin:0 0 .5rem;text-wrap:balance;overflow-wrap:anywhere}
h2{font-size:1.1875rem;line-height:1.3;font-weight:650;margin:2.5rem 0 .75rem}
h3{font-size:1rem;margin:1.5rem 0 .5rem}
p{margin:0 0 .75rem}a{color:inherit;text-underline-offset:.2em}
.quiet,small{color:var(--quiet)}small{font-size:.875rem;display:block;font-weight:400}
label{display:block;font-weight:600;margin:0 0 1rem}
input,select{display:block;width:100%;max-width:26rem;min-height:2.75rem;margin-top:.25rem;padding:.4rem .6rem;font:inherit;color:inherit;background:var(--paper);border:1px solid var(--quiet);border-radius:4px}
button{font:inherit;font-weight:600;min-height:2.75rem;padding:.5rem 1.1rem;border-radius:4px;border:1px solid var(--act);cursor:pointer;background:transparent;color:inherit}
button.main{background:var(--act);color:var(--on-act)}
:focus-visible{outline:3px solid var(--ring);outline-offset:2px}
.unseen{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;padding:0;border:0;min-height:0}
.sheet{max-width:none;overflow-x:auto;border:1px solid var(--line);margin:1.5rem 0 .75rem}
.sheet table{border-collapse:separate;border-spacing:0;font-family:Arial,"Noto Sans Arabic",sans-serif;font-size:.875rem;line-height:1.35}
.sheet th,.sheet td{border-inline-end:1px solid var(--line);border-bottom:1px solid var(--line);padding:.35rem .6rem;text-align:start;vertical-align:top;min-width:6.5rem;max-width:13rem;overflow-wrap:anywhere}
.sheet tr:last-child>*{border-bottom:0}.sheet tr>:last-child{border-inline-end:0}
.sheet thead th,.sheet tbody th{background:var(--bar);color:var(--quiet);font-weight:400;text-align:center}
.sheet tbody th{position:sticky;inset-inline-start:0}.sheet tr>:first-child{min-width:2.75rem}
.sheet .head td{font-weight:700}
.public,.choice{background:var(--anyone)}.lookup{background:var(--member)}
.sheet .never{color:var(--quiet)}
.sheet .who td{font-size:.8125rem}
.key{list-style:none;margin:0 0 1rem;padding:0}.key li{display:grid;grid-template-columns:1.25rem 1fr;gap:.6rem;margin:.35rem 0}
.key i{width:1.25rem;height:1.25rem;margin-top:.125rem;border:1px solid var(--line)}
.parts{margin:0;border-top:1px solid var(--line)}
.parts>div{display:grid;grid-template-columns:7rem 1fr auto;gap:.25rem 1rem;align-items:center;padding:.75rem 0;border-bottom:1px solid var(--line)}
.first{margin:1.25rem 0 2rem}.more{display:grid;grid-template-columns:1fr auto;gap:.25rem 1rem;align-items:center;padding:.75rem 0}.more p{margin:0}
.ask{margin:.5rem 0 0}.parts dt{font-weight:650}.parts dd{margin:0}.parts .off dt{color:var(--quiet);font-weight:400}
.list{margin:0;padding-inline-start:1.25rem}.list li{margin:.5rem 0}
.wrong{color:var(--wrong);font-weight:600}
.word{display:grid;grid-template-columns:minmax(7rem,1fr) minmax(10rem,1.4fr);gap:.25rem 1rem;align-items:center;margin:.5rem 0}
.word select{margin:0}
.two{display:grid;gap:2.5rem;margin-top:2rem}
.two section{padding-top:1.5rem;border-top:1px solid var(--line)}.two h2{margin-top:0}
details{margin:2rem 0}summary{cursor:pointer;font-weight:600;padding:.5rem 0}
.do{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:2rem}
@media(max-width:36rem){.parts>div,.more{grid-template-columns:1fr}main{padding-top:1.5rem}.do button{flex:1 1 100%}.word{grid-template-columns:1fr}}
`;

export type Shell = { title: string; body: string; status?: number; headers?: Record<string, string>; formsTo?: string[] };
export function html(p: Shell): Response {
  // A form's answer may send the browser on (to Google, back to BizPlug): browsers hold that to form-action too.
  const forms = ["'self'", ...(p.formsTo ?? [])].join(" ");
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(p.title)}</title><style>${CSS}</style></head><body><main>${p.body}</main></body></html>`, {
    status: p.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${forms}; base-uri 'none'; frame-ancestors 'none'`,
      ...p.headers,
    },
  });
}

const errors = (list: string[]) => (list.length ? `<div role="alert">${list.map((e) => `<p class="wrong">${esc(e)}</p>`).join("")}</div>` : "");
const hidden = (name: string, value: string) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;

/** One sentence, and a way on. */
export const noticePage = (message: string, again?: { href: string; label: string }) => `<h1>Connect Google Sheets</h1><p>${esc(message)}</p>${again ? `<p><a href="${esc(again.href)}">${esc(again.label)}</a></p>` : ""}`;

const ZONES = Intl.supportedValuesOf("timeZone");
export function startPage(o: { action: string; attempt: string; error?: string; name?: string; zone?: string }): string {
  return `<h1>Connect your members&#39; spreadsheet</h1>
<p>Your plug-in can then tell members where their membership stands, show your directory and events, and bring requests in as new rows. You go on working in the spreadsheet as you do now.</p>
${errors(o.error ? [o.error] : [])}
<div class="two"><section><h2>I have a spreadsheet</h2>
<p>Sign in with Google and pick it. BizPlug can open that one file and nothing else in your Drive. Before anything is connected you see which columns will be public and which are never read.</p>
<form method="get" action="${esc(o.action)}">${hidden("attempt", o.attempt)}${hidden("use", "mine")}<button class="main">Pick my spreadsheet</button></form></section>
<section><h2>I would start with a new one</h2>
<p>You get a spreadsheet in your own Drive with tabs for members, levels, events and requests, and a note on every column that says what it is for.</p>
<form method="get" action="${esc(o.action)}">${hidden("attempt", o.attempt)}${hidden("use", "new")}
<label>Your organization&#39;s name<input name="name" required maxlength="80" autocomplete="organization" value="${esc(o.name ?? "")}"></label>
<label>Your time zone<select name="zone" required><option value="">Choose a time zone</option>${ZONES.map((z) => `<option${z === o.zone ? " selected" : ""}>${esc(z)}</option>`).join("")}</select></label>
<button>Make me a ready-made one</button></form></section></div>`;
}

const WHO: Record<Use, string> = { public: "Anyone can see it", choice: "Puts a member in the directory", lookup: "To answer a member", never: "Never read" };
const PART = { lookup: "Look-ups", directory: "Directory", events: "Events", requests: "Requests" } as const;

export type CheckPage = {
  base: string;
  attempt: string;
  layout: Layout;
  found: Resolved;
  choices: Choices;
  report: Report;
  errors: string[];
  form: { name: string; website: string; currency: string; words: Record<string, string> };
  /** Parts that can be added with one press. */
  can: string[];
  /** The spreadsheet was made here a moment ago: where it is. */
  made?: string;
};

function sheetOf(r: Report, tab: string, rtl = false): string {
  if (!r.columns.some((c) => c.heading)) return "";
  const open = r.columns.filter((c) => c.use === "public").map((c) => c.heading.trim());
  const row = (kind: string, head: string, cell: (c: Report["columns"][number]) => string) => `<tr class="${kind}"><th scope="row">${head}</th>${r.columns.map((c) => `<td class="${c.use}" dir="auto">${cell(c)}</td>`).join("")}</tr>`;
  return `<div class="sheet" dir="${rtl ? "rtl" : "ltr"}" role="region" tabindex="0" aria-label="${esc(`The columns of the ${tab} tab`)}"><table><thead><tr><th></th>${r.columns.map((c) => `<th scope="col">${c.letter}</th>`).join("")}</tr></thead><tbody>
${row("head", "1", (c) => esc(c.heading))}${r.sampleRow ? row("", String(r.sampleRow), (c) => esc(c.sample ?? "")) : ""}${row("who", `<span class="unseen">Who sees it</span>`, (c) => WHO[c.use])}</tbody></table></div>
<ul class="key"><li><i class="public"></i><span>${open.length ? `Anyone who asks your plug-in can see these, for the members whose box is ticked: <bdi>${esc(open.join(", "))}</bdi>.` : "What anyone could see. There is no such column yet."}</span></li><li><i class="lookup"></i><span>Used to answer somebody who gives both a member&#39;s number and the email in the same row. They are told the status, the level and the renewal date. Without both, nothing is told, not even whether the number exists.</span></li><li><i></i><span>Never read. BizPlug sees the heading, to find the right columns, and nothing below it.${r.otherTabs.length ? ` The same goes for ${r.otherTabs.length === 1 ? "the tab" : "the tabs"} ${esc(r.otherTabs.slice(0, 8).map((t) => `"${t}"`).join(", "))}${r.otherTabs.length > 8 ? ` and ${r.otherTabs.length - 8} more` : ""}.` : ""}</span></li></ul>`;
}

const options = (list: [string, string][], chosen: string) => list.map(([value, label]) => `<option value="${esc(value)}"${value === chosen ? " selected" : ""}>${esc(label)}</option>`).join("");
/** The headings of a tab to choose from, each once. */
const headingsOf = (tab: Tab) => [...new Map(tab.headings.filter((h) => h.trim()).map((h): [string, string] => [mark(h), h.trim()])).entries()];

/** The question a directory most often waits for: which column is the name? Nobody guesses, for it will be public. */
function askName(p: CheckPage): string {
  const tab = p.layout.tabs.find((t) => t.id === p.found.map.tabs.members);
  const chosen = p.choices.heads?.company;
  if (!tab || (p.found.map.heads.company && !p.found.off.directory) || (!chosen && placesOf(tab, fieldOf("company").name).length)) return "";
  const secret = (["number", "email"] as const).map((k) => p.found.map.heads[k]).filter(Boolean).map((h) => mark(h!));
  return `<label class="ask">Which column has the name to show?<select name="col_company" dir="auto">${options([["", "Choose a column"], ...headingsOf(tab).filter(([m]) => !secret.includes(m))], chosen && chosen !== "-" ? mark(chosen) : "")}</select></label>`;
}

/** The tab a part is in, or would be if it had all its columns. */
const tabFor = (p: CheckPage, key: TabKey) =>
  p.layout.tabs.find((t) => t.id === p.found.map.tabs[key]) ?? p.layout.tabs.find((t) => t.id === p.choices.tabs?.[key]) ?? p.layout.tabs.find((t) => headingKey(t.title) === headingKey(TABS[key]));

function tabChoice(p: CheckPage, key: TabKey): string {
  const tab = tabFor(p, key);
  const none = p.choices.tabs?.[key] === -1;
  return `<label>The tab for ${esc(TABS[key].toLowerCase())}<select name="tab_${key}">${options([...(tab && !none ? [] : ([["", "Not found"]] as [string, string][])), ...(key === "members" ? [] : ([["-1", "Do not use one"]] as [string, string][])), ...p.layout.tabs.map((t): [string, string] => [String(t.id), t.title])], none ? "-1" : tab ? String(tab.id) : "")}</select></label>`;
}

function columnChoice(p: CheckPage, f: Field, tab: Tab): string {
  const asked = p.choices.heads?.[f.key as FieldKey];
  const now = p.found.map.heads[f.key as FieldKey] ?? (asked === "-" ? undefined : asked);
  const list: [string, string][] = [...(now || asked === "-" ? [] : ([["", "Not found"]] as [string, string][])), ["-", "Do not use one"], ...headingsOf(tab)];
  return `<label>${esc(f.name)}<small>${esc(f.help)}</small><select name="col_${f.key}" dir="auto">${options(list, asked === "-" ? "-" : now ? mark(now) : "")}</select></label>`;
}

/** What nothing works without, asked under the problem that names it: the members' tab, else its columns that were not found. */
function askFirst(p: CheckPage): { html: string; asked: Set<string> } {
  const { heads, tabs } = p.found.map;
  const tab = p.layout.tabs.find((t) => t.id === tabs.members);
  const keys: FieldKey[] = !tab ? [] : [...(["number", "email"] as const).filter((k) => !heads[k]), ...(heads.status || heads.renewal_due ? [] : (["status", "renewal_due"] as const))];
  if (tab && !keys.length) return { html: "", asked: new Set() };
  const html = tab ? keys.map((k) => columnChoice(p, fieldOf(k), tab)).join("") : tabChoice(p, "members");
  return { html: `<div class="first">${html}<button formaction="${esc(`${p.base}/connect/check`)}">${tab ? "Use these columns" : "Use this tab"}</button></div>`, asked: new Set(tab ? keys.map((k) => `col_${k}`) : ["tab_members"]) };
}

/** The choices of tabs and columns, for what was not found or not found right. */
function choicesOf(p: CheckPage, asked: Set<string>): string {
  const tabs = TAB_KEYS.map((key) => {
    const tab = tabFor(p, key);
    const none = p.choices.tabs?.[key] === -1;
    const picker = asked.has(`tab_${key}`) ? "" : tabChoice(p, key);
    if (!tab || none) return !picker ? "" : `<h3>${esc(TABS[key])}</h3>${picker}`;
    const columns = fieldsOf(key).filter((f) => !asked.has(`col_${f.key}`)).map((f) => columnChoice(p, f, tab));
    return `<h3>${esc(TABS[key])}</h3>${picker}${hidden(`was_${key}`, String(tab.id))}${columns.join("")}`;
  });
  return `<details><summary>Choose the tabs and columns yourself</summary><p class="quiet">Columns are found by the heading in row 1. Pick another one when yours is called something else.</p>${tabs.join("")}</details>`;
}

export function checkPage(p: CheckPage): string {
  const r = p.report;
  const wrong = [...p.errors, ...p.found.problems];
  const fixes = r.findings.filter((f) => f.weight === "fix");
  const notes = r.findings.filter((f) => f.weight === "note");
  const tab = p.layout.tabs.find((t) => t.id === p.found.map.tabs.members);
  const list = (items: { text: string }[]) => `<ul class="list">${items.map((f) => `<li>${esc(f.text)}</li>`).join("")}</ul>`;
  const name = askName(p);
  const first = askFirst(p);
  if (name) first.asked.add("col_company");
  const add = (part: string, text = "Add it for me") => `<button name="part" value="${part}" formaction="${esc(`${p.base}/connect/add`)}">${text}</button>`;
  return `<h1 dir="auto">${esc(p.layout.title)}</h1>
<p>${p.made ? `Your new spreadsheet is ready: <a href="${esc(p.made)}" target="_blank" rel="noopener noreferrer">open it in Google Sheets</a>. You can connect it now and fill it in later.` : "This is what BizPlug found in your spreadsheet. Nothing is connected until you press Connect."}</p>
${errors(wrong)}
<form method="get" action="${esc(`${p.base}/connect/finish`)}"><button class="unseen" tabindex="-1" aria-hidden="true" formaction="${esc(`${p.base}/connect/check`)}">Check again</button>${hidden("attempt", p.attempt)}
${first.html}${sheetOf(r, tab?.title ?? TABS.members, tab?.rtl)}
<h2>What will work</h2>
<dl class="parts">${r.parts.map((x) => `<div class="${x.on ? "on" : "off"}"><dt>${PART[x.key]}${x.on ? "" : `<span class="unseen"> (off)</span>`}</dt><dd>${esc(x.says)}${x.key === "directory" ? name : ""}</dd>${!x.on && p.can.includes(x.key) ? add(x.key) : ""}</div>`).join("")}</dl>
${p.can.includes("levels") ? `<div class="more"><p>With a "Levels" tab people can also see your membership levels and apply for one.</p>${add("levels", "Add a Levels tab")}</div>` : ""}
${fixes.length ? `<h2>${fixes.length === 1 ? "One thing" : `${fixes.length} things`} to put right</h2><p class="quiet">You can connect first and do this later: changes in the spreadsheet show within five minutes.</p>${list(fixes)}` : ""}
${notes.length ? `<h2>Good to know</h2>${list(notes)}` : ""}
${r.words.length ? `<h2>What your status words mean</h2><p class="quiet">Members with a word nobody explains are not told they are active, and are not in the directory.</p>${r.words.map((w) => `<div class="word"><label for="w-${esc(mark(w.word))}" style="margin:0"><bdi>${esc(w.word)}</bdi><small>${w.count === 1 ? "1 member" : `${w.count} members`}</small></label><select id="w-${esc(mark(w.word))}" name="${esc(`w:${wordKey(w.word)}`)}"><option value="">Not explained</option>${Object.entries(STATES).map(([v, l]) => `<option value="${v}"${v === w.means ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></div>`).join("")}` : ""}
<h2>Your organization</h2>
<label>Name<small>What people see. Empty: the spreadsheet's title.</small><input name="name" maxlength="80" autocomplete="organization" dir="auto" value="${esc(p.form.name)}"></label>
<label>Website<small>Optional.</small><input name="website" maxlength="200" inputmode="url" autocomplete="url" value="${esc(p.form.website)}"></label>
<label>Currency of your dues<small>Three letters, such as QAR or EUR. Optional.</small><input name="currency" maxlength="5" size="5" autocapitalize="characters" autocomplete="off" value="${esc(p.form.currency)}"></label>
${choicesOf(p, first.asked)}
<div class="do"><button class="main">Connect</button><button formaction="${esc(`${p.base}/connect/check`)}">Check again</button></div></form>`;
}
