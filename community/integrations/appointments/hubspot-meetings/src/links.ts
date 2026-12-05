/**
 * HubSpot scheduling pages (meeting links) as appt/1 services (README: How HubSpot maps to appt/1). Pure functions:
 * what a scheduling page offers, and how a time of it is booked.
 */
import { cap, plain, type ApptMethod } from "../../../kit/src/index.ts";
import type { HsBookingInfo, HsFormField, HsLink } from "./hubspot.ts";

/** A scheduling page with what its booking information says about it. */
export type Page = { link: HsLink; info: HsBookingInfo };

/** The form fields this adapter fills from what BizPlug sends: the contact's name, email and phone (HubSpot contact properties). */
const NAME_FIELDS = new Set(["firstname", "lastname", "email"]);
export const PHONE_FIELDS = new Set(["phone", "mobilephone"]);

const fieldName = (f: HsFormField) => String(f?.name ?? "").toLowerCase();
const required = (f: HsFormField) => f?.isRequired === true;

/** A required question BizPlug cannot answer: the scheduling page must ask it. */
const asksMore = (info: HsBookingInfo) => (info.customParams.formFields ?? []).some((f) => required(f) && !NAME_FIELDS.has(fieldName(f)) && !PHONE_FIELDS.has(fieldName(f)));

/** True when the phone number is a required question of the page. */
export const phoneRequired = (info: HsBookingInfo) => (info.customParams.formFields ?? []).some((f) => required(f) && PHONE_FIELDS.has(fieldName(f)));

/** The page's phone field, when it has one (the customer's phone is sent there). */
export const phoneField = (info: HsBookingInfo) => (info.customParams.formFields ?? []).find((f) => PHONE_FIELDS.has(fieldName(f)))?.name;

/**
 * Consent the customer must give themselves: a required processing checkbox or a required communication checkbox.
 * BizPlug cannot tick those for them, so the page asks.
 */
export function needsConsent(info: HsBookingInfo): boolean {
  if (!info.customParams.legalConsentEnabled) return false;
  const o = info.customParams.legalConsentOptions ?? {};
  return o.processingConsentType === "REQUIRED_CHECKBOX" || (o.communicationConsentCheckboxes ?? []).some((c) => c?.required === true);
}

/** Paid: HubSpot's API does not book a scheduling page with a payment link; its own page takes the payment. */
export const paid = (link: HsLink) => typeof link.paymentLinkId === "string" && link.paymentLinkId !== "";

/** Booked on its own page only: paid, a question of the business's own, or consent the customer must give. */
export const pageOnly = (p: Page) => paid(p.link) || asksMore(p.info) || needsConsent(p.info);

/**
 * Offline: HubSpot cannot read the calendar (none connected, or the provider did not answer). A booking is then not
 * put in a calendar: the user is notified of the time asked, and confirms it with the customer themselves.
 */
const offline = (info: HsBookingInfo) => info.isOffline === true;

export function https(v: unknown): string | null {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}

/** How a time of this page is booked. */
export function methodsOf(p: Page): ApptMethod[] {
  if (pageOnly(p)) return https(p.link.link) ? ["partner_link"] : [];
  return offline(p.info) ? ["host_confirms"] : ["instant"];
}

/** The lengths a page offers, in whole minutes, in HubSpot's order: the first is the default. */
export function lengthsOf(info: HsBookingInfo): number[] {
  const out: number[] = [];
  for (const ms of info.customParams.durations ?? []) {
    if (!Number.isInteger(ms) || ms % 60_000 !== 0) continue;
    const m = ms / 60_000;
    if (m >= 5 && m <= 720 && !out.includes(m)) out.push(m);
  }
  return out;
}

/** One scheduling page as an appt/1 service (§5). HubSpot states no price for a meeting: `price` is always null. */
export function serviceOf(p: Page) {
  const lengths = lengthsOf(p.info);
  const methods = methodsOf(p);
  const online = lengths.length > 0 && methods.length > 0;
  return {
    id: String(p.link.id),
    name: plain(p.link.name, 120) || plain(p.link.slug, 120) || `Meeting ${p.link.id}`,
    duration_minutes: lengths[0] ?? 30,
    ...(lengths.length > 1 ? { durations: [...lengths].sort((a, b) => a - b) } : {}),
    price: null,
    bookable_online: online,
    ...(online ? { methods } : {}),
    ...(paid(p.link) ? { payment: "on_booking_page" } : {}),
  };
}

/** The business's name and address as its scheduling pages' branding shows them. */
export function brandOf(info: HsBookingInfo | undefined) {
  const b = info?.brandingMetadata ?? {};
  const t = (v: unknown, n: number) => plain(typeof v === "string" ? v : "", n);
  const line1 = [t(b.companyAddressLine1, 100), t(b.companyAddressLine2, 100)].filter(Boolean).join(", ");
  const country = /^[A-Z]{2}$/.test(String(b.companyCountry ?? "")) ? String(b.companyCountry) : "";
  const address = line1 || t(b.companyCity, 80) ? { ...(line1 ? { line1: cap(line1, 200) } : {}), ...(t(b.companyCity, 80) ? { city: t(b.companyCity, 80) } : {}), ...(t(b.companyZip, 20) ? { postal_code: t(b.companyZip, 20) } : {}), ...(country ? { country } : {}) } : null;
  const domain = t(b.companyDomain, 200);
  return { name: t(b.companyName, 80), address, website: domain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? `https://${domain}` : null };
}

/**
 * The page at the offered day, for `partner_link`. HubSpot documents no address parameter that opens a scheduling
 * page at a time: the customer picks the time again there (README: To verify).
 */
export const pageAt = (p: Page) => https(p.link.link);
