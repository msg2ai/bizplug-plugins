/**
 * The `table/1` contract (DRAFT, contracts/table-1.md): a restaurant's open times for a party on a day, a signed offer
 * for one time, and a reservation request made from it. Read and checked here the same way for every adapter;
 * `createTableApp` serves the routes around the adapter's own functions (app.ts `createContractApp`).
 *
 * BizPlug does not call table/1 yet: this is the reference the first adapters are built against.
 */
import { bad } from "./errors.ts";
import { createContractApp, within, type Handler } from "./app.ts";
import { dayNumber, DAY_MS } from "./stay.ts";
import { dateTime, MENU_ID } from "./order.ts";
import type { Conn, Kit } from "./kit.ts";

/** A party is 1 to this many people. */
export const MAX_PARTY = 50;
/** A day may be asked about at most this far ahead. */
export const MAX_DAYS_AHEAD = 120;

const party = (v: unknown, field: string) => {
  const n = typeof v === "string" && /^\d{1,3}$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_PARTY) throw bad(`${field} must be a whole number from 1 to ${MAX_PARTY}.`);
  return n as number;
};

/** GET /v1/availability?date=YYYY-MM-DD&party=N: a real date, not passed (yesterday may be today where the restaurant is), at most 120 days ahead. */
export function readAvailability(url: URL, now: number = Date.now()): { date: string; party: number } {
  const date = url.searchParams.get("date");
  const d = dayNumber(date);
  if (Number.isNaN(d)) throw bad("date must be YYYY-MM-DD.");
  const today = Math.floor(now / DAY_MS);
  if (d < today - 1) throw bad("date has passed.");
  if (d > today + MAX_DAYS_AHEAD) throw bad(`date is more than ${MAX_DAYS_AHEAD} days ahead.`);
  return { date: date as string, party: party(url.searchParams.get("party"), "party") };
}

/** What POST /v1/quote and POST /v1/reservation ask about: one time (UTC), a party, and an area id when one was chosen. */
export type TableRequest = { slot: string; party: number; area?: string };

export function readTableRequest(body: Record<string, unknown>, now: number = Date.now()): TableRequest {
  const at = dateTime(body.slot);
  if (Number.isNaN(at)) throw bad("slot must be a UTC date-time from /v1/availability (2027-03-12T19:30:00Z).");
  if (at < now - 5 * 60_000) throw bad("slot has passed.");
  if (at > now + (MAX_DAYS_AHEAD + 1) * DAY_MS) throw bad(`slot is more than ${MAX_DAYS_AHEAD} days ahead.`);
  const area = body.area === undefined || body.area === null ? undefined : body.area;
  if (area !== undefined && (typeof area !== "string" || !MENU_ID.test(area))) throw bad("area must be an id from /v1/availability.");
  return { slot: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z"), party: party(body.party, "party"), ...(area ? { area: area as string } : {}) };
}

/** The methods of table/1 §6. */
export const TABLE_METHODS = ["host_confirms", "instant"] as const;

export type TableAdapter<T extends object> = {
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/location (the same answer as order/1's). */
  location: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/availability. */
  availability: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** POST /v1/quote: a signed offer for one time. */
  quote: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** POST /v1/reservation. */
  reserve: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/reservation/{id}. */
  reservationState?: (conn: Conn<T>, id: string) => Promise<Response>;
  /** DELETE /v1/reservation/{id}: the customer cancels. */
  cancel?: (conn: Conn<T>, id: string) => Promise<Response>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  deadlines?: { read: number; write: number };
};

export function createTableApp<T extends object>(kit: Kit<T>, adapter: TableAdapter<T>): Handler {
  return createContractApp<T>(kit, {
    contract: "table/1",
    signed: ["/v1/reservation"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    deadlines: adapter.deadlines,
    route(conn, m, path, url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/location" && m === "GET") return within(d.read, adapter.location(conn));
      if (path === "/v1/availability" && m === "GET") return within(d.read, adapter.availability(conn, url));
      if (path === "/v1/quote" && m === "POST") return within(d.read, adapter.quote(conn, body));
      if (path === "/v1/reservation" && m === "POST") return within(d.write, adapter.reserve(conn, body));
      const one = /^\/v1\/reservation\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      if (one && m === "GET" && adapter.reservationState) return within(d.read, adapter.reservationState(conn, one[1]));
      if (one && m === "DELETE" && adapter.cancel) return within(d.write, adapter.cancel(conn, one[1]));
      return null;
    },
  });
}
