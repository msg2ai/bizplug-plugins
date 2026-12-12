// The playground: press through an activity on your own computer, with no BizPlug account. It serves the
// activity in a page drawn like the card, and answers its tools from the kit (kit.ts) with the made-up data
// in the activity's sample.json. Usage, from the repository's root:
//
//   npx tsx activities/play.ts activities/quick-poll            then open http://localhost:4173
//   npx tsx activities/play.ts activities/build-mine --live     lets the page reader read real websites
//   npx tsx activities/play.ts <folder> --webhook https://...   a "webhook" job calls your own address
//
// Also served: /share/<code> (what share.create makes), /outbox (what handoff.send delivered), /mailbox (what mail.send emailed),
// /media/<file> (the activity's own media/ folder) and /img?u=<https address> (a logo, as BizPlug's site
// would serve it, because the card may load pictures only from BizPlug).
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { Kit } from "./kit";
import { load, page } from "./card";
import { safeAddress } from "./page-reader";

const folder = process.argv[2];
if (!folder || folder.startsWith("--")) {
  console.error("usage: npx tsx activities/play.ts <activity folder> [--live] [--webhook <https address>] [--port 4173]");
  process.exit(1);
}
const flag = (name: string) => process.argv.includes(name);
const value = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const port = Number(value("--port") || process.env.PORT || 4173);
const origin = "http://localhost:" + port;

let loaded = load(folder);
if (!loaded.activity || !loaded.sample) {
  console.error("activity.json and sample.json must both be valid JSON. Run: npx tsx activities/check-activity.ts " + folder);
  process.exit(1);
}
let kit = new Kit(loaded.activity, loaded.sample, { origin, live: flag("--live"), webhook: value("--webhook") });
const TYPES: Record<string, string> = { ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".svg": "image/svg+xml" };
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const chrome = (mode: string) =>
  `<div style="max-width:680px;margin:0 auto;padding:12px 18px 0;display:flex;gap:14px;align-items:center;font-size:12.5px;color:var(--muted)"><b style="color:var(--fg)">Playground</b><span>${esc(loaded.activity.id)} · sample business, nothing is sent</span><span style="flex:1"></span><a style="color:inherit" href="/?mode=${mode === "dark" ? "light" : "dark"}">${mode === "dark" ? "Light" : "Dark"}</a><a style="color:inherit" href="/outbox">Outbox</a><a style="color:inherit" href="/reset">Start over</a></div><div id="asked" style="max-width:680px;margin:0 auto;padding:4px 18px;font-size:12.5px;color:var(--muted)"></div>`;

createServer(async (req, res) => {
  const url = new URL(req.url || "/", origin);
  const send = (status: number, type: string, body: string) => {
    res.writeHead(status, { "content-type": type + "; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
  };
  try {
    if (req.method === "POST" && url.pathname === "/tool") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { tool, args } = JSON.parse(raw || "{}");
      const result = await kit.call("browser", String(tool), args || {});
      console.log("→ " + tool + " " + JSON.stringify(args || {}) + "\n← " + JSON.stringify(result).slice(0, 400));
      return send(200, "application/json", JSON.stringify(result));
    }
    if (url.pathname === "/") {
      loaded = load(folder); // read again on every visit, so an edit shows on reload
      const mode = url.searchParams.get("mode") === "light" ? "light" : "dark";
      return send(200, "text/html", page(loaded, { mode, chrome: chrome(mode) }));
    }
    if (url.pathname === "/reset") {
      loaded = load(folder);
      kit = new Kit(loaded.activity, loaded.sample, { origin, live: flag("--live"), webhook: value("--webhook") });
      res.writeHead(302, { location: "/" });
      return res.end();
    }
    if (url.pathname === "/outbox") return send(200, "application/json", JSON.stringify(kit.outbox, null, 2));
    if (url.pathname === "/mailbox") return send(200, "application/json", JSON.stringify(kit.mailbox, null, 2));
    if (url.pathname.startsWith("/share/")) {
      const share = kit.shares.get(url.pathname.slice(7));
      if (!share) return send(404, "text/plain", "This page is gone.");
      return send(
        200,
        "text/html",
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(share.title)}</title><meta property="og:title" content="${esc(share.title)}"></head><body style="font:16px/1.5 system-ui;max-width:640px;margin:48px auto;padding:0 20px;color:#0f1320"><p style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#5b6275">Shared from BizPlug · preview page, not indexed, gone after 7 days</p><h1 style="font-size:28px;line-height:1.2;margin:8px 0 16px">${esc(share.title)}</h1><pre style="white-space:pre-wrap;background:#f5f7fb;border-radius:12px;padding:16px;font-size:13px">${esc(JSON.stringify(share.result, null, 2))}</pre><p><a href="/">Try it with your website</a></p></body></html>`,
      );
    }
    if (url.pathname.startsWith("/media/")) {
      const name = normalize(decodeURIComponent(url.pathname.slice(7))).replace(/^(\.\.[/\\])+/, "");
      // The activity's own media/ folder first, then the repository's own how-to videos (sample clips).
      const file = existsSync(join(folder, "media", name)) ? join(folder, "media", name) : join("assets", "videos", name);
      if (!existsSync(file) || !statSync(file).isFile() || !TYPES[extname(file).toLowerCase()]) return send(404, "text/plain", "No such file.");
      // Range requests, so a video can be scrubbed.
      const size = statSync(file).size;
      const m = /bytes=(\d*)-(\d*)/.exec(String(req.headers.range || ""));
      const from = m && m[1] ? Number(m[1]) : 0;
      const to = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      res.writeHead(m ? 206 : 200, { "content-type": TYPES[extname(file).toLowerCase()], "accept-ranges": "bytes", "content-length": to - from + 1, ...(m ? { "content-range": `bytes ${from}-${to}/${size}` } : {}) });
      return createReadStream(file, { start: from, end: to }).pipe(res);
    }
    if (url.pathname === "/img") {
      const safe = await safeAddress(url.searchParams.get("u") || "");
      if (!safe.ok) return send(400, "text/plain", "Not a public https address.");
      const r = await fetch(safe.url, { signal: AbortSignal.timeout(5000) });
      const type = r.headers.get("content-type") || "";
      if (!r.ok || !/^image\//.test(type)) return send(404, "text/plain", "Not a picture.");
      res.writeHead(200, { "content-type": type, "cache-control": "max-age=3600" });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    send(404, "text/plain", "Not found.");
  } catch (e) {
    send(500, "text/plain", String((e as Error).message || e));
  }
}).listen(port, () => console.log(`${loaded.activity.name}: ${origin}\n${flag("--live") ? "Live: the page reader reads real websites." : "Sample mode: jobs replay sample.json."}  Ctrl+C to stop.`));
