/**
 * A stand-in for HubSpot's API, answering with the documented shapes (the meetings scheduler guide and the OpenAPI
 * block of each reference page at https://developers.hubspot.com/docs/api-reference/latest/meetings/scheduler/guide,
 * version 2026-09: meeting links, booking information, the availability page and booking; the account details; and
 * the CRM search of contacts and meetings). It computes open times from each page's weekly availability, start time
 * increment, durations, weeks to advertise and the bookings it holds, as HubSpot does in principle; it is not HubSpot.
 * A booking logs a CRM meeting on a contact, as a scheduling page does. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createCaller, localParts, MemoryKv, zonedToUtc, addDays, type Env, type Kv } from "../../../kit/src/index.ts";
import { VERSION } from "../src/hubspot.ts";
import { createHubspotMeetings } from "../src/app.ts";

/** Thursday 2027-03-11, 10:00 in New York (UTC-5): the clocks go forward on Sunday the 14th. */
export const NOW = Date.parse("2027-03-11T15:00:00Z");
export const API = "https://api.hubapi.com";
/** Not a real token: the stand-in's. HubSpot's service keys start with pat-. */
export const KEY = "pat-na1-00000000-0000-4000-8000-standin00000";
export const BASE = "https://adapters.example";
export const ZONE = "America/New_York";

