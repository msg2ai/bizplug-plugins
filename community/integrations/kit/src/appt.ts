/**
 * The `appt/1` contract (DRAFT, contracts/appt-1.md): a business that takes appointments (a dental practice, a salon,
 * a tutor, a law firm, a gym's trial class) and the system it schedules them in. Its services, the open times for one
 * of them, a signed offer for one time, and an appointment made from that offer: confirmed at once, requested for the
 * business to confirm, or on the business's own booking page. What BizPlug asks is read and checked here the same way
 * for every adapter, and `createApptApp` serves the routes around the adapter's own functions (app.ts
 * `createContractApp`).
 *
 * BizPlug does not call appt/1 yet: this is the reference the first adapters are built against.
 */
import { AdapterError, bad } from "./errors.ts";
import { createContractApp, within, type Handler } from "./app.ts";
import { readCustomer, type Customer } from "./customer.ts";
import { dateTime, MENU_ID } from "./order.ts";
import { dayNumber, DAY_MS } from "./stay.ts";
import { addDays, validZone } from "./zone.ts";
import type { Conn, Kit } from "./kit.ts";

/** A day or a time may be asked about at most this far ahead (a six-month check-up). */
export const APPT_DAYS_AHEAD = 180;
/** One availability call covers at most this many days. */
export const MAX_RANGE_DAYS = 14;
/** An appointment lasts 5 minutes to 12 hours. */
export const MIN_DURATION = 5;
export const MAX_DURATION = 720;
/** A time a little in the past (a slow chat) is still the time that was offered. */
const PAST_SLACK_MS = 5 * 60_000;

/** The methods of appt/1 §9: how an appointment is made from an offer. */
export const APPT_METHODS = ["instant", "host_confirms", "partner_link"] as const;
export type ApptMethod = (typeof APPT_METHODS)[number];

/** The states of appt/1 §10.1. */
export const APPT_STATES = ["requested", "confirmed", "declined", "cancelled", "rescheduled", "completed", "no_show"] as const;
export type ApptState = (typeof APPT_STATES)[number];

const id = (v: unknown, field: string, from = "/v1/services") => {
  if (typeof v !== "string" || !MENU_ID.test(v)) throw bad(`${field} must be an id from ${from}.`);
  return v;
};
const optionalId = (v: unknown, field: string, from?: string) => (v === undefined || v === null || v === "" ? undefined : id(v, field, from));

function duration(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" && /^\d{1,4}$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || (n as number) < MIN_DURATION || (n as number) > MAX_DURATION) throw bad(`duration must be a whole number of minutes from ${MIN_DURATION} to ${MAX_DURATION}.`);
  return n as number;
}

export type ApptAvailability = { service: string; from: string; to: string; staff?: string; duration?: number; timezone?: string };

/**
 * GET /v1/availability?service=<id>&from=YYYY-MM-DD[&to=YYYY-MM-DD][&staff=<id>][&duration=N][&timezone=<IANA>]:
 * one service, 1 to 14 days (`to` defaults to `from`), not passed (yesterday may still be today where the business
 * is) and at most 180 days ahead. `timezone` is the zone the days are read in, when not the business's own.
 */
export function readApptAvailability(url: URL, now: number = Date.now()): ApptAvailability {
  const q = url.searchParams;
  const service = id(q.get("service"), "service");
  const from = q.get("from");
  const f = dayNumber(from);
  if (Number.isNaN(f)) throw bad("from must be YYYY-MM-DD.");
  const to = q.get("to") ?? from;
  const t = dayNumber(to);
  if (Number.isNaN(t)) throw bad("to must be YYYY-MM-DD.");
  const today = Math.floor(now / DAY_MS);
  if (f < today - 1) throw bad("from has passed.");
  if (t < f) throw bad("to is before from.");
  if (t - f >= MAX_RANGE_DAYS) throw bad(`from and to are at most ${MAX_RANGE_DAYS} days apart, both counted.`);
  if (t > today + APPT_DAYS_AHEAD) throw bad(`to is more than ${APPT_DAYS_AHEAD} days ahead.`);
  const tz = q.get("timezone");
  if (tz !== null && tz !== "" && !validZone(tz)) throw bad("timezone must be an IANA time zone such as Europe/Brussels.");
  const staff = optionalId(q.get("staff"), "staff", "/v1/staff");
  const d = duration(q.get("duration"));
  return { service, from: from as string, to: to as string, ...(staff ? { staff } : {}), ...(d ? { duration: d } : {}), ...(tz ? { timezone: tz } : {}) };
}

/** The days of a range, in order. */
export const rangeDays = (r: { from: string; to: string }): string[] => {
  const out: string[] = [];
  for (let d = r.from; d <= r.to; d = addDays(d, 1)) out.push(d);
  return out;
};

/** What POST /v1/quote asks about, normalised: the `request` an appt offer signs, and POST /v1/appointment repeats. */
export type ApptRequest = { service: string; start: string; staff?: string; duration?: number };

