/**
 * One flow per contract: its read calls, the quote (or estimate, or lookup) asked from what the reads answered, the
 * signed offer, and with `--write` the write call and what follows it. What every contract shares (connecting, the
 * signature, the status, a wrong token, disconnecting) is in conform.ts; how a call or an offer is checked in context.ts.
 */
import { randomBytes } from "node:crypto";
import { zonedToUtc } from "../src/zone.ts";
import { DAY, isObj, isoDay, isoSeconds, type Json, type Run } from "./context.ts";

/** The person every write is made for. Nothing is ever sent to this address by a stand-in; a real system may. */
export const CUSTOMER = { name: "BizPlug Conformance Test", email: "conform-test@example.com", phone: "+32 470 00 00 00" };

export type ContractMeta = {
  /** The write call, and the noun for it in messages. */
  write: string;
  noun: string;
  /** The state of one written thing: `${state}/{id}`. */
  state: string;
  /** The kind of its signed offer; none for track/1. */
  offerKind?: string;
  /** What --write makes, for the line that says it was not called. */
  makes: string;
  flow: (run: Run) => Promise<void>;
};

const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const sum = (rows: Json[], k = "amount") => rows.reduce((t, r) => t + (typeof r?.[k] === "number" ? r[k] : 0), 0);

/** Arithmetic a signed price must add up to: each line, the subtotal, the total. */
function priceProblems(offer: Json, lineTotal: (l: Json) => number | null, o: { extras?: boolean; taxesAdd?: boolean } = {}): { fails: string[]; warns: string[] } {
  const fails: string[] = [];
  const warns: string[] = [];
  const lines = list(offer.lines);
  lines.forEach((l, i) => {
    const want = lineTotal(l);
    if (want !== null && typeof l.total === "number" && l.total !== want) fails.push(`lines[${i}].total is ${l.total}, the rule gives ${want}`);
  });
  const extras = o.extras ? list(offer.extras) : [];
  extras.forEach((x, i) => {
    if ([x.unit_price, x.quantity, x.total].every((n) => typeof n === "number") && x.total !== x.unit_price * x.quantity) fails.push(`extras[${i}].total is ${x.total}, unit_price × quantity is ${x.unit_price * x.quantity}`);
  });
  const p = isObj(offer.price) ? offer.price : null;
  if (!p) return { fails, warns };
  if (p.exact !== true) fails.push("price.exact must be true");
  if (typeof p.subtotal === "number" && lines.length && lines.every((l) => typeof l.total === "number")) {
    const s = sum(lines, "total") + sum(extras, "total");
    if (s !== p.subtotal) warns.push(`price.subtotal is ${p.subtotal}; the lines add up to ${s}`);
  }
  if (typeof p.subtotal === "number" && typeof p.total === "number") {
    const taxes = o.taxesAdd === false ? 0 : sum(list(p.taxes).filter((t) => t.included === false));
    const want = p.subtotal + sum(list(p.charges)) - sum(list(p.discounts)) + taxes;
    if (want !== p.total) fails.push(`price.total is ${p.total}; subtotal + charges − discounts${o.taxesAdd === false ? "" : " + taxes not included"} is ${want}`);
  }
  return { fails, warns };
}

/** "the writes need --write" */
const noWrite = (run: Run, m: ContractMeta) => run.skip(`POST ${m.write}`, `not called: add --write (it makes ${m.makes}; conform then cancels it where the contract allows)`);

/** The answer's state, checked against the contract; its body when there is one to go on with. */
async function ask(run: Run, name: string, path: string, body: Record<string, unknown>): Promise<Json | null> {
  const r = await run.call("POST", path, { body });
  const issues = run.answerIssues(r, "POST", path);
  const usable = !r.error && r.status === 200 && isObj(r.json);
  const j = usable ? r.json : null;
  const extra = j && Array.isArray(j.problems) && j.problems.length ? `: ${j.problems.map((x: Json) => `${x.reason}${x.line !== undefined ? ` (line ${x.line})` : ""}`).join(", ")}` : j?.reason ? `: ${String(j.reason).slice(0, 120)}` : "";
  run.verdict(name, issues, j ? `${String(j.state)}${extra}` : undefined);
  return j;
}

/** An answer that gave no offer: why nothing more is checked. */
function noOffer(run: Run, q: Json, m: ContractMeta, hint: string) {
  if (!q) return run.skip("signed offer", `not checked: the ${m.offerKind ? "quote" : "call"} gave no answer to go on with`);
  run.warn("signed offer", `not checked: the adapter answered ${String(q.state)}${q.reason ? ` (${String(q.reason).slice(0, 120)})` : ""}. ${hint}`);
  if (run.s.write) run.skip(`POST ${m.write}`, "not called: there is no offer to place");
}

// ---------------------------------------------------------------------------------------------------------------
// stay/1

