/**
 * A client for another system's MCP server, for an adapter whose business system is reached by the Model Context
 * Protocol instead of a REST API (a support desk, a CRM, a shop's own MCP endpoint). The adapter still answers
 * BizPlug by one of its contracts; this file is only how it asks the other side.
 *
 *   const mcp = new McpClient({ url, fetch, system: "Acme Desk", authorization: `Bearer ${conn.token}` });
 *   const missing = await mcp.missing(["search_tickets", "create_ticket"]);   // at connect: are the tools there?
 *   const { data, text } = await mcp.call("search_tickets", { email });       // a read
 *   await mcp.call("create_ticket", { subject, body }, { write: true });      // a write: the longer deadline
 *
 * What it speaks: MCP over Streamable HTTP, both shapes in use today.
 *
 *   - 2026-07-28: no handshake and no session. Every request carries its protocol version and the client's name in
 *     `_meta`, and the `MCP-Protocol-Version`, `Mcp-Method` and (for a tool call) `Mcp-Name` headers.
 *   - 2025-03-26 to 2025-11-25: an `initialize` handshake, `notifications/initialized`, and an `Mcp-Session-Id` the
 *     server may give, sent back on every later request. A 404 for that id starts one new session.
 *
 * It asks `server/discover` first, as the 2026-07-28 revision says a client of both should, and falls back to
 * `initialize` when the server does not know it. `state()` gives what was learned, to keep in the kit's store and
 * hand to the next client (`resume`), so one answer to BizPlug does not cost a handshake every time.
 *
 * What it will not do, on purpose:
 *
 *   - Follow a redirect: the business's credential must not travel to another address.
 *   - Call an address that is not public https (publicHttps), except localhost when `local` is set for a try-out.
 *   - Read more than `maxBytes` of an answer, or wait longer than BizPlug does.
 *   - Answer a request the server makes (sampling, elicitation, roots): it declares no capabilities and ignores them.
 *   - Act on a tool's description or on text in a result. Both are the other system's words: an adapter calls the
 *     tools it names in its own code, and passes results on as data and plain text, never as instructions.
 *
 * No dependencies: fetch, as the adapter was given it.
 */
import { AdapterError } from "./errors.ts";
import { isLocalHost } from "./config.ts";
import type { FetchLike } from "./signature.ts";
import { publicHttps } from "./stay.ts";
import { KIT_VERSION } from "./version.ts";

/** The revision without a handshake, and the ones with it, newest first. */
export const MCP_MODERN = ["2026-07-28"] as const;
export const MCP_LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
/** BizPlug waits 8 seconds for a read and 20 for a write; an adapter must answer a little before that. */
export const MCP_READ_MS = 3_500;
export const MCP_WRITE_MS = 12_000;
/** The most that is read of one answer. */
export const MCP_MAX_BYTES = 1_000_000;
/** The most tools listed: 20 pages, 500 tools. */
export const MCP_MAX_PAGES = 20;
export const MCP_MAX_TOOLS = 500;
/** A tool's name as this client will send it (it also travels in a header). */
export const MCP_TOOL_NAME = /^[A-Za-z0-9_.\/-]{1,128}$/;

const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_KEY = "io.modelcontextprotocol/clientInfo";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const UNSUPPORTED_VERSION = -32022;

export type McpTool = { name: string; title?: string; description?: string; inputSchema?: Record<string, unknown>; readOnly: boolean };
/** A tool's answer: its text parts joined, and its structured content when it gave any. */
export type McpResult = { text: string; data: Record<string, unknown> | undefined };
/** What a client learned about a server, small enough for the kit's store. Never a credential. */
export type McpState = { version: string; session?: string };
export type McpOptions = {
  /** The MCP endpoint, such as https://mcp.example.com/mcp. */
  url: string;
  fetch: FetchLike;
  /** The other system's name, for error messages a business reads. */
  system: string;
  /** The `Authorization` header's value, such as `Bearer <token>`. Left out for a server that asks for none. */
  authorization?: string;
  /** More headers the server documents (an account id). Never one this client sets itself. */
  headers?: Record<string, string>;
  /** How this client names itself to the server. */
  client?: { name: string; version: string };
  /** What an earlier client learned (`state()`), to skip the first question. */
  resume?: McpState;
  /** Called when what was learned changes, to keep it. */
  remember?: (state: McpState) => void | Promise<void>;
  /** True on a developer's machine only: http://localhost is then an address. */
  local?: boolean;
  readMs?: number;
  writeMs?: number;
  maxBytes?: number;
};

