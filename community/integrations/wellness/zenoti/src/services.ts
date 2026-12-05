/**
 * Zenoti centers, services and therapists as appt/1 answers (README: How Zenoti maps to appt/1). Pure functions.
 */
import { cap, plain, toMinor } from "../../../kit/src/index.ts";
import type { ZCenter, ZService, ZTherapist } from "./zenoti.ts";

/**
 * Zenoti gives a center's time zone as a Windows time zone (`location.time_zone.standard_name`, "Pacific Standard
 * Time"), not an IANA one. These are the CLDR "001" (main) IANA zones of the Windows zones Zenoti's markets use; a
 * zone not in this list asks the business for its IANA time zone when it connects.
 */
export const WINDOWS_ZONES: Record<string, string> = {
  "Dateline Standard Time": "Etc/GMT+12",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Alaskan Standard Time": "America/Anchorage",
  "Pacific Standard Time": "America/Los_Angeles",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time": "America/Denver",
  "Central Standard Time": "America/Chicago",
  "Canada Central Standard Time": "America/Regina",
  "Central America Standard Time": "America/Guatemala",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Eastern Standard Time": "America/New_York",
  "US Eastern Standard Time": "America/Indianapolis",
  "Atlantic Standard Time": "America/Halifax",
  "Newfoundland Standard Time": "America/St_Johns",
  "SA Pacific Standard Time": "America/Bogota",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "E. South America Standard Time": "America/Sao_Paulo",
  "Argentina Standard Time": "America/Buenos_Aires",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "UTC": "Etc/UTC",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Central European Standard Time": "Europe/Warsaw",
  "Romance Standard Time": "Europe/Paris",
  "GTB Standard Time": "Europe/Bucharest",
  "FLE Standard Time": "Europe/Kiev",
  "E. Europe Standard Time": "Europe/Chisinau",
  "Turkey Standard Time": "Europe/Istanbul",
  "Israel Standard Time": "Asia/Jerusalem",
  "Egypt Standard Time": "Africa/Cairo",
  "South Africa Standard Time": "Africa/Johannesburg",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Russian Standard Time": "Europe/Moscow",
  "Arab Standard Time": "Asia/Riyadh",
  "Arabic Standard Time": "Asia/Baghdad",
  "Arabian Standard Time": "Asia/Dubai",
  "Iran Standard Time": "Asia/Tehran",
  "Pakistan Standard Time": "Asia/Karachi",
  "India Standard Time": "Asia/Calcutta",
  "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Katmandu",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "SE Asia Standard Time": "Asia/Bangkok",
  "Singapore Standard Time": "Asia/Singapore",
  "China Standard Time": "Asia/Shanghai",
  "Taipei Standard Time": "Asia/Taipei",
  "W. Australia Standard Time": "Australia/Perth",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "AUS Central Standard Time": "Australia/Darwin",
  "E. Australia Standard Time": "Australia/Brisbane",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "Tasmania Standard Time": "Australia/Hobart",
  "New Zealand Standard Time": "Pacific/Auckland",
};

/** The center's IANA time zone, from its Windows zone, or "" when this adapter does not know that zone. */
export const zoneOf = (c: ZCenter): string => WINDOWS_ZONES[String(c.location?.time_zone?.standard_name ?? "").trim()] ?? "";

/** The center's name as its guests see it. */
export const centerName = (c: ZCenter) => plain(c.display_name, 120) || plain(c.name, 120) || `Zenoti center ${c.code || c.id.slice(0, 8)}`;

/** The center's ISO currency code, or null. */
export const currencyOf = (c: ZCenter): string | null => (/^[A-Z]{3}$/.test(String(c.currency?.code ?? "")) ? String(c.currency!.code) : null);

/**
 * The price a guest pays for a service, in minor units, or null: only when Zenoti says the sale price includes tax, in
 * the center's own currency, and the business shows prices in its catalog. Tax added on top, another currency, or a
 * hidden price is not an exact price for the customer.
 */
export function priceOf(s: ZService, c: ZCenter): { total: number; currency: string } | null {
  const p = s.price_info;
  const currency = currencyOf(c);
  if (!p || p.include_tax !== true || !currency || p.currency_id !== c.currency?.id || s.catalog_info?.show_price === false) return null;
  const total = toMinor(p.sale_price, currency);
  return total === null || total < 0 ? null : { total, currency };
}

