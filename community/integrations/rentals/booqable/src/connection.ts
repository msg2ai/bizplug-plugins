/**
 * Connecting a Booqable company (`connect.kind: "fields"`, stay/1 §10): the company's slug and an Access Token one of
 * its employees made in Booqable, checked with GET /companies/current, then sealed with the few settings into the
 * connection token. Nothing is kept here: the token is the connection.
 */
import { AdapterError, bad, type FetchLike } from "../../../kit/src/index.ts";
import { BooqableClient, BooqableError, type BqCompany } from "./booqable.ts";
import { apiRoot } from "./config.ts";

/** The resource types of rental/1 §5 a business may say its products are. */
export const TYPES = ["desk", "office", "meeting_room", "day_pass", "vehicle", "equipment", "venue", "court", "other"] as const;

export type Connection = {
  /** The company's slug: the host `{slug}.booqable.com`. */
  slug: string;
  /** The employee's Access Token. */
  token: string;
  companyName: string;
  /** What the company rents out, unless a product's tag says otherwise (rental/1 §5 `type`). */
  resourceType: (typeof TYPES)[number];
  /** host_confirms: a draft order the business reserves; instant: the order is reserved at once. */
  methods: ("host_confirms" | "instant")[];
  /** Shortest time from now a rental can start (minutes). */
  leadMinutes: number;
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** The fields of POST /v1/connect, checked, and the company they open. */
export async function connectCompany(body: Record<string, unknown>, domain: string, fetchImpl: FetchLike): Promise<{ conn: Connection; company: BqCompany }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  // The slug as typed, or the whole address of the company's Booqable.
  const slug = text(f, "company_slug").toLowerCase().replace(/^https:\/\//, "").replace(new RegExp(`\\.${domain.replace(/\./g, "\\.")}(/.*)?$`), "");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) throw bad(`company_slug must be your Booqable address's first part: <slug>.${domain}.`);
  const token = text(f, "api_token");
  if (!token || token.length > 500 || /\s/.test(token)) throw bad("A Booqable access token is required.");
  const type = (text(f, "resource_type") || "equipment").toLowerCase().replace(/[\s-]+/g, "_");
  if (!(TYPES as readonly string[]).includes(type)) throw bad(`resource_type must be one of ${TYPES.join(", ")}.`);
  const confirm = text(f, "confirmation") || "request";
  if (!["request", "instant", "both"].includes(confirm)) throw bad("confirmation must be request, instant or both.");
  const leadText = text(f, "lead_minutes");
  const leadMinutes = leadText ? Number(leadText) : 60;
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 30 * 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most 43200.");
  let company: BqCompany;
  try {
    company = await new BooqableClient(apiRoot(slug, domain), token, fetchImpl).company();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Booqable refused this access token.");
    if (e instanceof BooqableError) throw bad(e.status === 404 ? `No Booqable company at ${slug}.${domain}.` : `Booqable did not open this company (${e.status}).`);
    throw e;
  }
  const methods: Connection["methods"] = confirm === "both" ? ["host_confirms", "instant"] : confirm === "instant" ? ["instant"] : ["host_confirms"];
  return { conn: { slug, token, companyName: (company.name ?? slug).slice(0, 80), resourceType: type as Connection["resourceType"], methods, leadMinutes }, company };
}