export type Call = { method: string; path: string; query: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const WEEKDAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"];
const hours = (start: number, end: number, days = WEEKDAYS) => Object.fromEntries(days.map((d) => [d, [{ start, end }]]));
const MIN = 60_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const page = (id: string, slug: string, name: string, durations: number[], extra: { link?: Record<string, unknown>; params?: Record<string, unknown>; isOffline?: boolean } = {}): any => ({
  link: { id, slug, link: `https://meetings.hubspot.com/${slug}`, name, type: "PERSONAL_LINK", organizerUserId: "2195101", userIdsOfLinkMembers: ["2195101"], defaultLink: id === "3101", createdAt: "2026-09-13T18:05:08.797Z", updatedAt: "2026-09-13T18:43:35.116Z", ...extra.link },
  isOffline: extra.isOffline ?? false,
  params: {
    legalConsentEnabled: false, ownerPrioritized: false, formFields: [], guestSettings: { canAddGuests: false, maxGuestCount: 0 }, meetingBufferTime: 0,
    availability: hours(540, 1020), startTimeIncrementMinutes: "THIRTY", weeksToAdvertise: 8, durations: durations.map((m) => m * MIN), ...extra.params,
  },
});

export function fixtures() {
  return {
    account: { portalId: 4410, accountType: "STANDARD", timeZone: ZONE, companyCurrency: "USD", additionalCurrencies: [], utcOffset: "-05:00", utcOffsetMilliseconds: -18000000, uiDomain: "app.hubspot.com", dataHostingLocation: "na1", portalName: "Northwind" },
    pages: [
      page("3101", "northwind/discovery", "Discovery call", [30, 60]),
      page("3102", "northwind/strategy", "Strategy session", [45], { link: { type: "ROUND_ROBIN_CALENDAR", userIdsOfLinkMembers: ["2195101", "2195102"] }, isOffline: true, params: { startTimeIncrementMinutes: "MEETING_DURATION" } }),
      page("3103", "northwind/workshop", "Paid workshop", [120], { link: { paymentLinkId: "77" } }),
      page("3104", "northwind/intake", "Project intake", [30], { params: { formFields: [{ name: "company_size", label: "Company size", fieldType: "select", isRequired: true, isCustom: true }] } }),
      page("3105", "northwind/eu-call", "EU call", [30], { params: { legalConsentEnabled: true, legalConsentOptions: { processingConsentType: "REQUIRED_CHECKBOX", communicationConsentCheckboxes: [] } } }),
      page("3106", "northwind/phone", "Phone consultation", [15], { params: { formFields: [{ name: "phone", label: "Phone number", fieldType: "phonenumber", isRequired: true, isCustom: false }, { name: "message", label: "Anything else?", fieldType: "textarea", isRequired: false, isCustom: true }], legalConsentEnabled: true, legalConsentOptions: { processingConsentType: "IMPLICIT", communicationConsentCheckboxes: [{ communicationTypeId: "5457724", label: "Newsletter", required: false }] } } }),
    ],
    branding: { logoWidth: 128, logoHeight: 128, showMarketingAd: false, showSalesAd: false, primaryColor: "#376494", companyName: "Northwind Consulting", companyDomain: "northwind.example", companyAddressLine1: "40 Fremont St", companyAddressLine2: "#2", companyCity: "Somerville", companyState: "MA", companyZip: "02145", companyCountry: "US" },
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean };
const STEP: Record<string, number> = { FIVE: 5, TEN: 10, FIFTEEN: 15, TWENTY: 20, THIRTY: 30, FORTY_FIVE: 45, SIXTY: 60, NINETY: 90, ONE_HUNDRED_TWENTY: 120 };
const DAYNAME: Record<string, string> = { mon: "MONDAY", tue: "TUESDAY", wed: "WEDNESDAY", thu: "THURSDAY", fri: "FRIDAY", sat: "SATURDAY", sun: "SUNDAY" };
const monthIndex = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeHubspot(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = { ...f, bookings: [] as any[], contacts: [] as { id: string; email: string }[], meetings: [] as any[], keys: new Set([KEY]), scopes: new Set(["oauth", "scheduler.meetings.meeting-link.read", "crm.objects.contacts.write", "crm.objects.contacts.read"]) };
  let nextId = 170_000;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, category: string, message: string) => answer(status, { status: "error", message, correlationId: randomBytes(8).toString("hex"), category });
  const bySlug = (slug: string) => f.pages.find((p) => p.link.slug === slug);
  const zone = f.account.timeZone;

  /** Open start times of a page between two instants, for one length: weekly windows, the increment, weeks to advertise, bookings. */
  function open(p: ReturnType<typeof bySlug> & object, from: number, to: number, lengthMs: number): number[] {
    const step = p.params.startTimeIncrementMinutes === "MEETING_DURATION" ? lengthMs / MIN : STEP[p.params.startTimeIncrementMinutes] ?? 15;
    const horizon = now() + p.params.weeksToAdvertise * 7 * 86_400_000;
    const out: number[] = [];
    for (let day = addDays(localParts(from, zone).date, -1); day <= addDays(localParts(to, zone).date, 1); day = addDays(day, 1)) {
      const weekday = DAYNAME[localParts(zonedToUtc(day, 720, zone), zone).day];
      for (const w of (p.params.availability as Record<string, { start: number; end: number }[]>)[weekday] ?? []) {
        for (let m = w.start; m + lengthMs / MIN <= w.end; m += step) {
          const at = zonedToUtc(day, m, zone);
          if (localParts(at, zone).minutes !== m) continue;
          if (at < from || at > to || at < now() || at > horizon) continue;
          if (state.bookings.some((b) => b.slug === p.link.slug && b.status !== "CANCELED" && b.start < at + lengthMs && b.end > at)) continue;
          out.push(at);
        }
      }
    }
    return [...new Set(out)].sort((a, b) => a - b);
  }

  /** One month of a page's times, in the time zone asked: the current month there, or `offset` months later. */
  function month(p: NonNullable<ReturnType<typeof bySlug>>, tz: string, offset: number) {
    const m = monthIndex(localParts(now(), tz).date) + offset;
    const first = `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}-01`;
    const next = `${Math.floor((m + 1) / 12)}-${String(((m + 1) % 12) + 1).padStart(2, "0")}-01`;
    const from = zonedToUtc(first, 0, tz);
    const to = zonedToUtc(next, 0, tz) - 1;
    const byDuration: Record<string, { meetingDurationMillis: number; availabilities: { startMillisUtc: number; endMillisUtc: number }[] }> = {};
    for (const d of p.params.durations as number[]) byDuration[String(d)] = { meetingDurationMillis: d, availabilities: open(p, from, to, d).map((s) => ({ startMillisUtc: s, endMillisUtc: s + d })) };
    return { linkAvailabilityByDuration: byDuration, hasMore: false };
  }

  const busy = (p: NonNullable<ReturnType<typeof bySlug>>) => [{ isOffline: p.isOffline, meetingsUser: { id: "11286", userId: "2195101", isSalesStarter: true, userProfile: { firstName: "Dana", lastName: "Reyes", email: "dana@northwind.example", fullName: "Dana Reyes" }, calendarProvider: "GOOGLE" }, busyTimes: [] }];
  const needs = (scope: string) => (state.scopes.has(scope) ? null : error(403, "MISSING_SCOPES", `This app hasn't been granted all required scopes to make this call. Required: ${scope}`));

  async function handle(c: Call): Promise<Response> {
    const q = c.query;
    const v = `/${VERSION}`;
    if (c.method === "GET" && c.path === `/account-info${v}/details`) return answer(200, f.account);
    if (c.method === "GET" && c.path === `/scheduler${v}/meetings/meeting-links`) {
      const wrong = needs("scheduler.meetings.meeting-link.read");
      if (wrong) return wrong;
      const limit = Number(q.limit ?? 20);
      const from = q.after ? Number(q.after) : 0;
      const rows = f.pages.map((p) => p.link);
      const next = from + limit < rows.length ? { paging: { next: { after: String(from + limit) } } } : {};
      return answer(200, { total: rows.length, results: rows.slice(from, from + limit), ...next });
    }
    const info = new RegExp(`^/scheduler${v}/meetings/meeting-links/book/(availability-page/)?([^/]+)$`).exec(c.path);
    if (c.method === "GET" && info) {
      const wrong = needs("scheduler.meetings.meeting-link.read");
      if (wrong) return wrong;
      const p = bySlug(decodeURIComponent(info[2]));
      if (!p) return error(404, "OBJECT_NOT_FOUND", "Meeting link not found");
      if (!q.timezone) return error(400, "VALIDATION_ERROR", "timezone is required");
      const avail = month(p, q.timezone, Number(q.monthOffset ?? 0));
      if (info[1]) return answer(200, { linkAvailability: avail, allUsersBusyTimes: busy(p) });
      return answer(200, { linkId: p.link.id, isOffline: p.isOffline, customParams: p.params, linkType: p.link.type, allUsersBusyTimes: busy(p), brandingMetadata: f.branding, linkAvailability: avail });
    }
    if (c.method === "POST" && c.path === `/scheduler${v}/meetings/meeting-links/book`) {
      if (!state.scopes.has("crm.objects.contacts.write")) return needs("crm.objects.contacts.write")!;
      const b = c.body ?? {};
      const p = bySlug(b.slug);
      if (!p) return error(404, "OBJECT_NOT_FOUND", "Meeting link not found");
      for (const k of ["slug", "firstName", "lastName", "email", "startTime", "duration", "formFields", "legalConsentResponses", "likelyAvailableUserIds"]) if (b[k] === undefined) return error(400, "VALIDATION_ERROR", `${k} is required`);
      if (typeof b.startTime !== "number" || typeof b.duration !== "number") return error(400, "VALIDATION_ERROR", "startTime and duration are milliseconds");
      if (p.link.paymentLinkId) return error(400, "VALIDATION_ERROR", "Meetings with payment cannot be booked through this API (stand-in)");
      const given = new Map((b.formFields as { name: string; value: string }[]).map((x) => [x.name, x.value]));
      const missing = (p.params.formFields as { name: string; isRequired: boolean }[]).find((x) => x.isRequired && !given.get(x.name));
      if (missing) return error(400, "VALIDATION_ERROR", `Missing required form field ${missing.name}`);
      if (p.params.legalConsentEnabled && p.params.legalConsentOptions?.processingConsentType === "REQUIRED_CHECKBOX") return error(400, "VALIDATION_ERROR", "Processing consent is required");
      if (!(p.params.durations as number[]).includes(b.duration)) return error(400, "VALIDATION_ERROR", "duration not allowed");
      if (!open(p, b.startTime, b.startTime, b.duration).includes(b.startTime)) return error(400, "VALIDATION_ERROR", "The requested time is no longer available");
      let contact = state.contacts.find((x) => x.email === b.email.toLowerCase());
      if (!contact) state.contacts.push((contact = { id: String(nextId++), email: b.email.toLowerCase() }));
      const made = { slug: p.link.slug, start: b.startTime, end: b.startTime + b.duration, contactId: contact.id, body: b, status: "SCHEDULED" };
      state.bookings.push(made);
      state.meetings.push({ id: String(nextId++), contactId: contact.id, properties: { hs_meeting_outcome: "SCHEDULED", hs_meeting_start_time: new Date(made.start).toISOString(), hs_meeting_end_time: new Date(made.end).toISOString(), hs_lastmodifieddate: new Date(now()).toISOString() }, booking: made });
      return answer(200, {
        calendarEventId: p.isOffline ? "" : randomBytes(13).toString("hex"), start: new Date(made.start).toISOString().replace(".000Z", "Z"), end: new Date(made.end).toISOString().replace(".000Z", "Z"), duration: b.duration,
        contactId: contact.id, bookingTimezone: b.timezone ?? zone, locale: b.locale ?? "en-us", guestEmails: [], formFields: [], legalConsentResponses: b.legalConsentResponses, subject: `${p.link.name} with ${b.firstName}`, location: "", isOffline: p.isOffline,
      });
    }
    if (c.method === "POST" && c.path === `/crm/objects${v}/contacts/search`) {
      const wrong = needs("crm.objects.contacts.read");
      if (wrong) return wrong;
      const email = c.body?.filterGroups?.[0]?.filters?.find((x: { propertyName: string }) => x.propertyName === "email")?.value;
      const hit = state.contacts.filter((x) => x.email === String(email).toLowerCase()).map((x) => ({ id: x.id, properties: { email: x.email }, createdAt: "", updatedAt: "", archived: false }));
      return answer(200, { total: hit.length, results: hit });
    }
    if (c.method === "POST" && c.path === `/crm/objects${v}/meetings/search`) {
      const wrong = needs("crm.objects.contacts.read");
      if (wrong) return wrong;
      const fs = (c.body?.filterGroups?.[0]?.filters ?? []) as { propertyName: string; operator: string; value: string }[];
      const rows = state.meetings.filter((m) =>
        fs.every((x) => {
          if (x.propertyName === "associations.contact") return m.contactId === x.value;
          if (x.propertyName === "hs_meeting_start_time") {
            const t = Date.parse(m.properties.hs_meeting_start_time);
            return x.operator === "GTE" ? t >= Number(x.value) : x.operator === "LTE" ? t <= Number(x.value) : t === Number(x.value);
          }
          return false;
        }),
      );
      return answer(200, { total: rows.length, results: rows.map((m) => ({ id: m.id, properties: m.properties, createdAt: "", updatedAt: "", archived: false })) });
    }
    return error(404, "OBJECT_NOT_FOUND", "Not found");
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (!u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for HubSpot was asked for another address: ${url.origin}`);
    const call: Call = { method: init.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !state.keys.has(auth)) return error(401, "INVALID_AUTHENTICATION", "Authentication credentials not found.");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // HubSpot did the work, and its answer never arrived.
        await handle(call);
        throw new TypeError("connection reset");
      }
      if (fault.status === 0) throw new TypeError("network down");
      return error(fault.status, "Fault", "fault");
    }
    return handle(call);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before HubSpot sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by HubSpot, and its answer is lost. */
  const lose = (match: (c: Call) => boolean) => faults.push({ status: 0, times: 1, match, lose: true });
  return { fetch, state, calls, fail, lose };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

export function env(over: Env = {}): Env {
  const keys = createCaller({ baseUrl: BASE, listing: "x", key: bizplugKey, kid: "bizplug-test" });
  return {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(keys.jwks),
    ...over,
  };
}

export const FIELDS = { access_token: KEY };
export const CUSTOMER = { name: "Ana Maria Silva", email: "ana@example.com", phone: "+1 617 555 0100", timezone: "America/New_York", language: "pt-BR" };

/** The adapter against a stand-in HubSpot, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; hs?: ReturnType<typeof fakeHubspot> } = {}) {
  const time = opts.time ?? clock();
  const hs = opts.hs ?? fakeHubspot({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createHubspotMeetings(e, { store, now: time.now, fetch: hs.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, hs, store, time, bizplug, stranger, connect, env: e };
}