async function stay(run: Run) {
  const m = META["stay/1"];
  const units = list((await run.read("GET /v1/units", "GET", "/v1/units", "/v1/units", { detail: (j) => `${list(j.units).length} units` }))?.units);
  if (!units.length) return run.fail("a unit to quote", "GET /v1/units listed none: nothing can be quoted");
  const unit = units[0];
  const from = Date.parse(`${isoDay(run.s.now())}T00:00:00Z`) + 42 * DAY;
  const cal = await run.read(`GET /v1/calendar (${unit.id}, 14 days)`, "GET", `/v1/calendar?unit=${encodeURIComponent(unit.id)}&from=${isoDay(from)}&to=${isoDay(from + 13 * DAY)}`, "/v1/calendar");
  const days = list(cal?.days);
  if (cal) {
    const p: string[] = [];
    if (cal.unit !== unit.id) p.push(`unit is ${JSON.stringify(cal.unit)}, asked ${unit.id}`);
    if (days.length !== 14) p.push(`${days.length} days for a 14-day range: one entry per day`);
    days.forEach((d, i) => d.date !== isoDay(from + i * DAY) && p.push(`days[${i}].date is ${JSON.stringify(d.date)}, expected ${isoDay(from + i * DAY)} (in order, no gaps)`));
    run.verdict("calendar: one day per date asked, in order", p);
  }
  const long = await run.call("GET", `/v1/calendar?unit=${encodeURIComponent(unit.id)}&from=${isoDay(from)}&to=${isoDay(from + 62 * DAY)}`);
  run.errorShape("GET /v1/calendar refuses 63 days (400)", long, 400, "invalid_request", "/v1/calendar");

  // The first run of open days long enough for the shortest stay, else two nights six weeks ahead.
  let dates: { check_in: string; check_out: string } | null = null;
  for (let i = 0; i < days.length && !dates; i++) {
    const n = Math.max(2, Number.isInteger(days[i].min_nights) ? days[i].min_nights : 1);
    if (i + n <= days.length && days.slice(i, i + n).every((d) => d.available === true)) dates = { check_in: days[i].date, check_out: isoDay(Date.parse(`${days[i].date}T00:00:00Z`) + n * DAY) };
  }
  dates ??= { check_in: isoDay(from), check_out: isoDay(from + 2 * DAY) };
  const asked = { unit: unit.id, ...dates, adults: Math.max(1, Math.min(2, Number(unit.max_guests) || 2)), children: 0 };
  const q = await ask(run, `POST /v1/quote (${unit.id}, ${asked.check_in} to ${asked.check_out})`, "/v1/quote", asked);
  const nf = await run.call("POST", "/v1/quote", { body: { ...asked, unit: "conform-unknown-unit" } });
  run.errorShape("an unknown unit answers 404 not_found", nf, 404, "not_found", "/v1/quote", "POST");
  if (!q || !["quoteable", "unavailable"].includes(q.state)) return noOffer(run, q, m, "Free dates in the calendar six weeks ahead are quoted; check the unit's calendar.");
  if (q.state === "unknown" && q.offer !== undefined) run.fail("an unknown answer carries no offer", "state is unknown but an offer is present");
  const signed = run.checkOffer(q.offer, { kind: "verified_stay_offer", asked: { ...asked, guests: asked.adults + asked.children }, available: q.state === "quoteable" });
  if (!signed || q.state !== "quoteable") {
    if (run.s.write) run.skip(`POST ${m.write}`, "not called: the stay is not quoteable");
    return;
  }
  const o = signed.offer;
  const pp: string[] = [];
  const price = isObj(o.price) ? o.price : null;
  if (!price) pp.push("price is missing");
  else {
    if (typeof price.currency !== "string" || !/^[A-Z]{3}$/.test(price.currency)) pp.push("price.currency must be a three-letter code");
    if (!Number.isInteger(price.agent_total) || price.agent_total < 0) pp.push("price.agent_total must be a whole number of minor units");
    if (price.minor_unit !== true && price.minor_unit !== false) pp.push("price.minor_unit must be true or false");
    if (price.exact !== true) pp.push("price.exact must be true");
  }
  run.verdict("offer: price", pp, price ? `${price.agent_total} ${price.currency} (minor units)` : undefined);
  if (!isObj(o.rules) || price?.breakdown === undefined) run.warn("offer: recommended fields", `${price?.breakdown === undefined ? "price.breakdown (night by night) " : ""}${!isObj(o.rules) ? "rules (check-in time, refunds) " : ""}not given: the card shows less`);
  const checkout = Array.isArray(o.booking?.checkout) ? (o.booking.checkout as string[]) : [];
  const bp: string[] = [];
  if (!checkout.length) bp.push("booking.checkout must name at least one method");
  for (const c of checkout) if (!["partner_link", "bizplug_checkout", "host_confirms"].includes(c)) bp.push(`booking.checkout "${c}" is not a method`);
  if (checkout.includes("partner_link")) {
    const lp = run.linkProblem(o.booking?.direct_booking_url, "booking.direct_booking_url");
    if (lp) bp.push(lp);
  }
  run.verdict("offer: booking", bp, checkout.join(", "));

  if (!run.s.write) return noWrite(run, m);
  const method = run.pickMethod(checkout, ["bizplug_checkout", "host_confirms", "partner_link"]);
  if (!method) return run.skip(`POST ${m.write}`, "not called: the offer allows no method");
  await run.place({
    noun: m.noun,
    path: m.write,
    method,
    body: { method, offer: signed.jws, ...asked, guest: { name: CUSTOMER.name, email: CUSTOMER.email } },
    states: { bizplug_checkout: "held", host_confirms: "requested", partner_link: "redirect" },
    statePath: (id) => `/v1/book/${id}`,
    stateTemplate: "/v1/book/{id}",
    cancel: method === "bizplug_checkout" ? ["released"] : null,
    repeatMust: false,
    offer: true,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// order/1

/** Up to three times the business is open, from its hours, for a quote that answered `closed` or `too_soon`. */
function openTimes(loc: Json, now: number): string[] {
  const tz = typeof loc?.timezone === "string" ? loc.timezone : "UTC";
  const lead = (Number.isInteger(loc?.lead_minutes) ? loc.lead_minutes : 0) + 30;
  const out: string[] = [];
  const wd = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  for (let d = 0; d < 8 && out.length < 3; d++) {
    const date = isoDay(now + d * DAY);
    for (const h of list(loc?.hours)) {
      if (h.day !== wd[new Date(`${date}T00:00:00Z`).getUTCDay()] || typeof h.open !== "string" || typeof h.close !== "string") continue;
      const [oh, om] = h.open.split(":").map(Number);
      const [ch, cm] = h.close.split(":").map(Number);
      const at = Math.ceil((oh * 60 + om + 15) / 15) * 15;
      if (at >= ch * 60 + cm) continue;
      let t: number;
      try {
        t = zonedToUtc(date, at, tz);
      } catch {
        continue;
      }
      if (t > now + lead * 60_000 && t < now + 13 * DAY) out.push(isoSeconds(t));
      if (out.length >= 3) break;
    }
  }
  return out;
}

async function order(run: Run) {
  const m = META["order/1"];
  const loc = await run.read("GET /v1/location", "GET", "/v1/location", "/v1/location", { detail: (j) => `${j.name}, ${j.timezone}, ${list(j.hours).length} opening periods` });
  const menu = await run.read("GET /v1/menu", "GET", "/v1/menu", "/v1/menu", { detail: (j) => `${list(j.items).length} items in ${list(j.categories).length} categories${j.truncated ? ", truncated" : ""}` });
  const items = list(menu?.items);
  const word = String(items[0]?.name ?? "").split(/\s+/).find((w) => w.length >= 3);
  if (word) await run.read(`GET /v1/menu?q=${word}`, "GET", `/v1/menu?q=${encodeURIComponent(word.slice(0, 40))}`, "/v1/menu", { detail: (j) => `${list(j.items).length} items (an adapter may ignore q)` });

  let line: Record<string, unknown> | null = null;
  for (const it of items) {
    if (it.available === false || (typeof it.stock === "number" && it.stock < 1)) continue;
    const variants = list(it.variants).filter((v) => v.available !== false && v.price !== null && !(typeof v.stock === "number" && v.stock < 1));
    const needsVariant = it.variant_required === true || it.price === null || it.price === undefined;
    if (needsVariant && !variants.length) continue;
    const options = list(it.option_groups).flatMap((g) => (Number(g.min) > 0 ? list(g.options).slice(0, Number(g.min)).map((o) => o.id) : []));
    line = { item: it.id, ...(needsVariant ? { variant: variants[0].id } : {}), ...(options.length ? { options } : {}), quantity: 1 };
    break;
  }
  if (!line) return run.fail("an item to quote", "the menu has no available item with a price: nothing can be quoted");
  const takes = Array.isArray(loc?.fulfilment) ? loc.fulfilment : ["pickup"];
  const fulfilment: Record<string, unknown> = takes.includes("pickup") || !takes.includes("delivery") ? { type: "pickup", when: "asap" } : { type: "delivery", when: "asap", postal_code: String(loc?.address?.postal_code ?? "") };
  let basket = { items: [line], fulfilment };
  let q = await ask(run, `POST /v1/quote (item ${line.item}${line.variant ? `, variant ${line.variant}` : ""}, ${fulfilment.type} asap)`, "/v1/quote", basket);
  if (q?.state === "unavailable" && list(q.problems).some((p) => ["closed", "too_soon"].includes(p.reason))) {
    for (const when of openTimes(loc, run.s.now())) {
      basket = { items: [line], fulfilment: { ...fulfilment, when } };
      q = await ask(run, `POST /v1/quote (${fulfilment.type} at ${when}, when the business is open)`, "/v1/quote", basket);
      if (q?.state !== "unavailable") break;
    }
  }
  if (q?.state !== "quoteable") return noOffer(run, q, m, "conform quotes the first available item; connect with hours that are open now, or try later.");
  const signed = run.checkOffer(q.offer, { kind: "order_offer", asked: basket, available: true, contractField: true });
  if (!signed) return;
  run.verdict("offer: lines and total add up", priceProblems(signed.offer, (l) => (typeof l.unit_price === "number" && typeof l.quantity === "number" ? l.unit_price * l.quantity : null)), `${signed.offer.price?.total} ${signed.offer.price?.currency}`);
  if (!run.s.write) return noWrite(run, m);
  const method = run.pickMethod(signed.offer.ordering?.methods, ["host_confirms", "bizplug_checkout", "partner_link"]);
  if (!method) return run.skip(`POST ${m.write}`, "not called: the offer allows no method");
  await run.place({
    noun: m.noun,
    path: m.write,
    method,
    body: { method, offer: signed.jws, ...basket, customer: CUSTOMER },
    states: { host_confirms: "requested", bizplug_checkout: "held", partner_link: "redirect" },
    statePath: (id) => `/v1/order/${id}`,
    stateTemplate: "/v1/order/{id}",
    cancel: method === "bizplug_checkout" ? ["released"] : ["cancelled"],
    repeatMust: true,
    offer: true,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// table/1

async function table(run: Run) {
  const m = META["table/1"];
  await run.read("GET /v1/location", "GET", "/v1/location", "/v1/location", { detail: (j) => `${j.name}, ${j.timezone}` });
  const party = 2;
  let open: Json = null;
  for (let d = 2; d <= 9 && !open; d++) {
    const date = isoDay(run.s.now() + d * DAY);
    const path = `/v1/availability?date=${date}&party=${party}`;
    const av = d === 2 ? await run.read(`GET /v1/availability (${date}, ${party} people)`, "GET", path, "/v1/availability", { detail: (j) => `${list(j.slots).filter((s) => s.available).length} of ${list(j.slots).length} times open` }) : (await run.call("GET", path)).json;
    open = list(av?.slots).find((s) => s.available === true) ?? null;
  }
  if (!open) return run.warn("an open time to quote", "no open time for 2 people in the coming week: nothing to quote");
  const asked = { slot: open.slot, party };
  const q = await ask(run, `POST /v1/quote (${open.slot}, ${party} people)`, "/v1/quote", asked);
  if (q?.state !== "available") return noOffer(run, q, m, "an open time from /v1/availability was asked.");
  const signed = run.checkOffer(q.offer, { kind: "table_offer", asked, available: true, contractField: true });
  if (!signed) return;
  if (!run.s.write) return noWrite(run, m);
  const method = run.pickMethod(signed.offer.reservation?.methods, ["host_confirms", "instant"]);
  if (!method) return run.skip(`POST ${m.write}`, "not called: the offer names no method (reservation.methods)");
  await run.place({
    noun: m.noun,
    path: m.write,
    method,
    body: { method, offer: signed.jws, ...asked, customer: CUSTOMER },
    states: { host_confirms: "requested", instant: "confirmed" },
    statePath: (id) => `/v1/reservation/${id}`,
    stateTemplate: "/v1/reservation/{id}",
    cancel: ["cancelled"],
    repeatMust: true,
    offer: true,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// appt/1

async function appt(run: Run) {
  const m = META["appt/1"];
  await run.read("GET /v1/location", "GET", "/v1/location", "/v1/location", { detail: (j) => `${j.name}, ${j.timezone}, books by ${(j.methods ?? []).join("/")}` });
  const services = list((await run.read("GET /v1/services", "GET", "/v1/services", "/v1/services", { detail: (j) => `${list(j.services).length} services` }))?.services);
  const staff = await run.call("GET", "/v1/staff");
  if (staff.status === 404) run.skip("GET /v1/staff", "404: no capability staff (optional)");
  else run.verdict("GET /v1/staff", run.answerIssues(staff, "GET", "/v1/staff"), isObj(staff.json) ? `${list(staff.json.staff).length} people` : undefined);

  const rank = (s: Json) => (Array.isArray(s.methods) ? (s.methods.includes("instant") ? 0 : s.methods.includes("host_confirms") ? 1 : 2) : 3);
  const bookable = services.filter((s) => s.bookable_online === true).sort((a, b) => rank(a) - rank(b));
  if (!bookable.length) return run.fail("a service to quote", "no service is bookable_online: nothing can be quoted");
  const from = isoDay(run.s.now() + 2 * DAY);
  const to = isoDay(run.s.now() + 8 * DAY);
  let service: Json = null;
  let slots: Json[] = [];
  for (const [i, s] of bookable.slice(0, 3).entries()) {
    const path = `/v1/availability?service=${encodeURIComponent(s.id)}&from=${from}&to=${to}`;
    const av = i === 0 ? await run.read(`GET /v1/availability (${s.id}, ${from} to ${to})`, "GET", path, "/v1/availability", { detail: (j) => `${list(j.slots).length} open times${j.more ? ", more" : ""}` }) : (await run.call("GET", path)).json;
    slots = list(av?.slots);
    if (slots.length) {
      service = s;
      break;
    }
  }
  if (!service) return run.warn("an open time to quote", `no open time in ${from} to ${to}: nothing to quote`);
  const asked = { service: service.id, start: slots[0].start };
  const q = await ask(run, `POST /v1/quote (${service.id}, ${slots[0].start})`, "/v1/quote", asked);
  const nf = await run.call("POST", "/v1/quote", { body: { ...asked, service: "conform-unknown-service" } });
  run.errorShape("an unknown service answers 404 not_found", nf, 404, "not_found", "/v1/quote", "POST");
  if (q?.state !== "available") return noOffer(run, q, m, "an open time from /v1/availability was asked.");
  const signed = run.checkOffer(q.offer, { kind: "appt_offer", asked, available: true, contractField: true });
  if (!signed) return;
  if (!run.s.write) return noWrite(run, m);
  const method = run.pickMethod(signed.offer.booking?.methods, ["instant", "host_confirms", "partner_link"]);
  if (!method) return run.skip(`POST ${m.write}`, "not called: the offer names no method (booking.methods)");
  await run.place({
    noun: m.noun,
    path: m.write,
    method,
    body: { method, offer: signed.jws, ...asked, ...(method === "partner_link" ? {} : { customer: CUSTOMER }) },
    states: { instant: "confirmed", host_confirms: "requested", partner_link: "redirect" },
    statePath: (id) => `/v1/appointment/${id}`,
    stateTemplate: "/v1/appointment/{id}",
    cancel: ["cancelled"],
    repeatMust: true,
    offer: true,
    // Moved to the next open time before it is cancelled, when the adapter can reschedule.
    then: async (id) => {
      // A time that does not overlap the appointment just made, else any other.
      const next = slots.find((s) => typeof slots[0].end === "string" && Date.parse(s.start) >= Date.parse(slots[0].end)) ?? slots.find((s) => s.start !== asked.start);
      if (!next) return run.skip("POST /v1/appointment/{id}/reschedule", "not checked: only one open time to move to"), id;
      const ask2 = { service: service.id, start: next.start };
      const q2 = (await run.call("POST", "/v1/quote", { body: ask2 })).json;
      if (q2?.state !== "available" || typeof q2.offer?.signature?.jws !== "string") return run.skip("POST /v1/appointment/{id}/reschedule", `not checked: the next time was not offered (${String(q2?.state)})`), id;
      const r = await run.call("POST", `/v1/appointment/${encodeURIComponent(id)}/reschedule`, { body: { offer: q2.offer.signature.jws, ...ask2 }, write: true });
      if (r.status === 404 && r.json?.error?.code === "not_found" && /call/i.test(String(r.json?.error?.message))) return run.skip("POST /v1/appointment/{id}/reschedule", "404: no capability reschedule (optional)"), id;
      const ri = run.answerIssues(r, "POST", "/v1/appointment/{id}/reschedule", [200], true);
      const a = isObj(r.json) ? r.json : null;
      if (a && !ri.fails.length) {
        if (!["confirmed", "requested"].includes(a.state)) ri.fails.push(`state is ${JSON.stringify(a.state)}, expected confirmed or requested`);
        if (typeof a.id === "string" && a.id !== id && a.previous_id !== id) ri.fails.push(`a new id ${a.id} without previous_id ${id}`);
      }
      run.verdict("POST /v1/appointment/{id}/reschedule", ri, a ? `${String(a.state)} at ${String(a.start)}${a.id !== id ? ", a new id" : ""}` : undefined);
      return a && typeof a.id === "string" ? a.id : id;
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// quote/1

/** A sample answer to one of the business's questions. */
function answer(q: Json): unknown {
  if (q.type === "number") return 1;
  if (q.type === "boolean") return true;
  if (q.type === "choice") return Array.isArray(q.options) && q.options.length ? q.options[0] : "yes";
  return "Conformance test";
}

async function quote(run: Run) {
  const m = META["quote/1"];
  const loc = await run.read("GET /v1/location", "GET", "/v1/location", "/v1/location", { detail: (j) => `${j.name}, ${j.currency}, ${j.timezone}` });
  const services = list((await run.read("GET /v1/services", "GET", "/v1/services", "/v1/services", { detail: (j) => `${list(j.services).length} services` }))?.services).filter((s) => s.available !== false);
  const priced = services.find((s) => s.price?.model !== "on_request" && s.visit_required !== true) ?? services[0];
  if (!priced) return run.fail("a service to estimate", "no available service: nothing can be estimated");
  const quantity = Math.max(1, Number.isInteger(priced.price?.min_quantity) ? priced.price.min_quantity : 1);
  const answers = Object.fromEntries(list(priced.questions).filter((q) => q.required === true).map((q) => [q.id, answer(q)]));
  const area = isObj(loc?.service_area) ? loc.service_area : {};
  const code = (Array.isArray(area.postal_codes) ? area.postal_codes.find((c: unknown) => typeof c === "string") : undefined) ?? loc?.address?.postal_code;
  const postal = typeof code === "string" ? code.replace(/\*$/, "").padEnd(Math.max(code.length - 1, 5), "0") : undefined;
  const country = (Array.isArray(area.countries) ? area.countries[0] : undefined) ?? loc?.address?.country;
  const estimate: Record<string, unknown> = { items: [{ service: priced.id, quantity }], ...(Object.keys(answers).length ? { answers } : {}), ...(postal ? { postal_code: postal } : {}), ...(typeof country === "string" ? { country } : {}) };
  const q = await ask(run, `POST /v1/estimate (${priced.id} × ${quantity}${postal ? `, ${postal}` : ""})`, "/v1/estimate", estimate);
  if (!q || !["estimate", "needs_visit"].includes(q.state)) return noOffer(run, q, m, "conform asks for the first priced service, in the service area the location gives.");
  const signed = run.checkOffer(q.offer, { kind: "quote_offer", asked: estimate, available: true, contractField: true });
  if (!signed) return;
  const e = signed.offer.estimate;
  run.must("offer: an estimate, never binding", isObj(e) && e.binding === false && e.state === q.state, `estimate must be { state: "${q.state}", binding: false }, is ${JSON.stringify(e)}`);
  if (q.state === "estimate")
    run.verdict(
      "offer: lines and total add up",
      priceProblems(signed.offer, (l) => (typeof l.unit_price === "number" && typeof l.quantity === "number" ? l.unit_price * l.quantity + sum(list(l.add_ons), "price") : null), { taxesAdd: false }),
      `${signed.offer.price?.basis === "from" ? "from " : ""}${signed.offer.price?.total} ${signed.offer.price?.currency}`,
    );
  if (!run.s.write) return noWrite(run, m);
  const address = { line1: "1 Conformance Street", city: String(loc?.address?.city ?? "Testville"), ...(postal ? { postal_code: postal } : {}), ...(typeof country === "string" ? { country } : {}) };
  await run.place({
    noun: m.noun,
    path: m.write,
    method: "host_confirms",
    body: { method: "host_confirms", offer: signed.jws, ...estimate, customer: CUSTOMER, address, description: "A conformance test request: please ignore." },
    states: { host_confirms: "requested" },
    statePath: (id) => `/v1/request/${id}`,
    stateTemplate: "/v1/request/{id}",
    cancel: ["cancelled"],
    cancelOptional: true,
    repeatMust: true,
    offer: true,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// activity/1

async function activity(run: Run) {
  const m = META["activity/1"];
  await run.read("GET /v1/location", "GET", "/v1/location", "/v1/location", { detail: (j) => `${j.name}, ${j.timezone}, ${j.currency}` });
  const products = list((await run.read("GET /v1/products", "GET", "/v1/products", "/v1/products", { detail: (j) => `${list(j.products).length} products` }))?.products);
  const from = isoDay(run.s.now() + 2 * DAY);
  const to = isoDay(run.s.now() + 9 * DAY);
  let product: Json = null;
  let slot: Json = null;
  for (const [i, p] of products.filter((x) => list(x.ticket_categories).some((c) => c.price !== null)).slice(0, 3).entries()) {
    const path = `/v1/availability?product=${encodeURIComponent(p.id)}&from=${from}&to=${to}`;
    const av = i === 0 ? await run.read(`GET /v1/availability (${p.id}, ${from} to ${to})`, "GET", path, "/v1/availability", { detail: (j) => `${list(j.slots).filter((s) => s.available).length} of ${list(j.slots).length} open` }) : (await run.call("GET", path)).json;
    slot = list(av?.slots).find((s) => s.available === true && (s.remaining === undefined || s.remaining === null || s.remaining >= Math.max(1, Number(p.min_tickets) || 1))) ?? null;
    if (slot) {
      product = p;
      break;
    }
  }
  if (!product) return run.warn("an open time to quote", products.length ? `nothing open from ${from} to ${to}: nothing to quote` : "no products: nothing to quote");
  const category = list(product.ticket_categories).find((c) => c.price !== null);
  const asked = { product: product.id, date: slot.date, ...(product.timed !== false && slot.start ? { start: slot.start } : {}), tickets: [{ category: category.id, quantity: Math.max(1, Number(product.min_tickets) || 1) }] };
  const q = await ask(run, `POST /v1/quote (${product.id}, ${slot.date}${slot.start ? ` ${slot.start}` : ""})`, "/v1/quote", asked);
  if (q?.state !== "quoteable") return noOffer(run, q, m, "an open time from /v1/availability was asked.");
  const signed = run.checkOffer(q.offer, { kind: "activity_offer", asked, available: true, contractField: true });
  if (!signed) return;
  run.verdict("offer: lines and total add up", priceProblems(signed.offer, (l) => (typeof l.unit_price === "number" && typeof l.quantity === "number" ? l.unit_price * l.quantity : null), { extras: true }), `${signed.offer.price?.total} ${signed.offer.price?.currency}`);
  const methods = signed.offer.booking?.methods;
  if (Array.isArray(methods) && methods.includes("partner_link")) {
    const lp = run.linkProblem(signed.offer.booking?.direct_booking_url, "booking.direct_booking_url");
    run.verdict("offer: booking link", lp ? [lp] : []);
  }
  if (!run.s.write) return noWrite(run, m);
  const method = run.pickMethod(methods, ["host_confirms", "instant", "partner_link"]);
  if (!method) return run.skip(`POST ${m.write}`, "not called: the offer names no method (booking.methods)");
  await run.place({
    noun: m.noun,
    path: m.write,
    method,
    body: { method, offer: signed.jws, ...asked, customer: CUSTOMER },
    states: { host_confirms: "requested", instant: "confirmed", partner_link: "redirect" },
    statePath: (id) => `/v1/book/${id}`,
    stateTemplate: "/v1/book/{id}",
    cancel: ["cancelled"],
    repeatMust: true,
    offer: true,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// rental/1

async function rental(run: Run) {
  const m = META["rental/1"];
  await run.read("GET /v1/locations", "GET", "/v1/locations", "/v1/locations", { detail: (j) => `${list(j.locations).length} locations` });
  const resources = list((await run.read("GET /v1/resources", "GET", "/v1/resources", "/v1/resources", { detail: (j) => `${list(j.resources).length} resources` }))?.resources);
  const r = resources.find((x) => x.available !== false && list(x.rates).some((rate) => typeof rate.price === "number")) ?? resources.find((x) => x.available !== false);
  if (!r) return run.fail("a resource to quote", "no available resource: nothing can be quoted");
  const spans = Array.isArray(r.spans) ? r.spans : ["hours"];
  const min = Number.isInteger(r.min_minutes) ? r.min_minutes : 60;
  const step = Number.isInteger(r.step_minutes) && r.step_minutes > 0 ? r.step_minutes : 60;
  const minutes = spans.includes("hours") ? Math.ceil(Math.max(min, 120) / step) * step : Math.ceil(Math.max(min, 1440) / 1440) * 1440;
  const day = new Date(run.s.now() + 3 * DAY);
  day.setUTCHours(9, 0, 0, 0);
  let start = isoSeconds(day.getTime());
  let end = isoSeconds(day.getTime() + minutes * 60_000);
  const windowEnd = isoSeconds(day.getTime() + Math.max(minutes, 8 * 60) * 60_000);
  const av = await run.read(`GET /v1/availability (${r.id}, ${start} to ${windowEnd})`, "GET", `/v1/availability?start=${start}&end=${windowEnd}&resource=${encodeURIComponent(r.id)}`, "/v1/availability", { detail: (j) => list(j.results).map((x) => `${x.resource}: ${x.available ? "free" : `not free (${x.reason})`}`).join(", ") });
  const res = list(av?.results).find((x) => x.resource === r.id);
  const free = list(res?.free).find((w) => Date.parse(w.end) - Date.parse(w.start) >= minutes * 60_000);
  if (res && res.available !== true && free) {
    start = isoSeconds(Date.parse(free.start));
    end = isoSeconds(Date.parse(free.start) + minutes * 60_000);
  }
  const asked = { resource: r.id, start, end, quantity: 1 };
  const q = await ask(run, `POST /v1/quote (${r.id}, ${start} to ${end})`, "/v1/quote", asked);
  if (q?.state !== "quoteable") return noOffer(run, q, m, "conform asks for the first resource with a price, three days ahead.");
  const signed = run.checkOffer(q.offer, { kind: "rental_offer", asked, available: true, contractField: true });
  if (!signed) return;
  run.verdict(
    "offer: lines and total add up",
    priceProblems(signed.offer, (l) => (typeof l.unit_price === "number" && typeof l.quantity === "number" && typeof l.units === "number" ? l.unit_price * l.units * l.quantity : null)),
    `${signed.offer.price?.total} ${signed.offer.price?.currency}${signed.offer.taxes_added ? " plus taxes" : ""}`,
  );
  if (!run.s.write) return noWrite(run, m);
  const method = run.pickMethod(signed.offer.booking?.methods, ["host_confirms", "instant", "partner_link"]);
  if (!method) return run.skip(`POST ${m.write}`, "not called: the offer names no method (booking.methods)");
  await run.place({
    noun: m.noun,
    path: m.write,
    method,
    body: { method, offer: signed.jws, ...asked, customer: CUSTOMER },
    states: { host_confirms: "requested", instant: "confirmed", partner_link: "redirect" },
    statePath: (id) => `/v1/book/${id}`,
    stateTemplate: "/v1/book/{id}",
    cancel: ["cancelled"],
    repeatMust: true,
    offer: true,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// track/1

const SAMPLE_VERIFIER: Record<string, string> = { email: "conform-test@example.com", postal_code: "0000", last_name: "Conformance" };

async function track(run: Run) {
  const m = META["track/1"];
  const org = await run.read("GET /v1/organization", "GET", "/v1/organization", "/v1/organization", { detail: (j) => `${j.name}; ${list(j.levels).length} levels, ${list(j.request_kinds).length} request kinds` });
  if (org?.directory === false) {
    const d = await run.call("GET", "/v1/directory");
    run.errorShape("GET /v1/directory answers 404 (the organization publishes none)", d, 404, "not_found", "/v1/directory");
  } else await run.read("GET /v1/directory", "GET", "/v1/directory", "/v1/directory", { detail: (j) => `${j.total} listings, page ${j.page} of ${j.pages}` });
  if (org?.events === false) run.skip("GET /v1/events", "the organization says it publishes no events");
  const events = org?.events === false ? undefined : await run.read("GET /v1/events", "GET", "/v1/events", "/v1/events", { detail: (j) => `${list(j.events).length} events` });

  const verifier = (Array.isArray(org?.lookup?.verifiers) ? org.lookup.verifiers : ["email"]).find((v: string) => v in SAMPLE_VERIFIER) ?? "email";
  const lk = await run.read("POST /v1/lookup (an unknown reference)", "POST", "/v1/lookup", "/v1/lookup", { body: { reference: "CONFORM-0000", verifier: { [verifier]: SAMPLE_VERIFIER[verifier] } }, detail: (j) => `found ${j.found}` });
  if (lk) run.must("an unknown reference answers found: false, with a message", lk.found === false && typeof lk.message === "string" && Object.keys(lk).length === 2, `answered ${JSON.stringify(lk).slice(0, 160)}: a lookup that does not match says only { found: false, message } (track/1 §2.4)`);

  if (!run.s.write) return noWrite(run, m);
  const kinds = list(org?.request_kinds);
  const kind = kinds.find((k) => k.needs_level !== true) ?? kinds[0];
  if (!kind) return run.skip(`POST ${m.write}`, "not called: /v1/organization names no request_kinds");
  const level = kind.needs_level === true ? list(org?.levels).find((l) => l.open_to_applications !== false) : undefined;
  if (kind.needs_level === true && !level) return run.skip(`POST ${m.write}`, `not called: ${kind.id} needs a level and none is open to applications`);
  // A kind that needs a reference names where it comes from: `reference_from: "events"` is the id of one of
  // GET /v1/events' events whose registration is open (track/1 §3).
  let reference: string | undefined;
  if (kind.needs_reference === true) {
    if (kind.reference_from !== "events") return run.skip(`POST ${m.write}`, `not called: ${kind.id} needs a reference and names no reference_from the runner can fill`);
    reference = list(events?.events).find((e) => e.registration_open === true && typeof e.id === "string")?.id;
    if (!reference) return run.skip(`POST ${m.write}`, `not called: ${kind.id} needs one of /v1/events' events and none has registration open`);
  }
  const body = {
    request_id: `conform_${randomBytes(9).toString("base64url")}`,
    method: "host_confirms",
    kind: kind.id,
    ...(level ? { level: level.id } : {}),
    topic: "Conformance test",
    message: "A conformance test request from kit/bin/conform.ts: please ignore.",
    customer: CUSTOMER,
    ...(reference ? { reference } : {}),
  };
  await run.place({
    noun: m.noun,
    path: m.write,
    method: "host_confirms",
    body,
    states: { host_confirms: "received" },
    statePath: (id) => `/v1/request/${id}`,
    stateTemplate: "/v1/request/{id}",
    cancel: ["withdrawn"],
    repeatMust: true,
    offer: false,
  });
}

export const META: Record<string, ContractMeta> = {
  "stay/1": { write: "/v1/book", noun: "booking", state: "/v1/book", offerKind: "verified_stay_offer", makes: "a real hold or booking request; a hold is released again", flow: stay },
  "order/1": { write: "/v1/order", noun: "order", state: "/v1/order", offerKind: "order_offer", makes: "a real order", flow: order },
  "table/1": { write: "/v1/reservation", noun: "reservation", state: "/v1/reservation", offerKind: "table_offer", makes: "a real reservation request", flow: table },
  "appt/1": { write: "/v1/appointment", noun: "appointment", state: "/v1/appointment", offerKind: "appt_offer", makes: "a real appointment", flow: appt },
  "quote/1": { write: "/v1/request", noun: "request", state: "/v1/request", offerKind: "quote_offer", makes: "a real job request", flow: quote },
  "activity/1": { write: "/v1/book", noun: "booking", state: "/v1/book", offerKind: "activity_offer", makes: "a real booking", flow: activity },
  "rental/1": { write: "/v1/book", noun: "booking", state: "/v1/book", offerKind: "rental_offer", makes: "a real booking", flow: rental },
  "track/1": { write: "/v1/request", noun: "request", state: "/v1/request", makes: "a real request the organization sees", flow: track },
};

