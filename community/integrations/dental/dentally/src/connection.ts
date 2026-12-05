/**
 * Connecting a Dentally practice (`connect.kind: "fields"`, stay/1 §10). Dentally issues API credentials only through
 * its partnership program (to a partner product a practice subscribes to) or its Practice Integration Program (to a
 * practice for its own systems): there is no key a practice makes itself. So a connection is the practice's id, and
 * either the deployment's partner credentials or the practice's own client id and secret; plus which appointment
 * reasons are booked online and for how long, since Dentally's appointment reasons carry no length (README: Connecting).
 * Everything is checked with Dentally, then sealed into the connection token. Nothing is stored.
 */
import { bad, publicHttps, validZone } from "../../../kit/src/index.ts";
import type { Practitioner, Reason, Site } from "./dentally.ts";

/** What a connection token carries (short keys: the token is at most 2,048 characters). */
export type Connection = {
  /** X-Practice-Id. */
  p: string;
  /** The practice's own client id and secret (Practice Integration Program); absent with the deployment's partner credentials. */
  ci?: string;
  cs?: string;
  /** The practice's IANA time zone (GET /practice `time_zone`). */
  tz: string;
  name: string;
  /** The chosen site, when the business named one. */
  site?: string;
  /** The services: appointment reason id and length in minutes. */
  sv: [string, number][];
  /** Only these practitioners, when the business named some. */
  pr?: string[];
  /** The practice's own online booking page, for patients Dentally does not know yet. */
  page?: string;
};

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Dentally takes `duration_minutes` up to 120 (POST /appointments). */
export const MAX_MINUTES = 120;
const MAX_SERVICES = 20;
const MAX_PRACTITIONERS = 20;

export type Fields = { practiceId: string; clientId?: string; clientSecret?: string; services: { reason: string; minutes: number }[]; practitioners: string[]; site?: string; page?: string };

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
const list = (v: string) => v.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
const same = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" }) === 0;

/** The fields of POST /v1/connect, checked before anything is sent to Dentally. */
export function readFields(body: Record<string, unknown>, partner: boolean): Fields {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const practiceId = text(f, "practice_id").toLowerCase();
  if (!UUID.test(practiceId)) throw bad("practice_id must be your Dentally practice id, a UUID.");
  const clientId = text(f, "client_id");
  const clientSecret = text(f, "client_secret");
  if (Boolean(clientId) !== Boolean(clientSecret)) throw bad("client_id and client_secret are given together.");
  if (!clientId && !partner) throw bad("This adapter has no Dentally partner credentials: give the client id and secret Dentally issued to your practice.");
  for (const v of [clientId, clientSecret]) if (v && (v.length > 256 || /[^\x21-\x7e]/.test(v))) throw bad("client_id and client_secret are printable characters without spaces.");
  const services: Fields["services"] = [];
  for (const entry of list(text(f, "services"))) {
    const m = /^(.{1,100}?)\s*=\s*(\d{1,3})\s*(?:min(?:utes)?)?$/i.exec(entry);
    if (!m) throw bad(`services: "${entry.slice(0, 40)}" is not "<appointment reason>=<minutes>".`);
    const minutes = Number(m[2]);
    if (minutes < 5 || minutes > MAX_MINUTES) throw bad(`services: ${minutes} minutes is not from 5 to ${MAX_MINUTES} (Dentally's longest).`);
    services.push({ reason: m[1].trim(), minutes });
  }
  if (!services.length) throw bad('services is required: the appointment reasons booked online and their length, such as "Examination=20, Scale and polish=30".');
  if (services.length > MAX_SERVICES) throw bad(`services names at most ${MAX_SERVICES} appointment reasons.`);
  const practitioners = list(text(f, "practitioners"));
  if (practitioners.length > MAX_PRACTITIONERS || practitioners.some((p) => p.length > 100)) throw bad(`practitioners names at most ${MAX_PRACTITIONERS}, by name or id.`);
  const site = text(f, "site");
  if (site.length > 100) throw bad("site is a site's name or id.");
  const page = text(f, "booking_url");
  if (page && (!publicHttps(page) || page.length > 400)) throw bad("booking_url must be an https address of your own booking page.");
  return { practiceId, ...(clientId ? { clientId, clientSecret } : {}), services, practitioners, ...(site ? { site } : {}), ...(page ? { page } : {}) };
}

/** The appointment reasons named, as ids with their length; throws for a name the practice does not have. */
export function chooseReasons(asked: Fields["services"], reasons: Reason[]): [string, number][] {
  const out: [string, number][] = [];
  for (const a of asked) {
    const hits = reasons.filter((r) => r.id.toLowerCase() === a.reason.toLowerCase() || same(r.name, a.reason));
    if (hits.length !== 1) throw bad(hits.length ? `services: more than one active appointment reason is called "${a.reason.slice(0, 60)}"; give its id.` : `services: "${a.reason.slice(0, 60)}" is not an active appointment reason of this practice.`);
    if (out.some(([id]) => id === hits[0].id)) throw bad(`services names "${hits[0].name.slice(0, 60)}" twice.`);
    out.push([hits[0].id, a.minutes]);
  }
  return out;
}

/** The site named, by id or name; throws when the practice has none such. */
export function chooseSite(asked: string, sites: Site[]): Site {
  const hits = sites.filter((s) => s.id.toLowerCase() === asked.toLowerCase() || same(s.name, asked));
  if (hits.length !== 1) throw bad(`site: "${asked.slice(0, 60)}" is not ${hits.length ? "one" : "a"} site of this practice${hits.length ? " (several have that name; give its id)" : ""}.`);
  return hits[0];
}

/** The practitioners named, by id or name, among the active ones; throws for one not found. */
export function choosePractitioners(asked: string[], all: Practitioner[]): string[] {
  return asked.map((a) => {
    const hits = all.filter((p) => p.id.toLowerCase() === a.toLowerCase() || (p.name !== null && same(p.name, a)));
    if (hits.length !== 1) throw bad(`practitioners: "${a.slice(0, 60)}" is not ${hits.length ? "one" : "an active"} practitioner${hits.length ? " (several have that name; give the id)" : " of this practice (or of the site chosen)"}.`);
    return hits[0].id;
  });
}

export const zoneOk = (tz: string) => validZone(tz);
