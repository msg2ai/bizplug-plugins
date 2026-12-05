/**
 * One conformance run against one adapter: the calls (signed as BizPlug signs, through the kit's caller), the checks
 * they produce, and the checks every contract shares (an answer against the OpenAPI file, an error's shape, a signed
 * offer, a write and what follows it). contracts.ts holds what is particular to each contract.
 */
import { verifyJws, type Jwks } from "../src/jws.ts";
import type { Caller } from "../src/caller.ts";
import { responseSchema, sameJson, validate, type Doc, type Issues } from "./schema.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Json = any;

export type Level = "pass" | "fail" | "warn" | "skip";
export type Check = { name: string; level: Level; detail?: string };

/** One answer, as conform reads it. `error` when there was no usable answer (no connection, a redirect, not JSON). */
export type Res = { status: number; json: Json; text: string; ms: number; error?: string };

export type CallOptions = {
  /** The connection token; null sends no Authorization. Default: the run's token. */
  token?: string | null;
  body?: unknown;
  /** false: no BizPlug-Signature. A text: that header instead. Default: signed (or `test` without a key). */
  sign?: false | string;
  /** A write call: BizPlug waits 20 s, not 8. */
  write?: boolean;
};

export type RunSetup = {
  contract: string;
  baseUrl: string;
  doc: Doc;
  caller: Caller;
  /** "key": signed as BizPlug signs; "test": `BizPlug-Signature: test` (an adapter in ADAPTER_TEST_MODE). */
  signing: "key" | "test";
  listingId: string;
  /** The host an offer's canonical_domain must name. */
  expectHost: string;
  /** The adapter is on this machine (http://127.0.0.1, localhost), tested with --insecure-local. */
  localRun: boolean;
  write: boolean;
  /** A write method asked for on the command line. */
  method?: string;
  now: () => number;
  onCheck?: (c: Check) => void;
};

const isObj = (v: unknown): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);
export { isObj };

export const DAY = 86_400_000;
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** A UTC date-time as the contracts write it (to the second, ending in Z). */
export const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A date-time as BizPlug reads one: UTC, ending in Z, a real moment; else NaN. */
export function parseDateTime(value: unknown): number {
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$/.exec(value) : null;
  if (!m) return NaN;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const d = new Date(t);
  const exists = d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] && d.getUTCHours() === +m[4];
  return exists ? t + (m[7] ? Math.round(Number(m[7]) * 1000) : 0) : NaN;
}

/**
 * A value normalised for comparing what was asked with what an offer signs: arrays in any order, date-times as
 * instants, and an empty list the same as none (an adapter may sign `options: []` for a line asked without options).
 */
function normal(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normal).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && !(Array.isArray(x) && !x.length)).map(([k, x]) => [k, normal(x)]));
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v)) return new Date(Date.parse(v)).toISOString();
  return v;
}

/** At most `n` problems in one line, and how many more there are. */
export const listed = (problems: string[], n = 6) => (problems.length > n ? `${problems.slice(0, n).join("; ")}; and ${problems.length - n} more` : problems.join("; "));

const READ_LIMIT_MS = 8_000;
const WRITE_LIMIT_MS = 20_000;
const MAX_BODY = 1_000_000;

export class Run {
  readonly checks: Check[] = [];
  readonly s: RunSetup;
  token = "";
  jwks: Jwks | null = null;

  constructor(setup: RunSetup) {
    this.s = setup;
  }

  get contract() {
    return this.s.contract;
  }
  /** The contracts after stay/1 require BizPlug's signature on every call, reads included. */
  get draft() {
    return this.s.contract !== "stay/1";
  }

  add(name: string, level: Level, detail?: string) {
    const c: Check = detail ? { name, level, detail } : { name, level };
    this.checks.push(c);
    this.s.onCheck?.(c);
  }
  pass = (name: string, detail?: string) => this.add(name, "pass", detail);
  fail = (name: string, detail: string) => this.add(name, "fail", detail);
  warn = (name: string, detail: string) => this.add(name, "warn", detail);
  skip = (name: string, detail: string) => this.add(name, "skip", detail);
  /** One check from what went wrong: failures fail it, warnings alone warn, nothing passes it. */
  verdict(name: string, issues: Issues | string[], detail?: string): boolean {
    const i = Array.isArray(issues) ? { fails: issues, warns: [] } : issues;
    if (i.fails.length) this.fail(name, listed(i.fails));
    else if (i.warns.length) this.warn(name, `${detail ? `${detail}; ` : ""}${listed(i.warns)}`);
    else this.pass(name, detail);
    return !i.fails.length;
  }
  /** A check that fails or only warns, as the contract says it must or should. */
  must(name: string, ok: boolean, why: string, should = false, detail?: string) {
    if (ok) this.pass(name, detail);
    else if (should) this.warn(name, why);
    else this.fail(name, why);
  }