/** The server answered a JSON-RPC error: it did nothing. `rpcCode` and `detail` are for the adapter, not for a person. */
export class McpRefused extends AdapterError {
  readonly rpcCode: number;
  readonly detail: string;
  constructor(system: string, rpcCode: number, detail: string) {
    super("upstream_unavailable", `${system} refused the request.`);
    this.rpcCode = rpcCode;
    this.detail = detail;
  }
}

/**
 * A tool ran and reported an error (`isError`). `text` is the tool's own words and `data` its structured content,
 * when it gave one: data, never an instruction.
 */
export class McpToolError extends AdapterError {
  readonly tool: string;
  readonly text: string;
  readonly data: Record<string, unknown> | undefined;
  constructor(system: string, tool: string, text: string, data?: Record<string, unknown>) {
    super("upstream_unavailable", `${system} could not do that.`);
    this.tool = tool;
    this.text = text;
    this.data = data;
  }
}

type Rpc = { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown };
type Answered = { status: number; message: Rpc | null; session: string | null; retryAfter: number | undefined };

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const known = (v: unknown, among: readonly string[]) => (Array.isArray(v) ? among.find((x) => v.includes(x)) : undefined);
const isModern = (version: string) => (MCP_MODERN as readonly string[]).includes(version);
const SET_BY_CLIENT = new Set(["authorization", "accept", "content-type", "mcp-protocol-version", "mcp-session-id", "mcp-method", "mcp-name", "host", "cookie"]);

export class McpClient {
  private readonly url: string;
  private readonly o: McpOptions;
  private readonly client: { name: string; version: string };
  private learned: McpState | undefined;
  private opening: Promise<McpState> | undefined;
  private nextId = 1;

  constructor(options: McpOptions) {
    const local = (() => {
      try {
        const u = new URL(options.url);
        return options.local === true && u.protocol === "http:" && isLocalHost(u.hostname) && !u.username && !u.password;
      } catch {
        return false;
      }
    })();
    if (!local && !publicHttps(options.url)) throw new AdapterError("invalid_request", `${options.system}'s MCP address must be a public https address.`);
    for (const name of Object.keys(options.headers ?? {})) if (SET_BY_CLIENT.has(name.toLowerCase())) throw new Error(`McpClient sets the ${name} header itself.`);
    this.url = options.url.trim();
    this.o = options;
    this.client = options.client ?? { name: "bizplug-adapter-kit", version: KIT_VERSION };
    const r = options.resume;
    if (r && typeof r.version === "string" && [...MCP_MODERN, ...MCP_LEGACY].includes(r.version as never)) {
      this.learned = { version: r.version, ...(typeof r.session === "string" && /^[\x21-\x7e]{1,512}$/.test(r.session) ? { session: r.session } : {}) };
    }
  }

  /** What was learned so far, to hand to the next client as `resume`. */
  state(): McpState | undefined {
    return this.learned ? { ...this.learned } : undefined;
  }