/** The services a connection offers: shown in the online catalog, not add-ons, with a duration appt/1 can carry. */
export const offered = (list: ZService[]) =>
  list.filter((s) => s.catalog_info?.show_in_catalog !== false && s.add_ons_info?.is_add_on !== true && Number.isInteger(s.duration) && (s.duration as number) >= 5 && (s.duration as number) <= 720);

/** True when guests may book the service online (`catalog_info.can_book`). */
export const bookable = (s: ZService) => s.catalog_info?.can_book === true;

/** One Zenoti service as an appt/1 service (§5). */
export function serviceOf(s: ZService, c: ZCenter) {
  const price = priceOf(s, c);
  const online = bookable(s);
  const description = plain(s.description, 1000);
  return {
    id: s.id,
    name: plain(s.catalog_info?.display_name, 120) || plain(s.name, 120) || `Service ${s.code || s.id.slice(0, 8)}`,
    ...(description ? { description } : {}),
    duration_minutes: s.duration as number,
    price: price ? price.total : null,
    ...(price ? { currency: price.currency } : {}),
    bookable_online: online,
    ...(online ? { methods: ["instant"] } : {}),
  };
}

/** A therapist as a guest sees them: the catalog's display name, else the first name. */
export const therapistName = (t: ZTherapist) => plain(t.catalog_info?.display_name, 80) || plain(t.personal_info?.display_name, 80) || plain(t.personal_info?.first_name, 80) || "";

/** The therapists a guest may choose: enabled for the online catalog, with a name to show. */
export const choosable = (list: ZTherapist[]) => list.filter((t) => t.catalog_info?.is_catalog_enabled === true && therapistName(t));

const DAY: Record<string, string> = { monday: "mon", tuesday: "tue", wednesday: "wed", thursday: "thu", friday: "fri", saturday: "sat", sunday: "sun" };
const ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** Zenoti writes a working-hours time as "800" or "2000" (HHmm without a colon). */
function clock(v: unknown): string | null {
  const m = /^(\d{1,2})(\d{2})$/.exec(String(v ?? "").trim());
  if (!m || Number(m[1]) > 24 || Number(m[2]) > 59 || (Number(m[1]) === 24 && m[2] !== "00")) return null;
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

/** The center's `working_hours` as location hours (§4), in order. Closed days have none. */
export function hoursOf(c: ZCenter): { day: string; open: string; close: string }[] {
  const out: { day: string; open: string; close: string }[] = [];
  for (const w of c.working_hours ?? []) {
    const day = DAY[String(w?.day_of_week ?? "").toLowerCase()];
    const open = clock(w?.start_time);
    const close = clock(w?.end_time);
    if (!day || w.is_closed === true || !open || !close || close <= open) continue;
    out.push({ day, open, close });
  }
  return out.sort((a, b) => ORDER.indexOf(a.day) - ORDER.indexOf(b.day) || (a.open < b.open ? -1 : 1));
}

/** The center's address (§4), as far as Zenoti has one. */
export function addressOf(c: ZCenter) {
  const a = c.address_info ?? {};
  const line1 = plain(a.address_1, 120);
  const city = plain(a.city, 80);
  if (!line1 || !city || /^others?$/i.test(city)) return null;
  const line2 = plain(a.address_2, 120);
  const zip = plain(a.zip_code, 20);
  const country = /^[A-Z]{2}$/.test(String(c.country?.code ?? "")) ? String(c.country!.code) : "";
  return { line1, ...(line2 ? { line2 } : {}), city, ...(zip ? { postal_code: zip } : {}), ...(country ? { country } : {}) };
}

/**
 * A Zenoti id (a GUID) in 22 characters, and back: an appointment id carries three of them and must stay within 128
 * characters. Zenoti writes GUIDs in either case; they are kept lower-case.
 */
export const packGuid = (g: string): string => {
  const hex = g.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("Not a GUID.");
  return Buffer.from(hex, "hex").toString("base64url");
};
export const unpackGuid = (s: string): string | null => {
  if (!/^[A-Za-z0-9_-]{22}$/.test(s)) return null;
  const h = Buffer.from(s, "base64url").toString("hex");
  return h.length === 32 ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : null;
};
export const isGuid = (g: unknown): g is string => typeof g === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(g);
export const sameGuid = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/** The label a connection shows. */
export const labelOf = (c: ZCenter, services: number) => cap(`Zenoti: ${centerName(c)} (${services} services)`, 120);