export function readApptRequest(body: Record<string, unknown>, now: number = Date.now()): ApptRequest {
  const service = id(body.service, "service");
  const at = dateTime(body.start);
  if (Number.isNaN(at)) throw bad("start must be a UTC date-time from /v1/availability (2027-03-12T09:30:00Z).");
  if (at < now - PAST_SLACK_MS) throw bad("start has passed.");
  if (at > now + (APPT_DAYS_AHEAD + 1) * DAY_MS) throw bad(`start is more than ${APPT_DAYS_AHEAD} days ahead.`);
  const staff = optionalId(body.staff, "staff", "/v1/staff");
  const d = duration(body.duration);
  return { service, start: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z"), ...(staff ? { staff } : {}), ...(d ? { duration: d } : {}) };
}

/** The person an appointment is for: as order/1 and table/1, plus the time zone and language they read in, when given. */
export type ApptCustomer = Customer & { timezone?: string; language?: string };

/**
 * `body.customer`: a name and an email (customer.ts `readCustomer`), a phone when `phoneRequired`, and optionally the
 * customer's own time zone (for the times in a confirmation email) and language (`it`, `pt-BR`).
 */
export function readApptCustomer(body: Record<string, unknown>, options: { phoneRequired?: boolean } = {}): ApptCustomer {
  const c = readCustomer(body, options);
  const raw = body.customer as Record<string, unknown>;
  const tz = raw.timezone;
  if (tz !== undefined && tz !== null && tz !== "" && !validZone(tz)) throw bad("customer.timezone must be an IANA time zone.");
  const lang = raw.language;
  if (lang !== undefined && lang !== null && lang !== "" && (typeof lang !== "string" || !/^[a-z]{2}(?:-[A-Za-z0-9]{2,4})?$/.test(lang))) throw bad("customer.language must be a language tag such as it or pt-BR.");
  return { ...c, ...(tz ? { timezone: tz as string } : {}), ...(lang ? { language: lang as string } : {}) };
}

/** `body.method`: one of appt/1's methods, and one this offer allows. */
export function readApptMethod(body: Record<string, unknown>, allowed: readonly string[]): ApptMethod {
  const m = body.method;
  if (typeof m !== "string" || !(APPT_METHODS as readonly string[]).includes(m)) throw bad(`method must be one of ${APPT_METHODS.join(", ")}.`);
  if (!allowed.includes(m)) throw bad(`This offer is not booked by ${m}; it allows ${allowed.join(", ") || "no method"}.`);
  return m as ApptMethod;
}

/** An appointment id this adapter did not make for this connection. */
export const unknownAppointment = () => new AdapterError("not_found", "No such appointment on this connection.");

export type ApptAdapter<T extends object> = {
  /** As in stay/1 §10. */
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/location: the business, its time zone and hours. */
  location: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/services. */
  services: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** GET /v1/staff. Leave out when the system has no staff or resources to choose from (capability `staff`). */
  staff?: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/availability. */
  availability: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** POST /v1/quote: a signed offer for one time. */
  quote: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** POST /v1/appointment. */
  book: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/appointment/{id}. */
  appointmentState: (conn: Conn<T>, id: string) => Promise<Response>;
  /** DELETE /v1/appointment/{id}: the customer cancels. */
  cancel: (conn: Conn<T>, id: string) => Promise<Response>;
  /** POST /v1/appointment/{id}/reschedule, from a new offer (capability `reschedule`). */
  reschedule?: (conn: Conn<T>, id: string, body: Record<string, unknown>) => Promise<Response>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  mayForward?: (target: URL) => boolean;
  deadlines?: { read: number; write: number };
};

export function createApptApp<T extends object>(kit: Kit<T>, adapter: ApptAdapter<T>): Handler {
  return createContractApp<T>(kit, {
    contract: "appt/1",
    signed: ["/v1/appointment"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    mayForward: adapter.mayForward,
    deadlines: adapter.deadlines,
    route(conn, m, path, url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/location" && m === "GET") return within(d.read, adapter.location(conn));
      if (path === "/v1/services" && m === "GET") return within(d.read, adapter.services(conn, url));
      if (path === "/v1/staff" && m === "GET" && adapter.staff) return within(d.read, adapter.staff(conn));
      if (path === "/v1/availability" && m === "GET") return within(d.read, adapter.availability(conn, url));
      if (path === "/v1/quote" && m === "POST") return within(d.read, adapter.quote(conn, body));
      if (path === "/v1/appointment" && m === "POST") return within(d.write, adapter.book(conn, body));
      const one = /^\/v1\/appointment\/([A-Za-z0-9_-]{1,128})(\/reschedule)?$/.exec(path);
      if (one && !one[2] && m === "GET") return within(d.read, adapter.appointmentState(conn, one[1]));
      if (one && !one[2] && m === "DELETE") return within(d.write, adapter.cancel(conn, one[1]));
      if (one && one[2] && m === "POST" && adapter.reschedule) return within(d.write, adapter.reschedule(conn, one[1], body));
      return null;
    },
  });
}
