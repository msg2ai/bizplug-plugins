/**
 * Puts an activity in a page the way the BizPlug card does: the card's colours, the runtime, the activity's
 * own screen.js and screen.css wrapped as the card wraps them. Shared by play.ts, preview.ts and
 * check-activity.ts. Node only.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { Activity, Sample } from "./kit";

const here = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
export const RUNTIME_JS = readFileSync(join(here, "runtime.js"), "utf8");
export const RUNTIME_CSS = readFileSync(join(here, "runtime.css"), "utf8");

export type Loaded = { dir: string; activity: Activity; sample: Sample; js: string; css: string; game: string; text: Record<string, string> };

/** Read an activity folder. Missing or broken files come back as empty text; the checker says what is wrong. */
export function load(dir: string): Loaded {
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  const text = { "activity.json": read("activity.json"), "sample.json": read("sample.json"), "screen.js": read("screen.js"), "screen.css": read("screen.css"), "game.js": read("game.js") };
  const parse = (s: string) => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  return { dir, activity: parse(text["activity.json"]) as Activity, sample: parse(text["sample.json"]) as Sample, js: text["screen.js"], css: text["screen.css"], game: text["game.js"], text };
}

/** The runtime, for Node: render(state) as the browser has it. */
export function runtime(): { render: (state: unknown) => string; kinds: string[]; clean: (html: string) => string } {
  const box: { module: { exports: unknown }; globalThis?: unknown } = { module: { exports: {} } };
  vm.runInNewContext(RUNTIME_JS, box);
  return box.module.exports as ReturnType<typeof runtime>;
}

/** screen.js as a function, wrapped as the card wraps it: strict, with nothing of the page in reach. */
export function customScreen(js: string): ((ctx: unknown) => string) | null {
  if (!js.trim()) return null;
  return vm.runInNewContext(`(function () {\n"use strict";\n${js}\nreturn render;\n})()`, {}) as (ctx: unknown) => string;
}

/** game.js as a function, wrapped as the card wraps it: strict, with nothing of the page in reach (0.127.0). */
export function gameScript(js: string, timeout?: number): ((ctx: unknown) => unknown) | null {
  if (!js.trim()) return null;
  return vm.runInNewContext(`(function () {\n"use strict";\n${js}\nreturn game;\n})()`, {}, timeout ? { timeout } : undefined) as (ctx: unknown) => unknown;
}

/** JSON for a <script>: no "<" that could close the tag. */
const js = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

/** The card's own colours, dark and light, with BizPlug's standard accent pair. */
const TOKENS = `:root{--ink:#0f1320;--fg:#f3f5fb;--muted:#a3aabd;--card:rgba(255,255,255,.05);--card2:rgba(255,255,255,.09);--line:rgba(255,255,255,.1);--a1:#67e8f9;--a2:#60a5fa;--glow:rgba(96,165,250,.12);--bg:#0f1320;--atext:var(--a1)}
:root[data-theme=light]{--fg:#0f1320;--muted:#5b6275;--card:#f5f7fb;--card2:#eaedf5;--line:rgba(15,19,32,.1);--bg:#ffffff;--atext:color-mix(in srgb,var(--a1) 45%,#0f1320)}
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:var(--bg);color:var(--fg);font:15px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Inter,sans-serif}
#app{padding:18px;max-width:680px;margin:0 auto}`;

/**
 * A whole page showing the activity. `fixed` draws one screen from given results (for pictures);
 * without it the page is live and sends its tool calls to `callUrl`.
 */
export function page(a: Loaded, o: { mode?: "dark" | "light"; callUrl?: string; fixed?: { screen: string; results: unknown; ui?: unknown }; chrome?: string }): string {
  const custom = a.js.trim() ? `(function () {\n"use strict";\n${a.js}\nreturn render;\n})()` : "null";
  const game = a.game.trim() ? `(function () {\n"use strict";\n${a.game}\nreturn game;\n})()` : "null";
  const boot = o.fixed
    ? `document.getElementById("app").innerHTML = BizPlugActivity.render({ activity: A, business: B, mode: ${JSON.stringify(o.mode || "dark")}, custom: CUSTOM, game: GAME, screen: ${JSON.stringify(o.fixed.screen)}, results: ${js(o.fixed.results)}, ui: ${js(o.fixed.ui || {})}, seconds: "0.0" });`
    : `window.card = BizPlugActivity.mount(document.getElementById("app"), { activity: A, business: B, mode: ${JSON.stringify(o.mode || "dark")}, custom: CUSTOM, game: GAME,
  call: function (tool, args) { return fetch(${JSON.stringify(o.callUrl || "/tool")}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: tool, args: args }) }).then(function (r) { return r.json(); }); },
  open: function (href) { window.open(href, "_blank", "noopener"); },
  ask: function (text) { var n = document.getElementById("asked"); if (n) n.textContent = "Sent to the chat: " + text; } });`;
  return `<!doctype html><html lang="en" data-theme="${o.mode || "dark"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${a.activity.name}: BizPlug activity</title>
<style>${TOKENS}\n${RUNTIME_CSS}\n${a.css}</style></head><body>${o.chrome || ""}<div id="app"></div>
<script>${RUNTIME_JS}</script>
<script>var A = ${js(a.activity)}; var B = ${js(a.sample?.business || { name: "Sample business" })}; var CUSTOM = ${custom}; var GAME = ${game};
${boot}</script></body></html>`;
}