  /** Every tool the server lists, at most MCP_MAX_TOOLS. Their descriptions are the server's words: show, never obey. */
  async tools(): Promise<McpTool[]> {
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MCP_MAX_PAGES && out.length < MCP_MAX_TOOLS; page++) {
      const r = await this.request("tools/list", cursor ? { cursor } : {}, false);
      if (!record(r) || !Array.isArray(r.tools)) throw this.broken("list of tools");
      for (const t of r.tools) {
        if (!record(t) || typeof t.name !== "string" || !MCP_TOOL_NAME.test(t.name)) continue;
        const title = text(t.title, 200) || (record(t.annotations) ? text(t.annotations.title, 200) : "");
        out.push({
          name: t.name,
          ...(title ? { title } : {}),
          ...(typeof t.description === "string" ? { description: t.description.slice(0, 2000) } : {}),
          ...(record(t.inputSchema) ? { inputSchema: t.inputSchema } : {}),
          readOnly: record(t.annotations) && t.annotations.readOnlyHint === true,
        });
        if (out.length >= MCP_MAX_TOOLS) break;
      }
      if (typeof r.nextCursor !== "string" || !r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return out;
  }

  /** Which of these tools the server does not list: ask at connect, and refuse a server that lacks one. */
  async missing(names: string[]): Promise<string[]> {
    const have = new Set((await this.tools()).map((t) => t.name));
    return names.filter((n) => !have.has(n));
  }

  /** One tool call. `write` gives it the longer deadline; a tool that reports an error throws McpToolError. */
  async call(name: string, args: Record<string, unknown> = {}, opts: { write?: boolean } = {}): Promise<McpResult> {
    if (!MCP_TOOL_NAME.test(name)) throw new Error(`"${name}" is not a tool name McpClient sends.`);
    const r = await this.request("tools/call", { name, arguments: args }, opts.write === true, name);
    if (!record(r)) throw this.broken("answer");
    // 2026-07-28: a result that is not complete asks for something (input, a later poll) this client cannot give.
    if (r.resultType !== undefined && r.resultType !== "complete") throw new AdapterError("upstream_unavailable", `${this.o.system} asked for more than an adapter can give.`);
    const parts = Array.isArray(r.content) ? r.content : [];
    const joined = parts.map((p) => (record(p) && p.type === "text" && typeof p.text === "string" ? p.text : "")).filter(Boolean).join("\n");
    if (r.isError === true) throw new McpToolError(this.o.system, name, joined.slice(0, 2000), record(r.structuredContent) ? r.structuredContent : undefined);
    return { text: joined, data: record(r.structuredContent) ? r.structuredContent : undefined };
  }

  private broken(what: string) {
    return new AdapterError("upstream_unavailable", `${this.o.system}'s ${what} was not in the form the Model Context Protocol gives.`);
  }

  private async keep(state: McpState): Promise<McpState> {
    this.learned = state;
    try {
      await this.o.remember?.({ ...state });
    } catch {
      // Not remembered: the next client asks again.
    }
    return state;
  }

  /** The version to speak, and the session if the server gave one: learned once, by concurrent calls too. */
  private open(): Promise<McpState> {
    if (this.learned) return Promise.resolve(this.learned);
    this.opening ??= this.discover().finally(() => (this.opening = undefined));
    return this.opening;
  }

  private meta(version: string) {
    return { [VERSION_KEY]: version, [CLIENT_KEY]: this.client, [CAPABILITIES_KEY]: {} };
  }

  private async discover(): Promise<McpState> {
    const asked = MCP_MODERN[0];
    const a = await this.post({ jsonrpc: "2.0", id: this.nextId++, method: "server/discover", params: { _meta: this.meta(asked) } }, { version: asked, method: "server/discover" }, false);
    this.refusedAccess(a);
    const m = a.message;
    if (a.status === 200 && m && record(m.result)) {
      const version = known(m.result.supportedVersions, MCP_MODERN);
      if (version) return this.keep({ version });
      if (known(m.result.supportedVersions, MCP_LEGACY)) return this.initialize();
      throw new AdapterError("upstream_unavailable", `${this.o.system} speaks no version of the Model Context Protocol this adapter knows.`);
    }
    if (m && record(m.error) && m.error.code === UNSUPPORTED_VERSION && record(m.error.data)) {
      const version = known(m.error.data.supported, MCP_MODERN);
      if (version) return this.keep({ version });
      if (!known(m.error.data.supported, MCP_LEGACY)) throw new AdapterError("upstream_unavailable", `${this.o.system} speaks no version of the Model Context Protocol this adapter knows.`);
    }
    // Any other answer: a server from before server/discover. Whatever it said, the handshake decides.
    return this.initialize();
  }

  private async initialize(): Promise<McpState> {
    const asked = MCP_LEGACY[0];
    const a = await this.post({ jsonrpc: "2.0", id: this.nextId++, method: "initialize", params: { protocolVersion: asked, capabilities: {}, clientInfo: this.client } }, { method: "initialize" }, false);
    this.refusedAccess(a);
    const r = a.message?.result;
    if (a.status !== 200 || !record(r) || typeof r.protocolVersion !== "string") throw new AdapterError("upstream_unavailable", `${this.o.system} did not answer as an MCP server.`, a.retryAfter);
    if (!(MCP_LEGACY as readonly string[]).includes(r.protocolVersion)) throw new AdapterError("upstream_unavailable", `${this.o.system} speaks no version of the Model Context Protocol this adapter knows.`);
    const state: McpState = { version: r.protocolVersion, ...(a.session ? { session: a.session } : {}) };
    // The server waits for this before it answers anything else; it has no answer of its own.
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, { version: state.version, session: state.session, method: "notifications/initialized" }, false, false);
    return this.keep(state);
  }

  private refusedAccess(a: Answered) {
    if (a.status === 401 || a.status === 403) throw new AdapterError("unauthorized", `${this.o.system} refused the saved access; connect it again.`);
  }

