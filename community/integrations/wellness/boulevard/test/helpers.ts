/**
 * A stand-in for Boulevard's 2026-06 APIs, answering with the documented shapes: the OAuth2 token endpoint's client
 * credentials grant (Client API Authentication; Client Credentials M2M), the Client API's cart booking flow (Booking
 * an Appointment; Querying available dates and times) and the Admin API's appointment, cart, cancel and reschedule
 * (field names from the schemas the developer portal publishes). Errors come as Boulevard writes them: GraphQL
 * `errors` with `__typename: "BlvdError"` and a `code`.
 *
 * It recognises an operation by its root field, answers with the whole object rather than only the fields asked
 * for, and computes open times from weekly hours, each staff member's appointments, the service's length and a
 * lead time; it is not Boulevard (no Precision Scheduling, no add-ons, no options). Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { addDays, createCaller, localParts, MemoryKv, zonedToUtc, type Env, type Kv } from "../../../kit/src/index.ts";
import { createBoulevard } from "../src/app.ts";

/** Thursday 2027-03-11, 10:00 in Los Angeles (UTC-8): the clocks go forward on Sunday the 14th. */
export const NOW = Date.parse("2027-03-11T18:00:00Z");
export const HOST = "https://dashboard.boulevard.io";
export const ZONE = "America/Los_Angeles";
/** Not real credentials: the stand-in's. */
export const BUSINESS_ID = "aed44b3b-cdfc-4a5b-9a4f-3550d3576539";
export const CLIENT_ID = "550e8400-e29b-41d4-a716-446655440000";
export const CLIENT_SECRET = "c3RhbmQtaW4tc2VjcmV0LW5vdC1yZWFsLTAwMDAwMDAw";
export const BASE = "https://adapters.example";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const LOCATION = `urn:blvd:Location:${uuid(1)}`;
export const MIA = `urn:blvd:Staff:${uuid(11)}`;
export const JO = `urn:blvd:Staff:${uuid(12)}`;
export const FACIAL = `urn:blvd:Service:${uuid(101)}`;
export const LASER = `urn:blvd:Service:${uuid(102)}`;
export const CONSULT = `urn:blvd:Service:${uuid(103)}`;
export const RETIRED = `urn:blvd:Service:${uuid(104)}`;
export const MICRONEEDLING = `urn:blvd:Service:${uuid(105)}`;