  /** One call to the adapter, as BizPlug makes it. Never throws. */
  async call(method: "GET" | "POST" | "DELETE", path: string, o: CallOptions = {}): Promise<Res> {
    const started = Date.now();
    const token = o.token === null ? undefined : (o.token ?? this.token) || undefined;
    const signature = o.sign === false ? false : typeof o.sign === "string" ? o.sign : this.s.signing === "test" ? "test" : undefined;
    try {
      const a = await this.s.caller.call(method, path, { token, body: o.body, signature, headers: { "bizplug-contract": this.s.contract, "user-agent": "bizplug-conform/1 (+kit/bin/conform.ts)" } });
      const ms = Date.now() - started;
      const res: Res = { status: a.status, json: a.json, text: a.text, ms };
      if (a.text.length > MAX_BODY) return { ...res, error: "the answer is over 1 MB" };
      if (a.status >= 300 && a.status < 400) return { ...res, error: `answered a redirect (${a.status}${a.headers.get("location") ? ` to ${a.headers.get("location")}` : ""}); BizPlug follows none` };
      if (a.json === null && a.text) {
        try {
          res.json = JSON.parse(a.text);
        } catch {
          return { ...res, error: `the answer is not JSON (${a.status}: ${a.text.slice(0, 80).replace(/\s+/g, " ")})` };
        }
      }
      return res;
    } catch (e) {
      const err = e as Error;
      return { status: 0, json: null, text: "", ms: Date.now() - started, error: err.name === "TimeoutError" ? "no answer within 25 s" : `could not connect: ${err.message}` };
    }
  }

  /** The error message an answer carries, for a check's detail. */
  said = (r: Res) => (r.error ? r.error : `${r.status}${isObj(r.json) && isObj(r.json.error) && r.json.error.message ? `: ${String(r.json.error.message).slice(0, 160)}` : ""}`);

  /** What is wrong with an answer: the status, the time it took, and its body against the contract's OpenAPI file. */
  answerIssues(r: Res, method: string, template: string, expect: number[] = [200], write = false): Issues {
    if (r.error) return { fails: [r.error], warns: [] };
    if (!expect.includes(r.status)) return { fails: [`status ${this.said(r)}, expected ${expect.join(" or ")}`], warns: [] };
    const fails: string[] = [];
    const limit = write ? WRITE_LIMIT_MS : READ_LIMIT_MS;
    if (r.ms > limit) fails.push(`answered in ${(r.ms / 1000).toFixed(1)} s; BizPlug waits ${limit / 1000} s`);
    const { schema } = responseSchema(this.s.doc, method, template, r.status === 201 ? 200 : r.status);
    if (!schema) return { fails, warns: [] };
    const v = validate(this.s.doc, schema, r.json);
    return { fails: [...fails, ...v.fails], warns: v.warns };
  }

  /** A read call whose answer is checked against the contract. The body, when there is one to go on with. */
  async read(name: string, method: "GET" | "POST", path: string, template: string, o: CallOptions & { detail?: (j: Json) => string | undefined } = {}): Promise<Json | null> {
    const r = await this.call(method, path, o);
    const issues = this.answerIssues(r, method, template);
    const usable = !r.error && r.status === 200 && isObj(r.json);
    this.verdict(name, issues, usable && o.detail ? o.detail(r.json) : undefined);
    return usable ? r.json : null;
  }

  /** An error answer: the status, `{ error: { code, message } }` with the contract's code, and the Error schema. */
  errorShape(name: string, r: Res, status: number, code: string, template?: string, method = "GET"): boolean {
    if (r.error) return this.verdict(name, [r.error]);
    const fails: string[] = [];
    if (r.status !== status) fails.push(`status ${r.status}, expected ${status}`);
    const e = isObj(r.json) && isObj(r.json.error) ? r.json.error : null;
    if (!e) fails.push('the body is not { "error": { "code", "message" } }');
    else {
      if (e.code !== code) fails.push(`error.code is ${JSON.stringify(e.code)}, expected "${code}"`);
      if (typeof e.message !== "string" || !e.message) fails.push("error.message is missing");
    }
    if (!fails.length && template) {
      const { schema } = responseSchema(this.s.doc, method, template, status);
      if (schema) fails.push(...validate(this.s.doc, schema, r.json).fails);
    }
    return this.verdict(name, fails);
  }