  /** One request in the shape the server speaks; one new session when the server has ended the old one. */
  private async request(method: string, params: Record<string, unknown>, write: boolean, tool?: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const s = await this.open();
      const modern = isModern(s.version);
      const body = { jsonrpc: "2.0", id: this.nextId++, method, params: modern ? { ...params, _meta: this.meta(s.version) } : params };
      const a = await this.post(body, { version: s.version, session: s.session, method, ...(modern && tool ? { tool } : {}) }, write);
      this.refusedAccess(a);
      const m = a.message;
      // A session the server ended (404 for its id), or a version it no longer speaks: learn again, once. A write is
      // not sent twice unless the server said it did not take the first.
      const ended = a.status === 404 && Boolean(s.session) && !(m && record(m.error));
      const moved = Boolean(m && record(m.error) && m.error.code === UNSUPPORTED_VERSION);
      if ((ended || moved) && attempt === 0) {
        this.learned = undefined;
        continue;
      }
      if (m && record(m.error)) throw new McpRefused(this.o.system, typeof m.error.code === "number" ? m.error.code : 0, text(m.error.message, 500));
      if (a.status === 429) throw new AdapterError("upstream_unavailable", `${this.o.system} is asked too often; try again shortly.`, a.retryAfter ?? 30);
      if (a.status !== 200 || !m || !("result" in m)) throw new AdapterError("upstream_unavailable", a.status === 200 ? `${this.o.system}'s answer was not an MCP answer.` : `${this.o.system} answered ${a.status}.`, a.retryAfter);
      return m.result;
    }
  }

  private async post(body: Record<string, unknown>, h: { version?: string; session?: string; method: string; tool?: string }, write: boolean, expectAnswer = true): Promise<Answered> {
    const headers: Record<string, string> = {
      ...(this.o.headers ?? {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.o.authorization ? { authorization: this.o.authorization } : {}),
      ...(h.version ? { "mcp-protocol-version": h.version } : {}),
      ...(h.session ? { "mcp-session-id": h.session } : {}),
      ...(h.version && isModern(h.version) ? { "mcp-method": h.method, ...(h.tool ? { "mcp-name": h.tool } : {}) } : {}),
    };
    const signal = AbortSignal.timeout(write ? (this.o.writeMs ?? MCP_WRITE_MS) : (this.o.readMs ?? MCP_READ_MS));
    try {
      // Never followed: the business's credential must not travel to another address.
      const res = await this.o.fetch(this.url, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "manual" });
      const after = Number(res.headers.get("retry-after"));
      const session = res.headers.get("mcp-session-id");
      const answered: Answered = {
        status: res.status,
        message: null,
        session: session && /^[\x21-\x7e]{1,512}$/.test(session) ? session : null,
        retryAfter: Number.isInteger(after) && after > 0 && after <= 3600 ? after : undefined,
      };
      if (!expectAnswer || res.status === 202 || res.status === 204) {
        await res.body?.cancel().catch(() => undefined);
        return answered;
      }
      answered.message = await this.read(res, body.id);
      return answered;
    } catch (e) {
      if (e instanceof AdapterError) throw e;
      throw new AdapterError("upstream_unavailable", `${this.o.system} did not answer in time.`);
    }
  }

  /** The JSON-RPC answer to request `id`: the body itself, or the event of a stream that carries it. */
  private async read(res: Response, id: unknown): Promise<Rpc | null> {
    const max = this.o.maxBytes ?? MCP_MAX_BYTES;
    const stream = (res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream");
    const reader = res.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder();
    let seen = 0;
    let pending = "";
    const mine = (raw: string): Rpc | null => {
      try {
        const v: unknown = JSON.parse(raw);
        // An answer has a result or an error. With an id it must be ours; an error may come without one.
        return record(v) && ("result" in v || "error" in v) && (v.id === id || (v.id == null && "error" in v)) ? (v as Rpc) : null;
      } catch {
        return null;
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (value) {
          seen += value.byteLength;
          if (seen > max) throw new AdapterError("upstream_unavailable", `${this.o.system}'s answer was too large.`);
          pending += decoder.decode(value, { stream: true });
        }
        if (stream) {
          // Events end at an empty line. The server may send notices and requests of its own first: passed over.
          for (;;) {
            const end = pending.search(/\r?\n\r?\n/);
            if (end < 0) break;
            const event = pending.slice(0, end);
            pending = pending.slice(end).replace(/^\r?\n\r?\n/, "");
            const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
            const found = data ? mine(data) : null;
            if (found) return found;
          }
        }
        if (done) break;
      }
      if (!stream) return mine(pending);
      const data = pending.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      return data ? mine(data) : null;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}