export type Call = { url: string; api: "token" | "client" | "admin"; op: string; variables: any; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const variant = (id: number, staff: string, duration: number, price: number) => ({ id: `urn:blvd:ServiceStaffVariant:${uuid(id)}`, staff, duration, price });

export function fixtures() {
  const day = (open: boolean, sh: number, fh: number) => ({ open, start: open ? { hour: sh, minute: 0 } : null, finish: open ? { hour: fh, minute: 0 } : null });
  return {
    business: { id: `urn:blvd:Business:${BUSINESS_ID}`, name: "Glow Med Spa", tz: ZONE, website: "https://glow.example", customBookingUrl: null as string | null, phoneNumber: "+13105550100" },
    locations: [
      {
        id: LOCATION, name: "Glow Med Spa Santa Monica", tz: ZONE, allowOnlineBooking: true, allowOnlineRescheduling: true, showLocationHours: true,
        phoneNumber: "+13105550101", website: "https://glow.example/santa-monica", businessName: "Glow Med Spa", isRemote: false,
        address: { line1: "100 Ocean Ave", line2: null, city: "Santa Monica", state: "CA", province: null, zip: "90401", country: "US" },
        // Seven days, Sunday first.
        hours: [day(true, 10, 16), day(false, 0, 0), day(true, 9, 18), day(true, 9, 18), day(true, 9, 18), day(true, 9, 18), day(true, 9, 18)],
      },
    ],
    staff: {
      [MIA]: { id: MIA, displayName: "Mia R.", firstName: "Mia", lastName: "Reyes", role: { id: "urn:blvd:StaffRole:1", name: "Nurse Injector" } },
      [JO]: { id: JO, displayName: "Jo K.", firstName: "Jo", lastName: "Kim", role: { id: "urn:blvd:StaffRole:2", name: "Esthetician" } },
    } as Record<string, { id: string; displayName: string; firstName: string; lastName: string; role: { id: string; name: string } }>,
    categories: [
      {
        name: "Facials",
        items: [
          { id: FACIAL, name: "Signature Facial", description: "Cleanse, <b>exfoliate</b> and hydrate.", disabled: false, variants: [variant(201, MIA, 60, 15000), variant(202, JO, 60, 15000)] },
          { id: RETIRED, name: "Retired peel", description: null, disabled: true, variants: [variant(203, JO, 30, 5000)] },
        ],
      },
      {
        name: "Laser",
        items: [{ id: LASER, name: "Laser Hair Removal, Small Area", description: null, disabled: false, variants: [variant(204, MIA, 45, 12000), variant(205, JO, 60, 14000)] }],
      },
      {
        name: "Injectables",
        items: [
          { id: CONSULT, name: "Injectables Consultation", description: "Meet a nurse injector.", disabled: false, variants: [variant(206, MIA, 30, 0)] },
          { id: MICRONEEDLING, name: "Microneedling", description: null, disabled: false, variants: [variant(207, JO, 90, 35000)], question: { id: "urn:blvd:BookingQuestion:1", key: "skin_history", label: "Any recent skin treatments?", required: true } },
        ],
      },
      { name: "Gift Cards", items: [{ id: "GIFT_CARD", name: "Gift Card", purchasable: true, disabled: false, variants: [] }] },
    ] as { name: string; items: { id: string; name: string; description?: string | null; disabled: boolean; purchasable?: boolean; variants: ReturnType<typeof variant>[]; question?: { id: string; key: string; label: string; required: boolean } }[] }[],
    /** Sales tax on services, in basis points (0: none). */
    taxBps: 0,
    paymentInfoRequired: false,
    /** Minutes of notice Boulevard's online booking takes. */
    leadMinutes: 60,
  };
}

/** "2027-03-16T09:00:00-07:00": an instant as Boulevard writes a `DateTime`, in a time zone. */
export function withOffset(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const local = `${p.date}T${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}:${String(p.seconds).padStart(2, "0")}`;
  const off = Math.round((Date.parse(`${local}Z`) - ms) / 60_000);
  return `${local}${off < 0 ? "-" : "+"}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")}`;
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; lose?: boolean; code?: string };
/** The root field an operation asks for: what the stand-in answers. */
const rootOf = (query: string) => /^\s*(?:query|mutation)\b[^{]*\{\s*(\w+)/.exec(query)?.[1] ?? "";

/** The stand-in. `state` is what it holds now; `calls` every request. */
export function fakeBoulevard(opts: { now?: () => number } = {}) {
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  type Appt = { id: string; state: string; startAt: string; endAt: string; cancelled: boolean; cancellation: { reason: string; notes: string | null; cancelledAt: string } | null; locationId: string; appointmentServices: { serviceId: string; staffId: string }[]; clientId: string; clientMessage: string | null; client: Record<string, unknown> };
  type CartItem = { id: string; itemId: string; variantId: string | null };
  type Cart = { id: string; locationId: string | null; items: CartItem[]; clientInformation: Record<string, unknown> | null; clientMessage: string | null; reserved: { timeId: string; start: number; staff: string } | null; completedAt: string | null; appointments: string[]; answered: Set<string> };
  const state = {
    ...fixtures(),
    apps: new Map([[CLIENT_ID, { secret: CLIENT_SECRET, installedOn: new Set([BUSINESS_ID]) }]]),
    tokens: new Map<string, { api: "client" | "admin"; business: string }>(),
    carts: new Map<string, Cart>(),
    appointments: [] as Appt[],
  };
  /** What the tests change is what the stand-in reads. */
  const f = state;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const blvd = (field: string, code: string, message: string) => answer(200, { data: { [field]: null }, errors: [{ __typename: "BlvdError", code, message, description: message, path: [field] }] });
  const item = (id: string) => f.categories.flatMap((c) => c.items).find((i) => i.id === id);
  const location = (id: string | null) => f.locations.find((l) => l.id === id);

  /** Is a staff member free from `start` for `minutes`? Their appointments and reservations of other carts. */
  function free(staff: string, start: number, minutes: number, exceptCart?: string, exceptAppt?: string) {
    const end = start + minutes * 60_000;
    if (state.appointments.some((a) => a.id !== exceptAppt && !a.cancelled && a.appointmentServices.some((s) => s.staffId === staff) && Date.parse(a.startAt) < end && Date.parse(a.endAt) > start)) return false;
    for (const c of state.carts.values()) {
      if (c.id === exceptCart || c.completedAt || !c.reserved || c.reserved.staff !== staff) continue;
      const it = item(c.items[0]?.itemId ?? "");
      const v = it?.variants.find((x) => x.staff === staff);
      if (v && c.reserved.start < end && c.reserved.start + v.duration * 60_000 > start) return false;
    }
    return true;
  }

  /** Who could give an item from `start`: the chosen variant, or every variant, free for its own length within the location's hours. */
  function variantsAt(itemId: string, variantId: string | null, start: number, exceptCart?: string, exceptAppt?: string) {
    const it = item(itemId);
    const loc = f.locations[0];
    if (!it) return [];
    const p = localParts(start, loc.tz);
    const d = loc.hours[["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(p.day)];
    if (!d?.open || !d.start || !d.finish) return [];
    if (start < now() + f.leadMinutes * 60_000) return [];
    return it.variants.filter((v) => (!variantId || v.id === variantId) && p.minutes >= d.start!.hour * 60 && p.minutes + v.duration <= d.finish!.hour * 60 && free(v.staff, start, v.duration, exceptCart, exceptAppt));
  }

  /** The open starts of a cart's item on a local date in `tz`, every 15 minutes. */
  function openOn(itemId: string, variantId: string | null, date: string, tz: string, exceptCart?: string, exceptAppt?: string): number[] {
    const from = zonedToUtc(date, 0, tz);
    const to = zonedToUtc(addDays(date, 1), 0, tz);
    const out: number[] = [];
    for (let at = from; at < to; at += 15 * 60_000) if (variantsAt(itemId, variantId, at, exceptCart, exceptAppt).length) out.push(at);
    return out;
  }
  const timeId = (at: number) => `t_${new Date(at).toISOString().replace(/\.000Z$/, "")}`;
  const timeOf = (id: string) => Date.parse(`${String(id).replace(/^t_/, "")}Z`);

  function cartOut(c: Cart) {
    const it = item(c.items[0]?.itemId ?? "");
    const v = it?.variants.find((x) => x.id === c.items[0]?.variantId);
    const price = v ? v.price : it?.variants[0]?.price ?? null;
    return {
      id: c.id,
      features: { paymentInfoRequired: f.paymentInfoRequired, bookingQuestionsEnabled: true, giftCardPurchaseEnabled: true, serviceAddonsEnabled: false, blvdOffsetEnabled: false },
      availableCategories: f.categories.map((cat) => ({
        name: cat.name,
        availableItems: cat.items.map((i) =>
          i.purchasable
            ? { __typename: "CartAvailableGiftCardItem", id: i.id, name: i.name, description: null, disabled: false }
            : {
                __typename: "CartAvailableBookableItem", id: i.id, name: i.name, description: i.description ?? null, disabled: i.disabled,
                listDurationRange: { min: Math.min(...i.variants.map((x) => x.duration)), max: Math.max(...i.variants.map((x) => x.duration)), variable: new Set(i.variants.map((x) => x.duration)).size > 1 },
                listPriceRange: { min: Math.min(...i.variants.map((x) => x.price)), max: Math.max(...i.variants.map((x) => x.price)), variable: new Set(i.variants.map((x) => x.price)).size > 1, minFormatted: "", maxFormatted: "" },
                staffVariants: i.variants.map((x) => ({ id: x.id, duration: x.duration, price: x.price, staff: f.staff[x.staff] })),
              },
        ),
      })),
      bookingQuestions: it?.question ? [{ ...it.question, answer: null, displayType: "TEXT", options: [], valueType: "STRING", errors: null }] : [],
      selectedItems: c.items.map((x) => ({ id: x.id, lineTotal: price === null || !c.locationId ? null : Math.round((price * (10_000 + f.taxBps)) / 10_000), price })),
      completedAt: c.completedAt,
      startTimeId: c.reserved?.timeId ?? null,
    };
  }

  const apptOut = (a: Appt) => ({ ...a });

  function token(body: any): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
    const app = state.apps.get(body?.client_id);
    if (body?.grant_type !== "client_credentials") return answer(400, { error: "unsupported_grant_type" });
    if (!app || app.secret !== body.client_secret) return answer(401, { error: "invalid_client" });
    if (typeof body.business_id !== "string" || !/^[0-9a-f-]{36}$/.test(body.business_id)) return answer(400, { error: "invalid_request" });
    if (!app.installedOn.has(body.business_id)) return answer(400, { error: "invalid_grant" });
    const api = body.resource === `${HOST}/api/2026-06/client` ? "client" : body.resource === `${HOST}/api/2026-06/admin` ? "admin" : null;
    if (!api) return answer(400, { error: "invalid_target" });
    const t = `eyJ${randomBytes(24).toString("base64url")}`;
    state.tokens.set(t, { api, business: body.business_id });
    return answer(200, { access_token: t, token_type: "bearer", expires_in: 86400, scope: "", aud: [body.resource] });
  }

  function clientApi(op: string, v: any): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
    const input = v?.input ?? {};
    if (op === "business") return answer(200, { data: { business: { ...f.business, locations: { edges: f.locations.map((node) => ({ node })), pageInfo: { hasNextPage: false } } } } });
    if (op === "createCart") {
      if (input.locationId && !location(input.locationId)) return blvd(op, "NOT_FOUND", "Location not found");
      const c: Cart = { id: `urn:blvd:Cart:${randomUUID()}`, locationId: input.locationId ?? null, items: [], clientInformation: input.clientInformation ?? null, clientMessage: input.clientMessage ?? null, reserved: null, completedAt: null, appointments: [], answered: new Set() };
      if (c.clientInformation?.phoneNumber !== undefined && !/^\+[1-9]\d{7,14}$/.test(String(c.clientInformation.phoneNumber))) return answer(200, { data: null, errors: [{ message: "Argument \"input\" has invalid value: phoneNumber" }] });
      state.carts.set(c.id, c);
      return answer(200, { data: { createCart: { cart: cartOut(c) } } });
    }
    const c = state.carts.get(v?.id ?? input.id);
    if (!c) return blvd(op, "NOT_FOUND", "Cart not found");
    if (op === "addCartSelectedBookableItem") {
      if (c.completedAt) return blvd(op, "CART_COMPLETED", "Cart is completed");
      const it = item(input.itemId);
      if (!it || it.purchasable || it.disabled) return blvd(op, "CART_ITEM_NOT_AVAILABLE", "Item not available");
      if (input.itemStaffVariantId && !it.variants.some((x) => x.id === input.itemStaffVariantId)) return blvd(op, "CART_ITEM_STAFF_VARIANT_NOT_AVAILABLE", "Staff variant not available");
      c.items.push({ id: `urn:blvd:CartBookableItem:${randomUUID()}`, itemId: it.id, variantId: input.itemStaffVariantId ?? null });
      c.reserved = null;
      return answer(200, { data: { addCartSelectedBookableItem: { cart: cartOut(c) } } });
    }
    const first = c.items[0];
    if (op === "cartBookableDates") {
      if (!first) return answer(200, { data: { cartBookableDates: [] } });
      const tz = v.tz ?? ZONE;
      const out: { date: string }[] = [];
      for (let d = v.lower; d <= v.upper; d = addDays(d, 1)) if (openOn(first.itemId, first.variantId, d, tz, c.id).length) out.push({ date: d });
      return answer(200, { data: { cartBookableDates: out } });
    }
    if (op === "cartBookableTimes") {
      if (!first) return answer(200, { data: { cartBookableTimes: [] } });
      const tz = v.tz ?? ZONE;
      return answer(200, { data: { cartBookableTimes: openOn(first.itemId, first.variantId, v.date, tz, c.id).map((at) => ({ id: timeId(at), score: 1, startTime: withOffset(at, tz) })) } });
    }
    if (op === "cartBookableStaffVariants") {
      const it = item(v.itemId);
      const vs = variantsAt(v.itemId, first?.variantId ?? null, timeOf(v.timeId), c.id);
      return answer(200, { data: { cartBookableStaffVariants: it ? vs.map((x) => ({ id: x.id, duration: x.duration, price: x.price, staff: f.staff[x.staff] })) : [] } });
    }
    if (op === "reserveCartBookableItems") {
      const at = timeOf(input.bookableTimeId);
      const vs = first ? variantsAt(first.itemId, first.variantId, at, c.id) : [];
      if (!vs.length) return blvd(op, "CART_TIME_NOT_AVAILABLE", "Time is no longer available, please select another.");
      c.reserved = { timeId: input.bookableTimeId, start: at, staff: vs[0].staff };
      return answer(200, { data: { reserveCartBookableItems: { cart: cartOut(c) } } });
    }
    if (op === "checkoutCart") {
      if (c.completedAt) return blvd(op, "CART_COMPLETED", "Cart is completed");
      if (!first) return blvd(op, "CART_MISSING_ITEMS", "No items");
      const ci = c.clientInformation;
      if (!ci?.email || !ci.firstName) return blvd(op, "CART_MISSING_CLIENT_INFORMATION", "Please fill in your contact details.");
      if (item(first.itemId)?.question?.required && !c.answered.size) return blvd(op, "CART_BOOKING_QUESTION_ANSWER_MISSING", "Please answer the booking questions.");
      if (f.paymentInfoRequired) return blvd(op, "CART_MISSING_ITEM_PAYMENT_METHOD", "Please select a payment method for all items.");
      if (!c.reserved) return blvd(op, "CART_MISSING_ITEM_TIME", "Please select a time for all booked items.");
      const v2 = item(first.itemId)!.variants.find((x) => x.staff === c.reserved!.staff)!;
      if (!free(v2.staff, c.reserved.start, v2.duration, c.id)) return blvd(op, "CART_TIME_NOT_AVAILABLE", "Time is no longer available, please select another.");
      const a: Appt = {
        id: `urn:blvd:Appointment:${randomUUID()}`, state: "BOOKED", startAt: new Date(c.reserved.start).toISOString(), endAt: new Date(c.reserved.start + v2.duration * 60_000).toISOString(),
        cancelled: false, cancellation: null, locationId: c.locationId!, appointmentServices: [{ serviceId: first.itemId, staffId: v2.staff }], clientId: `urn:blvd:Client:${randomUUID()}`, clientMessage: c.clientMessage, client: { ...ci },
      };
      state.appointments.push(a);
      c.completedAt = new Date(now()).toISOString();
      c.appointments.push(a.id);
      return answer(200, { data: { checkoutCart: { cart: cartOut(c), appointments: [{ appointmentId: a.id, clientId: a.clientId, forCartOwner: true }] } } });
    }
    if (op === "cartClearReservedTime") {
      c.reserved = null;
      return answer(200, { data: { cartClearReservedTime: { cart: cartOut(c) } } });
    }
    if (op === "cart") return answer(200, { data: { cart: cartOut(c) } });
    return answer(400, { errors: [{ message: `Cannot query field "${op}" (stand-in)` }] });
  }

  function adminApi(op: string, v: any): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
    const input = v?.input ?? {};
    const find = (id: string) => state.appointments.find((a) => a.id === id);
    if (op === "appointment") {
      const a = find(v.id);
      return answer(200, { data: { appointment: a ? apptOut(a) : null } });
    }
    if (op === "node") {
      const c = state.carts.get(v.id);
      return answer(200, { data: { node: c ? { id: c.id, completedAt: c.completedAt, appointments: c.appointments.map((id) => apptOut(find(id)!)) } : null } });
    }
    if (op === "cancelAppointment") {
      const a = find(input.id);
      if (!a) return blvd(op, "NOT_FOUND", "Appointment not found");
      if (a.cancelled) return blvd(op, "APPOINTMENT_ALREADY_CANCELLED", "Appointment already cancelled");
      if (!["BLVD_CANCELLED", "CLIENT_CANCEL", "CLIENT_LATE_CANCEL", "MERGED", "MISTAKE", "NO_SHOW", "OFFBOARDED", "STAFF_CANCEL", "VOIDED"].includes(input.reason)) return answer(200, { data: null, errors: [{ message: "Argument \"input\" has invalid value: reason" }] });
      Object.assign(a, { state: "CANCELLED", cancelled: true, cancellation: { reason: input.reason, notes: input.notes ?? null, cancelledAt: new Date(now()).toISOString() } });
      return answer(200, { data: { cancelAppointment: { appointment: apptOut(a) } } });
    }
    if (op === "appointmentRescheduleAvailableTimes" || op === "appointmentReschedule") {
      const a = find(input.appointmentId);
      if (!a) return blvd(op, "NOT_FOUND", "Appointment not found");
      const s = a.appointmentServices[0];
      const staffVariant = item(s.serviceId)?.variants.find((x) => x.staff === s.staffId) ?? null;
      if (op === "appointmentRescheduleAvailableTimes") {
        const tz = input.tz ?? ZONE;
        return answer(200, { data: { appointmentRescheduleAvailableTimes: { availableTimes: openOn(s.serviceId, staffVariant?.id ?? null, input.date, tz, undefined, a.id).map((at) => ({ bookableTimeId: timeId(at), startTime: withOffset(at, tz) })) } } });
      }
      if (a.cancelled || typeof input.sendNotification !== "boolean") return blvd(op, "APPOINTMENT_NOT_RESCHEDULABLE", "Appointment cannot be rescheduled");
      const at = timeOf(input.bookableTimeId);
      if (!variantsAt(s.serviceId, staffVariant?.id ?? null, at, undefined, a.id).length) return blvd(op, "APPOINTMENT_RESCHEDULE_TIME_NOT_AVAILABLE", "Time is no longer available");
      Object.assign(a, { startAt: new Date(at).toISOString(), endAt: new Date(at + (Date.parse(a.endAt) - Date.parse(a.startAt))).toISOString() });
      return answer(200, { data: { appointmentReschedule: { appointment: apptOut(a) } } });
    }
    return answer(400, { errors: [{ message: `Cannot query field "${op}" (stand-in)` }] });
  }

  async function handle(u: URL, body: any): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    return u.pathname === "/oauth2/token" ? token(body) : new Response("not found", { status: 404 });
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin !== HOST) throw new TypeError(`The stand-in for Boulevard was asked for another address: ${url.origin}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const api = url.pathname === "/oauth2/token" ? "token" : url.pathname === "/api/2026-06/client" ? "client" : url.pathname === "/api/2026-06/admin" ? "admin" : null;
    if (!api || init.method !== "POST") return new Response("not found", { status: 404 });
    const call: Call = { url: u, api, op: api === "token" ? "token" : rootOf(body?.query ?? ""), variables: body?.variables, body };
    calls.push(call);
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    const run = async () => {
      if (api === "token") return handle(url, body);
      const bearer = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
      const t = bearer ? state.tokens.get(bearer) : undefined;
      // A token is bound to its API (`aud`), and works only while the app stays installed.
      if (!t || t.api !== api || !state.apps.get(CLIENT_ID)?.installedOn.has(t.business)) return answer(401, { errors: [{ message: "Unauthorized" }] });
      return api === "client" ? clientApi(call.op, call.variables) : adminApi(call.op, call.variables);
    };
    if (fault) {
      fault.times--;
      if (fault.lose) {
        // Boulevard did the work, and its answer never arrived.
        await run();
        throw new TypeError("connection reset");
      }
      if (fault.code) return blvd(call.op, fault.code, "refused (stand-in)");
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, { errors: [{ message: "fault" }] });
    }
    return run();
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails before Boulevard sees it). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** The next call that `match` is done by Boulevard, and its answer is lost. */
  const lose = (match: (c: Call) => boolean) => faults.push({ status: 0, times: 1, match, lose: true });
  /** The next call that `match` is refused by Boulevard with a BlvdError `code` (nothing done). */
  const refuse = (code: string, match: (c: Call) => boolean) => faults.push({ status: 200, times: 1, match, code });
  return { fetch, state, calls, fail, lose, refuse };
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

export const FIELDS = { business_id: BUSINESS_ID, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, currency: "USD", booking_url: "https://glow.example/book" };
export const CUSTOMER = { name: "Ana Maria Silva", email: "ana@example.com", phone: "+1 (310) 555-0199", timezone: "America/Los_Angeles", language: "en" };

/** The adapter against a stand-in Boulevard, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; blvd?: ReturnType<typeof fakeBoulevard> } = {}) {
  const time = opts.time ?? clock();
  const blvd = opts.blvd ?? fakeBoulevard({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createBoulevard(e, { store, now: time.now, fetch: blvd.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, blvd, store, time, bizplug, stranger, connect, env: e };
}