  /** A call BizPlug's signature must be on: 401 passes, another 4xx is worth a look, an answer fails (or warns, for a `should`). */
  refused(name: string, r: Res, should = false) {
    if (r.error) return this.fail(name, r.error);
    if (r.status === 401) return this.pass(name, "401");
    if (r.status >= 400 && r.status < 500) return this.warn(name, `refused with ${this.said(r)}; BizPlug reads a refused signature as 401 unauthorized (a connection to renew)`);
    const why = `answered ${r.status} without BizPlug's signature: anyone holding a connection token could call it`;
    return should ? this.warn(name, `${why} (stay/1 §2.2: should be verified on read calls)`) : this.fail(name, why);
  }

  /**
   * A signed offer: its envelope, the EdDSA signature against the adapter's key set, the payload equal to `offer`,
   * who signed it for which listing, and its lifetime. `asked` is compared with the signed `request` (arrays in any
   * order). The offer's JWS when it can be used.
   */
  checkOffer(env: Json, o: { kind: string; asked?: Record<string, unknown>; available: boolean; contractField?: boolean }): { jws: string; offer: Json } | null {
    const p: string[] = [];
    if (!isObj(env)) {
      this.fail("signed offer", "offer is missing");
      return null;
    }
    if (env.kind !== `signed_${o.kind}`) p.push(`offer.kind is ${JSON.stringify(env.kind)}, must be "signed_${o.kind}"`);
    if (env.protocol_version !== "0.1") p.push('offer.protocol_version must be "0.1"');
    if (!isObj(env.offer)) p.push("offer.offer is missing");
    if (!isObj(env.signature) || typeof env.signature.jws !== "string") p.push('offer.signature must be { "jws": "<compact JWS>" }');
    this.verdict("offer envelope", p, `signed_${o.kind}`);
    if (!isObj(env.offer) || !isObj(env.signature) || typeof env.signature.jws !== "string") return null;
    const jws = env.signature.jws as string;
    const offer = env.offer;

    // The signature, against the key set the adapter publishes.
    if (!this.jwks) this.skip("offer signature (EdDSA, Ed25519)", "not checked: the adapter's key set could not be read");
    else {
      const v = verifyJws(jws, this.jwks);
      if (!v.ok) {
        const why: Record<string, string> = {
          malformed_jws: "the signature is not a compact JWS of base64url JSON",
          unsupported_alg: 'alg is not "EdDSA"',
          kid_missing: "the JWS header names no kid",
          unknown_kid: `no key with kid ${JSON.stringify(v.kid)} in the adapter's key set`,
          bad_signature: `the signature does not verify with key ${JSON.stringify(v.kid)}`,
          malformed_payload: "the JWS payload is not a JSON object",
        };
        this.fail("offer signature (EdDSA, Ed25519)", why[v.reason] ?? v.reason);
      } else {
        this.pass("offer signature (EdDSA, Ed25519)", `kid ${v.kid}`);
        this.must("signed payload equals the offer", sameJson(v.payload, offer), "the JWS payload differs from offer.offer: BizPlug reads the signed payload, never the unsigned copy");
      }
    }

    // Who signed it, for whom, and for how long.
    const q: string[] = [];
    const warns: string[] = [];
    if (offer.kind !== o.kind) q.push(`kind is ${JSON.stringify(offer.kind)}, must be "${o.kind}"`);
    if (offer.protocol_version !== "0.1") q.push('protocol_version must be "0.1"');
    if (o.contractField && offer.contract !== this.contract) q.push(`contract is ${JSON.stringify(offer.contract)}, must be "${this.contract}"`);
    if (offer.canonical_domain !== this.s.expectHost) q.push(`canonical_domain is ${JSON.stringify(offer.canonical_domain)}, must be ${this.s.expectHost} (the host of the base_url)`);
    else if (this.s.localRun) warns.push(`canonical_domain is ${this.s.expectHost}, this machine: right while you develop; deployed, it is the host of the listing's base_url`);
    if (offer.node_id !== this.s.listingId) q.push(`node_id is ${JSON.stringify(offer.node_id)}, must be the listing id ${this.s.listingId}`);
    const gen = parseDateTime(offer.generated_at);
    const until = parseDateTime(offer.valid_until);
    const now = this.s.now();
    if (Number.isNaN(gen) || Number.isNaN(until)) q.push("generated_at and valid_until must be UTC date-times ending in Z (2027-03-12T10:00:00Z)");
    else {
      if (gen > now + 60_000) q.push(`generated_at ${offer.generated_at} is in the future`);
      if (until <= now) q.push(`valid_until ${offer.valid_until} has already passed`);
      if (until <= gen) q.push("valid_until is not after generated_at");
      if (until - gen > 15 * 60_000) q.push(`valid for ${Math.round((until - gen) / 60_000)} minutes; at most 15`);
    }
    if (o.asked) {
      const r = isObj(offer.request) ? offer.request : null;
      if (!r) q.push("request is missing");
      else for (const [k, v] of Object.entries(o.asked)) if (v !== undefined && !sameJson(normal(r[k]), normal(v))) q.push(`request.${k} is ${JSON.stringify(r[k])}, asked ${JSON.stringify(v)}`);
    }
    const av = isObj(offer.availability) ? offer.availability : null;
    if (!av || typeof av.available !== "boolean") q.push("availability.available is missing");
    else if (av.available !== o.available) q.push(`availability.available is ${av.available}, but the answer's state says ${o.available ? "available" : "not available"}`);
    if (o.available && offer.agent_permission?.may_quote_as_official_direct_offer !== true) q.push("agent_permission.may_quote_as_official_direct_offer must be true, or BizPlug quotes nothing");
    this.verdict("offer: identity, lifetime and request", { fails: q, warns }, `node ${String(offer.node_id)}, valid until ${String(offer.valid_until)}`);
    return { jws, offer };
  }

