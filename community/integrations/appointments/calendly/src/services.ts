/**
 * Calendly event types as appt/1 services (README: How Calendly maps to appt/1). Pure functions: which event types are
 * offered, what a booking of one must carry, and how a time of it is booked.
 */
import { plain, type ApptMethod } from "../../../kit/src/index.ts";
import { uuidOf, type CalEventType, type CalQuestion } from "./calendly.ts";

/** Location kinds Calendly fills itself: the request names the kind and nothing else (InviteeLocation). */
const KIND_ONLY = new Set(["zoom_conference", "google_conference", "gotomeeting_conference", "microsoft_teams_conference", "webex_conference", "inbound_call"]);

const https = (v: unknown): string | null => {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

const questions = (e: CalEventType): CalQuestion[] => (Array.isArray(e.custom_questions) ? e.custom_questions : []).filter((q) => q && q.enabled !== false && typeof q.name === "string");

/**
 * The event types a connection offers: active, not deleted, standard (not one-off), booked by a time (not a meeting
 * poll), and **not paid**: Calendly refuses to book an event type that requires payment through its API ("Event types
 * that require payment cannot be scheduled via the API."), so it is left out altogether. A secret event type is offered
 * only when the business named it.
 */
export function offered(types: CalEventType[], only?: string[]): CalEventType[] {
  return types.filter((e) => {
    if (e.active === false || e.deleted_at || e.type === "AdhocEventType" || e.is_paid === true || e.booking_method === "poll") return false;
    // appt/1 lengths are whole minutes from 5 to 720: another length cannot be stated exactly.
    if (!Number.isInteger(e.duration) || e.duration < 5 || e.duration > 720) return false;
    const id = uuidOf(e.uri);
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(id)) return false;
    return only ? only.includes(id) : e.secret !== true;
  });
}

/** Why an event type cannot be booked through this adapter at all, or null. */
export function notOnline(e: CalEventType): string | null {
  // A group event has several invitees; cancelling it through the API would cancel it for every one of them.
  return e.kind === "group" ? "group" : null;
}

export type Plan = {
  /** The `location` to send with POST /invitees, or none. */
  location?: { kind: string; location?: string };
  /** The customer's phone answers something Calendly requires: the outbound call's number, or a required phone question. */
  phone: boolean;
  /** The required phone question to answer, with its exact text and position. */
  phoneQuestion?: { question: string; position: number };
  /** Where the customer's note goes: the first enabled multi-line question. */
  noteQuestion?: { question: string; position: number };
};

/**
 * What a booking of this event type must carry, or null when it asks something only the customer can answer on
 * Calendly's page (a required question of the business's own, a location the invitee types).
 */
export function planOf(e: CalEventType): Plan | null {
  const plan: Plan = { phone: false };
  const qs = questions(e);
  for (const q of qs) {
    if (q.required !== true) continue;
    if (q.type === "phone_number" && !plan.phoneQuestion) {
      plan.phone = true;
      plan.phoneQuestion = { question: q.name!, position: Number(q.position ?? 0) };
      continue;
    }
    return null;
  }
  const note = qs.find((q) => q.type === "text" && q.required !== true);
  if (note) plan.noteQuestion = { question: note.name!, position: Number(note.position ?? 0) };
  const locs = Array.isArray(e.locations) ? e.locations.filter((l) => l && typeof l.kind === "string") : [];
  // Calendly: omit the location for a round-robin event type; none configured, none sent.
  if (!locs.length || e.pooling_type === "round_robin") return plan;
  for (const l of locs) {
    if (KIND_ONLY.has(l.kind!)) return { ...plan, location: { kind: l.kind! } };
    if ((l.kind === "physical" || l.kind === "custom") && typeof l.location === "string" && l.location.trim()) return { ...plan, location: { kind: l.kind, location: l.location.slice(0, 500) } };
  }
  // The host calls the invitee: the customer's phone is the location.
  if (locs.some((l) => l.kind === "outbound_call")) return { ...plan, phone: true, location: { kind: "outbound_call" } };
  return null;
}

/** How a time of this event type is booked: at once through the API, or on the business's own Calendly page. */
export function methodsOf(e: CalEventType): ApptMethod[] {
  if (planOf(e)) return ["instant"];
  return https(e.scheduling_url) ? ["partner_link"] : [];
}

/** One event type as an appt/1 service (§5). */
export function serviceOf(e: CalEventType) {
  const methods = methodsOf(e);
  const online = !notOnline(e) && methods.length > 0;
  const name = plain(e.name, 120) || `Event type ${uuidOf(e.uri)}`;
  const description = plain(e.description_plain, 1000);
  return {
    id: uuidOf(e.uri),
    name,
    ...(description ? { description } : {}),
    duration_minutes: e.duration,
    // Calendly states no price for an event type that is not paid, and paid ones are not offered: never a number.
    price: null,
    bookable_online: online,
    ...(online ? { methods } : {}),
  };
}

/**
 * The event type's own page at the offered day, for `partner_link`: Calendly's scheduling links read `month` and
 * `date` from their address (README: To verify).
 */
export function pageAt(e: CalEventType, date: string): string | null {
  const url = https(e.scheduling_url);
  if (!url) return null;
  const u = new URL(url);
  u.searchParams.set("month", date.slice(0, 7));
  u.searchParams.set("date", date);
  return u.toString();
}
