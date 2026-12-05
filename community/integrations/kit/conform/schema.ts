/**
 * A small OpenAPI 3 schema validator, enough for the contracts' own files (integrations/stay-1.openapi.json and
 * contracts/<c>-1.openapi.json): $ref, type (one or a list), nullable, properties, required, additionalProperties,
 * min/maxProperties, items, min/maxItems, uniqueItems, enum, const, oneOf, anyOf, allOf, minimum, maximum,
 * exclusiveMinimum/Maximum, multipleOf, min/maxLength, pattern, and the formats date, date-time, uri and email (read
 * loosely). Every mismatch names its JSON path. A property the schema does not name is a warning, not a failure,
 * unless the schema says `additionalProperties: false`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** An OpenAPI document, or any JSON object with `#/...` references in it. */
export type Doc = Record<string, unknown>;
export type Schema = Record<string, unknown> | boolean;
/** What one value got wrong: `fails` break the contract, `warns` are worth a look (an extra property). */
export type Issues = { fails: string[]; warns: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Where each contract's OpenAPI file is, from this folder. stay/1 is published at the repository's root. */
export const OPENAPI_FILES: Record<string, string> = {
  "stay/1": "../../../../integrations/stay-1.openapi.json",
  "order/1": "../contracts/order-1.openapi.json",
  "table/1": "../contracts/table-1.openapi.json",
  "appt/1": "../contracts/appt-1.openapi.json",
  "quote/1": "../contracts/quote-1.openapi.json",
  "activity/1": "../contracts/activity-1.openapi.json",
  "rental/1": "../contracts/rental-1.openapi.json",
  "track/1": "../contracts/track-1.openapi.json",
};

export function loadOpenApi(contract: string): Doc {
  const rel = OPENAPI_FILES[contract];
  if (!rel) throw new Error(`No OpenAPI file for ${contract}`);
  return JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8")) as Doc;
}

/** `#/components/schemas/Unit` in `doc`. */
export function resolveRef(doc: Doc, ref: string): Schema {
  if (!ref.startsWith("#/")) throw new Error(`Only local references are read: ${ref}`);
  let at: unknown = doc;
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    at = isObj(at) ? at[part] : undefined;
  }
  if (at === undefined) throw new Error(`${ref} does not resolve`);
  return at as Schema;
}

/** A schema with its `$ref` followed (repeatedly). */
function deref(doc: Doc, s: Schema): Schema {
  let out = s;
  for (let i = 0; i < 32 && isObj(out) && typeof out.$ref === "string"; i++) out = resolveRef(doc, out.$ref);
  return out;
}

/** The JSON schema of the answer to `method template` with `status`, or null when the contract documents none. */
export function responseSchema(doc: Doc, method: string, template: string, status: number): { schema: Schema | null; documented: boolean } {
  const paths = isObj(doc.paths) ? doc.paths : {};
  const op = isObj(paths[template]) ? (paths[template] as Record<string, unknown>)[method.toLowerCase()] : undefined;
  if (!isObj(op) || !isObj(op.responses)) return { schema: null, documented: false };
  let r: unknown = op.responses[String(status)] ?? op.responses.default;
  if (r === undefined) return { schema: null, documented: false };
  if (isObj(r) && typeof r.$ref === "string") r = resolveRef(doc, r.$ref);
  const content = isObj(r) && isObj(r.content) ? r.content : null;
  const media = content ? (content["application/json"] ?? Object.values(content)[0]) : null;
  return { schema: isObj(media) && media.schema !== undefined ? (media.schema as Schema) : null, documented: true };
}

/** Whether the contract has this call at all. */
export const hasOperation = (doc: Doc, method: string, template: string) => {
  const paths = isObj(doc.paths) ? doc.paths : {};
  return isObj(paths[template]) && isObj((paths[template] as Record<string, unknown>)[method.toLowerCase()]);
};

const typeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const fits = (t: string, v: unknown) => {
  if (t === "integer") return Number.isInteger(v);
  if (t === "number") return typeof v === "number" && Number.isFinite(v);
  if (t === "null") return v === null;
  if (t === "array") return Array.isArray(v);
  if (t === "object") return isObj(v);
  return typeof v === t;
};
const show = (v: unknown) => {
  const s = JSON.stringify(v);
  return s === undefined ? "undefined" : s.length > 60 ? `${s.slice(0, 57)}...` : s;
};
const key = (path: string, k: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`);

/** Equal as JSON values, whatever the order of an object's keys. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined).sort();
    const kb = Object.keys(b).filter((k) => b[k] !== undefined).sort();
    return sameJson(ka, kb) && ka.every((k) => sameJson(a[k], b[k]));
  }
  return a === b;
}

const patterns = new Map<string, RegExp | null>();
function regex(p: string): RegExp | null {
  if (!patterns.has(p)) {
    let r: RegExp | null = null;
    try {
      r = new RegExp(p, "u");
    } catch {
      try {
        r = new RegExp(p);
      } catch {
        r = null;
      }
    }
    patterns.set(p, r);
  }
  return patterns.get(p)!;
}

function formatProblem(format: string, v: string): string | null {
  if (format === "date") return /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v ? null : "is not a date (YYYY-MM-DD)";
  if (format === "date-time") return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(v) && !Number.isNaN(Date.parse(v)) ? null : "is not a date-time (RFC 3339)";
  if (format === "uri") {
    try {
      new URL(v);
      return null;
    } catch {
      return "is not an absolute URI";
    }
  }
  if (format === "email") return /^[^\s@]+@[^\s@]+$/.test(v) ? null : "is not an email address";
  return null;
}

/** The property names a schema (and every `allOf` part of it) declares, for telling an extra property from a known one. */
function declared(doc: Doc, s: Schema, into = new Set<string>(), depth = 0): Set<string> {
  const d = deref(doc, s);
  if (!isObj(d) || depth > 16) return into;
  if (isObj(d.properties)) for (const k of Object.keys(d.properties)) into.add(k);
  if (Array.isArray(d.allOf)) for (const part of d.allOf) declared(doc, part as Schema, into, depth + 1);
  return into;
}

/**
 * Checks `value` against `schema` (resolving references in `doc`). `path` names the value in messages ("$" for the
 * answer's body). `known` is what sibling `allOf` parts declare, so they are not reported as extra.
 */
export function validate(doc: Doc, schema: Schema, value: unknown, path = "$", known?: Set<string>): Issues {
  const out: Issues = { fails: [], warns: [] };
  walk(doc, schema, value, path, out, known, 0);
  return { fails: [...new Set(out.fails)], warns: [...new Set(out.warns)] };
}

function walk(doc: Doc, raw: Schema, v: unknown, path: string, out: Issues, known: Set<string> | undefined, depth: number): void {
  if (depth > 64) return;
  const s = deref(doc, raw);
  if (s === true || s === undefined) return;
  if (s === false) {
    out.fails.push(`${path} is not allowed here`);
    return;
  }
  if (!isObj(s)) return;
  if (v === null && s.nullable === true) return;

  // Combinators first: a value that fails every branch of oneOf/anyOf reports the branch it came closest to.
  if (Array.isArray(s.allOf)) {
    const all = declared(doc, s, new Set(known ?? []));
    for (const part of s.allOf) walk(doc, part as Schema, v, path, out, all, depth + 1);
  }
  for (const k of ["oneOf", "anyOf"] as const) {
    const branches = s[k];
    if (!Array.isArray(branches)) continue;
    let best: Issues | null = null;
    for (const b of branches) {
      const r: Issues = { fails: [], warns: [] };
      walk(doc, b as Schema, v, path, r, known, depth + 1);
      // A branch whose very type the value is not counts as further off than any number of problems inside one.
      const score = (x: Issues) => x.fails.length + (x.fails.some((f) => f.startsWith(`${path} is `) && f.includes(", must be ")) ? 1000 : 0);
      if (!best || score(r) < score(best) || (score(r) === score(best) && r.warns.length < best.warns.length)) best = r;
      if (!r.fails.length && !r.warns.length) break;
    }
    if (best) {
      if (best.fails.length && branches.length > 1) out.fails.push(`${path} matches none of the ${branches.length} shapes it may have (${k}); closest: ${best.fails[0].replace(`${path} `, "")}`);
      else out.fails.push(...best.fails);
      out.warns.push(...best.warns);
    }
  }

  if ("const" in s && !sameJson(v, s.const)) out.fails.push(`${path} is ${show(v)}, must be ${show(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((e) => sameJson(e, v))) out.fails.push(`${path} is ${show(v)}, must be one of ${s.enum.map((e) => show(e)).join(", ")}`);

  const types = typeof s.type === "string" ? [s.type] : Array.isArray(s.type) ? (s.type as string[]) : null;
  if (types && !(types.some((t) => fits(t, v)) || (v === null && s.nullable === true))) {
    out.fails.push(`${path} is ${v === undefined ? "missing" : v === null ? "null" : `${typeOf(v)} ${show(v)}`}, must be ${types.join(" or ")}`);
    return;
  }

  if (typeof v === "string") {
    if (typeof s.minLength === "number" && [...v].length < s.minLength) out.fails.push(`${path} is shorter than ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && [...v].length > s.maxLength) out.fails.push(`${path} is ${[...v].length} characters, at most ${s.maxLength}`);
    if (typeof s.pattern === "string") {
      const r = regex(s.pattern);
      if (r && !r.test(v)) out.fails.push(`${path} ${show(v)} does not match ${s.pattern}`);
    }
    if (typeof s.format === "string") {
      const p = formatProblem(s.format, v);
      if (p) out.fails.push(`${path} ${show(v)} ${p}`);
    }
  }
  if (typeof v === "number") {
    if (typeof s.minimum === "number" && v < s.minimum) out.fails.push(`${path} is ${v}, at least ${s.minimum}`);
    if (typeof s.maximum === "number" && v > s.maximum) out.fails.push(`${path} is ${v}, at most ${s.maximum}`);
    if (typeof s.exclusiveMinimum === "number" && v <= s.exclusiveMinimum) out.fails.push(`${path} is ${v}, more than ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === "number" && v >= s.exclusiveMaximum) out.fails.push(`${path} is ${v}, less than ${s.exclusiveMaximum}`);
    if (typeof s.multipleOf === "number" && s.multipleOf > 0 && Math.abs(v / s.multipleOf - Math.round(v / s.multipleOf)) > 1e-9) out.fails.push(`${path} is ${v}, a multiple of ${s.multipleOf}`);
  }
  if (Array.isArray(v)) {
    if (typeof s.minItems === "number" && v.length < s.minItems) out.fails.push(`${path} has ${v.length} items, at least ${s.minItems}`);
    if (typeof s.maxItems === "number" && v.length > s.maxItems) out.fails.push(`${path} has ${v.length} items, at most ${s.maxItems}`);
    if (s.uniqueItems === true && v.some((x, i) => v.findIndex((y) => sameJson(x, y)) !== i)) out.fails.push(`${path} repeats an item`);
    if (s.items !== undefined && !Array.isArray(s.items)) v.forEach((x, i) => walk(doc, s.items as Schema, x, `${path}[${i}]`, out, undefined, depth + 1));
  }
  if (isObj(v)) {
    const props = isObj(s.properties) ? s.properties : {};
    if (Array.isArray(s.required)) for (const r of s.required as string[]) if (v[r] === undefined) out.fails.push(`${key(path, r)} is missing (required)`);
    const n = Object.keys(v).length;
    if (typeof s.minProperties === "number" && n < s.minProperties) out.fails.push(`${path} has ${n} properties, at least ${s.minProperties}`);
    if (typeof s.maxProperties === "number" && n > s.maxProperties) out.fails.push(`${path} has ${n} properties, at most ${s.maxProperties}`);
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) continue;
      if (k in props) walk(doc, props[k] as Schema, x, key(path, k), out, undefined, depth + 1);
      else if (s.additionalProperties === false) {
        if (!known?.has(k)) out.fails.push(`${key(path, k)} is not allowed (the schema lists every property)`);
      } else if (isObj(s.additionalProperties) || typeof s.additionalProperties === "boolean") {
        if (s.additionalProperties !== true) walk(doc, s.additionalProperties as Schema, x, key(path, k), out, undefined, depth + 1);
      } else if ((isObj(s.properties) || known) && !known?.has(k) && !Array.isArray(s.allOf)) {
        out.warns.push(`${key(path, k)} is not in the contract`);
      }
    }
  }
}
