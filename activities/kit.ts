/**
 * The kit: a local stand-in for the capabilities BizPlug runs for an activity (see ACTIVITIES.md). It runs an
 * activity's tools exactly as its activity.json describes them, in memory, against the made-up data in
 * sample.json. The playground (play.ts), the pictures (preview.ts) and the checker's walk-through
 * (check-activity.ts) all use it, so what a developer sees on their own computer is what the file says.
 *
 * An activity never brings server code. Each of its tools names one capability and one operation:
 *
 *   data.rows        the rows of one of the activity's data files
 *   tally.read       a question and its choices; the totals once this person has voted
 *   tally.vote       record this person's choice, once, and return the totals
 *   score.questions  the questions and the answer scale
 *   score.compute    add the answers up by weight: a score from 0 to 100, its band, the weakest points
 *   media.list       the business's clips: video, audio or a YouTube address, with chapters
 *   job.start        start a background job; returns at once with its code
 *   job.status       the job's steps, the time so far and, when ready, its result
 *   share.create     a page for one result, to pass on
 *   handoff.send     send a result to the business, after the person has seen it and said yes
 *
 * A job is run by a runner: "page-reader" (BizPlug's own activities), "webhook" (the developer's own https
 * address does the work) or, here, a replay of sample.json's `job`.
 */
import { randomBytes } from "node:crypto";
import { readHomePage } from "./page-reader";

export type Column = { key: string; label: string; type?: "text" | "longtext" | "number" | "date" | "url" | "choice"; required?: boolean; example?: string; options?: string[] };
export type Dataset = { file: string; title?: string; why?: string; maxRows?: number; columns: Column[] };
export type Field = { key: string; label?: string; type?: "text" | "longtext" | "number" | "url" | "email" | "boolean" | "object"; required?: boolean; placeholder?: string };
export type Tool = {
  name: string;
  title?: string;
  does: string;
  capability: string;
  op: string;
  reads?: boolean;
  input?: Field[];
  /** tally, score, media, data: the data file (without .csv) the tool works on. */
  dataset?: string;
  /** tally.read: "after" (totals only once voted, the default) or "always". */
  show?: "after" | "always";
  /** score: the answer scale and the bands a score falls in. */
  scale?: { label: string; value: number }[];
  bands?: { min: number; label: string; text: string }[];
  /** job.start: who runs it, and the steps it reports. */
  runner?: "page-reader" | "webhook";
  steps?: string[];
  limitSeconds?: number;
  /** A page-reader job: how many of the pages the home page links to it also reads for services and questions (1 to 5). */
  pages?: number;
  /** job.status, share.create, handoff.send: the tool whose latest result this one works on. */
  of?: string;
  /** share.create: the page's title, with {placeholders} from the result. */
  shareTitle?: string;
  /** mail.send: the email the person gets, with {placeholders} from the result and {seconds}. Plain text, one paragraph a line. */
  mail?: { subject: string; lines: string[] };
};
export type Button = { label: string; go?: string; call?: string; args?: Record<string, unknown>; then?: string; href?: string; ask?: string; primary?: boolean };
export type Screen = {
  id: string;
  kind: "choices" | "bars" | "questions" | "score" | "player" | "form" | "steps-timer" | "note" | "custom" | "game";
  title?: string;
  text?: string;
  load?: string;
  use?: string | string[];
  pick?: string;
  submit?: string;
  then?: string;
  fail?: string;
  start?: string;
  status?: string;
  every?: number;
  fields?: Field[];
  submitLabel?: string;
  /** form: fixed values sent with what the person typed, with {placeholders} from the results. */
  args?: Record<string, string>;
  chime?: boolean;
  /** A short mark under the title, with {placeholders} from the results; drawn only when each of them has a value. */
  badge?: string;
  /** A tool that reads, called again while the screen is open (at most every 15 seconds) and when the person comes back to the chat. */
  refresh?: { tool: string; every?: number };
  buttons?: Button[];
};
export type Activity = {
  id: string;
  name: string;
  summary: string;
  author: { name: string; url?: string; github?: string };
  needs: string;
  uses: string[];
  menu: { title: string; description?: string; ask: string };
  data?: Dataset[];
  tools: Tool[];
  screens: Screen[];
  start: string;
  cover?: string;
};
export type Row = Record<string, string>;
export type Sample = {
  business: { name: string; subtitle?: string; logo?: string };
  data?: Record<string, Row[]>;
  /** Votes already cast, per data file, so a preview shows real-looking bars. */
  tallies?: Record<string, number[]>;
  /** What a job returns here, and how long it pretends to take. */
  job?: { ms?: number; result: unknown; fail?: string };
  /** The tool calls, in order, a customer would make: the checker runs them and the pictures are drawn from them. */
  walk: [tool: string, args: Record<string, unknown>][];
};
export type Result = Record<string, unknown>;