  /** The offer's JWS with its payload changed and its signature kept: what an adapter must refuse. */
  static tamper(jws: string): string {
    const [h, p, s] = jws.split(".");
    let payload: Json;
    try {
      payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    } catch {
      return `${h}.${p}x.${s}`;
    }
    const price = isObj(payload.price) ? payload.price : null;
    if (price && typeof price.total === "number") price.total += 100;
    else if (price && typeof price.agent_total === "number") price.agent_total += 100;
    else payload.valid_until = isoSeconds(Date.now() + 14 * 60_000);
    return `${h}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${s}`;
  }

  /** A redirect URL BizPlug may send a customer to: https, or the adapter's own local address while developing. */
  linkProblem(url: unknown, name: string): string | null {
    let u: URL;
    try {
      u = new URL(String(url));
    } catch {
      return `${name} is missing or not a URL`;
    }
    const base = new URL(this.s.baseUrl);
    if (u.protocol === "https:" && !u.username && !u.password && !u.port) return null;
    if (this.s.localRun && u.protocol === "http:" && u.host === base.host) return null;
    return `${name} must be https, with no user name and no port`;
  }

  /**
   * A write, and what follows it: a tampered offer refused, the write itself, the same write again (one offer makes
   * one booking), the state, cancelling, and cancelling again.
   */
  async place(p: {
    /** "order", "booking": for the checks' names. */
    noun: string;
    path: string;
    body: Record<string, unknown>;
    method: string;
    /** The state each method answers. */
    states: Record<string, string>;
    /** The state's path for an id ("/v1/order/<id>") and its template. */
    statePath: (id: string) => string;
    stateTemplate: string;
    /** DELETE on the state's path: the states it may answer; null: the contract has no cancel for this method. */
    cancel: string[] | null;
    /** DELETE is optional in the contract: a 404 is a skip, not a failure. */
    cancelOptional?: boolean;
    /** After the state was read and before cancelling: more checks on the id; answers the id to cancel. */
    then?: (id: string) => Promise<string>;
    /** Whether a repeat answering another id fails (the drafts: must) or warns (stay/1: should). */
    repeatMust: boolean;
    /** The body has an offer to tamper with. */
    offer: boolean;
  }): Promise<{ id?: string; answer?: Json }> {
    const { noun, method } = p;
    if (p.offer && typeof p.body.offer === "string") {
      const t = await this.call("POST", p.path, { body: { ...p.body, offer: Run.tamper(p.body.offer) }, write: true });
      this.errorShape(`a tampered offer (payload changed, signature kept) is refused`, t, 400, "invalid_request", p.path, "POST");
    }
    const r = await this.call("POST", p.path, { body: p.body, write: true });
    const issues = this.answerIssues(r, "POST", p.path, [200, 201], true);
    const a = isObj(r.json) ? r.json : null;
    const want = p.states[method];
    if (a && !issues.fails.length) {
      if (want && a.state !== want) issues.fails.push(`state is ${JSON.stringify(a.state)}; ${method} answers "${want}"`);
      if (want === "redirect") {
        const lp = this.linkProblem(a.url, "url");
        if (lp) issues.fails.push(lp);
      } else if (typeof a.id !== "string" || !a.id) issues.fails.push("id is missing");
      else if (a.id.length > 128) issues.fails.push(`id is ${a.id.length} characters, at most 128`);
      if (want === "held") {
        const hold = parseDateTime(a.hold_until);
        if (Number.isNaN(hold)) issues.fails.push("hold_until must be a UTC date-time ending in Z");
        else if (hold < this.s.now() + 35 * 60_000) issues.fails.push("hold_until must be at least 35 minutes ahead (BizPlug's checkout page stays open about 31 minutes)");
      }
    }
    this.verdict(`POST ${p.path} (${method})`, issues, a ? `${String(a.state)}${a.id ? `, id ${String(a.id).slice(0, 24)}${String(a.id).length > 24 ? "..." : ""}` : ""}` : undefined);
    if (!a || issues.fails.length) return {};
    if (want === "redirect" || typeof a.id !== "string") {
      this.skip(`${noun} state and cancelling`, `${method} makes nothing at the adapter: the customer goes on at ${String(a.url).slice(0, 60)}`);
      return { answer: a };
    }
    const id = a.id;

    const again = await this.call("POST", p.path, { body: p.body, write: true });
    const same = isObj(again.json) && again.json.id === id && again.json.state === a.state;
    this.must(
      `the same ${p.path} again answers the same ${noun} (one offer, one ${noun})`,
      !again.error && again.status < 300 && same,
      again.error ?? (again.status >= 300 ? `the repeat answered ${this.said(again)}` : `the repeat answered ${isObj(again.json) && again.json.id !== id ? "another id" : `state ${JSON.stringify(again.json?.state)}`}: a lost answer retried would make a second ${noun}`),
      !p.repeatMust,
    );

    const path = p.statePath(encodeURIComponent(id));
    const st = await this.call("GET", path);
    const si = this.answerIssues(st, "GET", p.stateTemplate);
    if (isObj(st.json) && !si.fails.length && st.json.id !== undefined && st.json.id !== id) si.fails.push(`id is ${JSON.stringify(st.json.id)}, asked ${id}`);
    this.verdict(`GET ${p.stateTemplate}`, si, isObj(st.json) ? String(st.json.state) : undefined);

    if (!p.cancel) {
      this.skip(`DELETE ${p.stateTemplate}`, `${this.contract} has no cancelling for a ${want ?? method} ${noun}`);
      return { id, answer: a };
    }
    const target = p.then ? p.statePath(encodeURIComponent(await p.then(id))) : path;
    const del = await this.call("DELETE", target, { write: true });
    if (del.status === 404 && p.cancelOptional && isObj(del.json) && del.json.error?.code === "not_found") this.skip(`DELETE ${p.stateTemplate}`, `404: the adapter does not withdraw a ${noun} (optional in ${this.contract})`);
    else if (del.status === 409) this.warn(`DELETE ${p.stateTemplate}`, `409: the adapter does not let this ${noun} be cancelled online (${this.said(del)})`);
    else {
      const di = this.answerIssues(del, "DELETE", p.stateTemplate, [200], true);
      if (isObj(del.json) && !di.fails.length && !p.cancel.includes(del.json.state)) di.fails.push(`state is ${JSON.stringify(del.json.state)}, expected ${p.cancel.join(" or ")}`);
      this.verdict(`DELETE ${p.stateTemplate} cancels`, di, isObj(del.json) ? String(del.json.state) : undefined);
      if (!di.fails.length) {
        const twice = await this.call("DELETE", target, { write: true });
        this.must(`DELETE ${p.stateTemplate} again answers the same`, twice.status === 200 && isObj(twice.json) && twice.json.state === del.json.state, `the second cancel answered ${this.said(twice)}${isObj(twice.json) && twice.json.state ? ` (${twice.json.state})` : ""}`, true);
      }
    }
    return { id, answer: a };
  }

  /** The write methods an offer allows, in the order conform tries them: `prefer` first, unless one was asked for. */
  pickMethod(allowed: unknown, prefer: string[]): string | undefined {
    const list = Array.isArray(allowed) ? (allowed as unknown[]).filter((m): m is string => typeof m === "string") : [];
    if (this.s.method) return this.s.method;
    return prefer.find((m) => list.includes(m)) ?? list[0];
  }
}