/** What every capability offers, and what each operation needs in the tool that names it. */
export const CAPABILITIES: Record<string, { ops: Record<string, { reads: boolean; needs: (keyof Tool)[] }>; restricted?: boolean; what: string }> = {
  data: { what: "The rows of one of the activity's data files.", ops: { rows: { reads: true, needs: ["dataset"] } } },
  tally: { what: "Counts choices: one per chat session, totals on request.", ops: { read: { reads: true, needs: ["dataset"] }, vote: { reads: false, needs: ["dataset"] } } },
  score: { what: "Adds answers up by weight into a score and a band.", ops: { questions: { reads: true, needs: ["dataset", "scale"] }, compute: { reads: true, needs: ["dataset", "scale", "bands"] } } },
  media: { what: "A business's own video and audio clips, played in the card on a tap.", ops: { list: { reads: true, needs: ["dataset"] } } },
  job: { what: "A background task with named steps and a status the card follows.", ops: { start: { reads: false, needs: ["runner", "steps"] }, status: { reads: true, needs: ["of"] } } },
  share: { what: "A page for one result, to pass on: not indexed, gone after 7 days.", ops: { create: { reads: false, needs: ["of"] } } },
  handoff: { what: "Sends a result to the business, once the person has seen it and said yes.", ops: { send: { reads: false, needs: [] } } },
  mail: { what: "Emails the person their own result, from the platform, once they have seen what goes out and said yes.", restricted: true, ops: { send: { reads: false, needs: ["of", "mail"] } } },
  claim: { what: "Keeps a result for 7 days under a one-time code the person enters in the platform's portal, signed in, to start from it.", restricted: true, ops: { create: { reads: false, needs: ["of"] }, status: { reads: true, needs: [] } } },
};
/** Runners only BizPlug's own activities may name at first. */
export const RESTRICTED_RUNNERS = ["page-reader"];
export const YOUTUBE_ID = /(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/))([A-Za-z0-9_-]{11})(?:[?&#/]|$)/;

const code = (n = 6) => randomBytes(n).toString("base64url").replace(/[-_]/g, "x").slice(0, n).toLowerCase();
const today = () => new Date().toISOString().slice(0, 10);
const fill = (text: string, from: unknown) =>
  text.replace(/\{([a-z0-9_.]+)\}/gi, (_, path: string) => {
    const v = path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Result)[k] : undefined), from);
    return v === undefined || v === null ? "" : String(v);
  });
/** "0:00 Welcome | 1:20 Pricing" as chapters. */
export const chapters = (text: string) =>
  (text || "")
    .split("|")
    .map((part) => /^\s*(?:(\d+):)?(\d+):(\d{2})\s+(.+?)\s*$/.exec(part))
    .filter((m): m is RegExpExecArray => Boolean(m))
    .map((m) => ({ t: Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), label: m[4] }));

/** How long a job took, in seconds with one decimal: the card's own clock when it is close to the server's. */
export function secondsOf(result: Result | undefined, shown: unknown): string {
  const server = Number(result?.elapsed_ms) / 1000;
  const card = Number(shown);
  if (Number.isFinite(card) && card > 0 && card <= 120 && (!Number.isFinite(server) || Math.abs(card - server) <= 3)) return card.toFixed(1);
  return Number.isFinite(server) && server > 0 ? server.toFixed(1) : "";
}
export const EMAIL = /^[^\s@<>"',;]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/i;
/** mail.send: the email for this person, filled from the result it is about, or why there is none. */
export function mailOf(tool: Tool, of: Result | undefined, args: Record<string, unknown>): { to: string; subject: string; lines: string[]; summary: { label: string; value: string }[] } | { error: string } {
  if (!tool.mail || !of || (of.status && of.status !== "ready")) return { error: "There is nothing to email yet." };
  const to = String(args.email ?? "").trim().toLowerCase();
  if (!EMAIL.test(to)) return { error: "That email address does not look right." };
  const from = { ...of, seconds: secondsOf(of, args.seconds) };
  const one = (t: string) => fill(t, from).replace(/[\r\n]+/g, " ").trim();
  const subject = one(tool.mail.subject).slice(0, 140);
  const lines = tool.mail.lines.map(one).filter(Boolean).map((l) => l.slice(0, 600));
  return { to, subject, lines, summary: [{ label: "To", value: to }, { label: "Subject", value: subject }] };
}

type Session = { votes: Map<string, number>; last: Record<string, Result> };
type Job = { tool: Tool; started: number; steps: string[]; done?: { at: number; result?: unknown; fail?: string }; replayMs?: number };

export class Kit {
  private sessions = new Map<string, Session>();
  private tallies = new Map<string, number[]>();
  private jobs = new Map<string, Job>();
  readonly shares = new Map<string, { title: string; activity: string; result: unknown; at: number }>();
  /** What handoff.send delivered: here, a list the playground shows. On BizPlug it is the business's inbox. */
  readonly outbox: { at: string; reference: string; activity: string; fields: Result }[] = [];
  /** What mail.send would have emailed: here, a list the playground shows. On BizPlug it goes to the person's inbox. */
  readonly mailbox: { at: string; to: string; subject: string; text: string }[] = [];
  /** What claim.create kept: here in memory. On BizPlug the portal's /portal/claim takes the code. */
  readonly claims = new Map<string, { activity: string; result: unknown; at: number }>();

  constructor(
    readonly activity: Activity,
    readonly sample: Sample,
    /** origin: where share pages are served. live: let the page-reader read real sites; otherwise jobs replay sample.job. */
    readonly opts: { origin?: string; live?: boolean; webhook?: string } = {},
  ) {}

  private session(id: string): Session {
    if (!this.sessions.has(id)) this.sessions.set(id, { votes: new Map(), last: {} });
    return this.sessions.get(id)!;
  }
  private rows(tool: Tool): Row[] {
    return this.sample.data?.[tool.dataset || ""] || [];
  }

  /** Run one of the activity's tools for one chat session. Never throws: a problem comes back as { error }. */
  async call(sessionId: string, name: string, args: Record<string, unknown> = {}): Promise<Result> {
    const tool = this.activity.tools.find((t) => t.name === name);
    if (!tool) return { error: `This activity has no tool "${name}".` };
    for (const f of tool.input || []) {
      const v = args[f.key];
      if (f.required && (v === undefined || v === null || v === "")) return { error: `${f.label || f.key} is required.` };
      if (v !== undefined && v !== "" && f.type === "url" && !/^(https:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(String(v))) return { error: `${f.label || f.key} must be a website address.` };
      if (v !== undefined && v !== "" && f.type === "email" && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(v))) return { error: `${f.label || f.key} must be an email address.` };
    }
    const s = this.session(sessionId);
    let result: Result;
    try {
      result = await this.run(tool, s, args);
    } catch (e) {
      result = { error: String((e as Error).message || e) };
    }
    if (!result.error) s.last[name] = result;
    return result;
  }

  private async run(tool: Tool, s: Session, args: Record<string, unknown>): Promise<Result> {
    const key = tool.capability + "." + tool.op;
    switch (key) {
      case "data.rows":
        return { rows: this.rows(tool) };

      case "tally.read":
      case "tally.vote": {
        const all = this.rows(tool);
        const index = all.findIndex((r) => !r.closes || r.closes >= today());
        const row = all[index >= 0 ? index : all.length - 1];
        if (!row) return { error: "There is no poll at the moment." };
        const choices = (row.choices || "").split("|").map((c) => c.trim()).filter(Boolean);
        const id = tool.dataset + ":" + Math.max(index, 0);
        if (!this.tallies.has(id)) this.tallies.set(id, choices.map((_, i) => this.sample.tallies?.[tool.dataset!]?.[i] ?? 0));
        const totals = this.tallies.get(id)!;
        const closed = index < 0;
        if (key === "tally.vote") {
          if (closed) return { error: "This poll is closed." };
          const choice = Number(args.choice);
          if (!Number.isInteger(choice) || choice < 0 || choice >= choices.length) return { error: "Pick one of the choices." };
          // One vote per chat session: a second vote changes nothing and returns the result.
          if (!s.votes.has(id)) {
            s.votes.set(id, choice);
            totals[choice]++;
          }
        }
        const voted = s.votes.has(id) ? s.votes.get(id)! : null;
        const open = voted !== null || closed || tool.show === "always";
        return { question: row.question, choices, voted, closed, ...(open ? { totals: [...totals], total: totals.reduce((a, b) => a + b, 0) } : {}), row };
      }

      case "score.questions":
        return { questions: this.rows(tool).map((r, i) => ({ id: r.id || "q" + (i + 1), text: r.question, about: r.about || "" })), scale: tool.scale };

      case "score.compute": {
        const answers = (args.answers || {}) as Record<string, unknown>;
        const top = Math.max(...(tool.scale || []).map((x) => x.value));
        let got = 0;
        let of = 0;
        const each: { text: string; about: string; value: number }[] = [];
        this.rows(tool).forEach((r, i) => {
          const id = r.id || "q" + (i + 1);
          if (answers[id] === undefined || answers[id] === "") return;
          const value = Math.max(0, Math.min(top, Number(answers[id]) || 0));
          const weight = Number(r.weight) || 1;
          got += value * weight;
          of += top * weight;
          each.push({ text: r.question, about: r.about || r.question, value });
        });
        if (!each.length) return { error: "Answer at least one question." };
        const score = Math.round((got / of) * 100);
        const band = [...(tool.bands || [])].sort((a, b) => b.min - a.min).find((b) => score >= b.min);
        const weakest = each.filter((e) => e.value < top).sort((a, b) => a.value - b.value).slice(0, 3).map((e) => e.about);
        return { score, band: band?.label || "", text: band?.text || "", weakest, answered: each.length, of: this.rows(tool).length, summary: `${score} out of 100` + (band ? `: ${band.label}` : "") };
      }

      case "media.list": {
        const clips = this.rows(tool).map((r) => {
          const yt = YOUTUBE_ID.exec(r.address || "");
          const kind = yt ? "youtube" : r.kind === "audio" || /\.(mp3|wav|m4a|ogg)(\?|$)/i.test(r.address || "") ? "audio" : "video";
          return { title: r.title, about: r.about || "", kind, ...(yt ? { youtube: yt[1], url: "https://www.youtube.com/watch?v=" + yt[1] } : { src: r.address }), poster: r.poster || "", chapters: chapters(r.chapters) };
        });
        return { clips };
      }

      case "job.start": {
        const id = code();
        const job: Job = { tool, started: Date.now(), steps: tool.steps || [] };
        this.jobs.set(id, job);
        const finish = (result?: unknown, fail?: string) => (job.done = { at: Date.now(), result, fail });
        if (tool.runner === "page-reader" && this.opts.live && args.website) {
          readHomePage(String(args.website), { name: args.name ? String(args.name) : undefined, pages: tool.pages }).then(
            (r) => (r.ok ? finish({ ...r.preview, business: { ...r.preview.business, logo: r.preview.business.logo ? (this.opts.origin || "") + "/img?u=" + encodeURIComponent(r.preview.business.logo) : "" }, built_in_ms: Date.now() - job.started }) : finish(undefined, r.reason)),
            (e) => finish(undefined, String(e)),
          );
        } else if (tool.runner === "webhook" && this.opts.webhook) {
          fetch(this.opts.webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ activity: this.activity.id, job: id, input: args }), signal: AbortSignal.timeout((tool.limitSeconds || 60) * 1000) })
            .then((r) => r.json())
            .then((r) => finish(r), (e) => finish(undefined, String(e)));
        } else {
          // Replay: the sample result, after the sample's time.
          job.replayMs = this.sample.job?.ms ?? 4000;
        }
        return { job: id, status: "building", started_at: new Date(job.started).toISOString(), steps: job.steps.map((name) => ({ name, done: false })), limit_seconds: tool.limitSeconds || null };
      }

      case "job.status": {
        const job = this.jobs.get(String(args.job || (s.last[tool.of || ""] as Result | undefined)?.job || ""));
        if (!job) return { error: "There is no such job. Start again." };
        const elapsed = Date.now() - job.started;
        if (job.replayMs !== undefined && !job.done && elapsed >= job.replayMs) job.done = { at: job.started + job.replayMs, result: this.sample.job?.result, fail: this.sample.job?.fail };
        const span = job.replayMs ?? 1500;
        const through = job.done ? job.steps.length : Math.min(job.steps.length - 1, Math.floor((elapsed / span) * job.steps.length));
        const steps = job.steps.map((name, i) => ({ name, done: i < through }));
        if (!job.done) return { status: "building", steps, elapsed_ms: elapsed };
        if (job.done.fail) return { status: "failed", reason: job.done.fail, steps, elapsed_ms: job.done.at - job.started };
        return { status: "ready", steps, elapsed_ms: job.done.at - job.started, result: job.done.result };
      }

      case "share.create": {
        const of = s.last[tool.of || ""];
        if (!of || (of.status && of.status !== "ready")) return { error: "There is nothing to share yet." };
        const id = code(8);
        this.shares.set(id, { title: fill(tool.shareTitle || this.activity.name, of), activity: this.activity.id, result: of, at: Date.now() });
        return { share_url: (this.opts.origin || "https://www.bizplug.ai") + "/share/" + id, expires_in_days: 7 };
      }

      case "handoff.send": {
        const of = tool.of ? s.last[tool.of] : undefined;
        const fields: Result = {};
        for (const f of tool.input || []) if (f.key !== "confirmed" && args[f.key] !== undefined && args[f.key] !== "") fields[f.label || f.key] = args[f.key];
        if (of?.summary) fields["Result"] = of.summary;
        if (Array.isArray(of?.weakest) && of.weakest.length) fields["Points to work on"] = (of.weakest as string[]).join("; ");
        if (Array.isArray(of?.choices) && typeof of?.voted === "number") fields["Their answer"] = `${of.question} ${(of.choices as string[])[of.voted]}`;
        const summary = Object.entries(fields).map(([label, value]) => ({ label, value: String(value) }));
        // The rule every BizPlug plug-in follows: nothing is sent until the person has seen it and said yes.
        if (args.confirmed !== true) return { confirm: true, to: this.sample.business.name, summary };
        const reference = "REQ-" + code(5).toUpperCase();
        this.outbox.push({ at: new Date().toISOString(), reference, activity: this.activity.id, fields });
        return { sent: true, reference, to: this.sample.business.name };
      }
      case "mail.send": {
        const mail = mailOf(tool, s.last[tool.of ?? ""], args);
        if ("error" in mail) return mail;
        // Nothing is emailed until the person has seen it and said yes.
        if (args.confirmed !== true) return { confirm: true, to: mail.to, summary: mail.summary };
        this.mailbox.push({ at: new Date().toISOString(), to: mail.to, subject: mail.subject, text: mail.lines.join("\n\n") });
        return { sent: true, to: mail.to };
      }
      case "claim.create": {
        const of = s.last[tool.of ?? ""];
        if (!of || (of.status && of.status !== "ready")) return { error: "There is nothing to keep yet." };
        const raw = code(10).toUpperCase();
        this.claims.set(raw, { activity: this.activity.id, result: of, at: Date.now() });
        const shown = `${raw.slice(0, 5)}-${raw.slice(5)}`;
        return { code: shown, claim_url: `${this.opts.origin ?? "http://localhost:4173"}/claim?code=${shown}`, expires_in_days: 7 };
      }
      // What became of the code this chat saved: here only the code and when the steps were first opened. On BizPlug
      // `done` also names the steps the portal says are reached (signup, industry, data, requests, test, production).
      case "claim.status": {
        const latest = [...this.claims.keys()].pop();
        if (!latest) return { code: null };
        const shown = `${latest.slice(0, 5)}-${latest.slice(5)}`;
        const prior = s.last[tool.name] as Result | undefined;
        return { code: shown, start_url: `${this.opts.origin ?? "http://localhost:4173"}/claim?code=${shown}`, started_at: prior?.code === shown && Number(prior.started_at) ? Number(prior.started_at) : Date.now(), done: {} };
      }
    }
    return { error: `The kit has no ${key}.` };
  }

  /** Run sample.json's walk as one customer, and return every tool's latest result: what the screens draw from. */
  async walk(sessionId = "walk"): Promise<{ results: Record<string, Result>; problems: string[] }> {
    const problems: string[] = [];
    for (const [name, args] of this.sample.walk || []) {
      let r = await this.call(sessionId, name, args);
      // A job in the walk is followed until it ends, as the card would.
      const tool = this.activity.tools.find((t) => t.name === name);
      if (tool?.capability === "job" && tool.op === "status") {
        for (let i = 0; i < 200 && r.status === "building"; i++) {
          await new Promise((ok) => setTimeout(ok, 50));
          r = await this.call(sessionId, name, args);
        }
      }
      if (r.error) problems.push(`walk: ${name} answered "${r.error}"`);
    }
    return { results: this.session(sessionId).last, problems };
  }
}
