/** Quotes and bookings on Checkfront: its own total for exactly this rental, signed; one offer one booking; state and cancel. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { CUSTOMER, KEY, SECRET, API, fakeCheckfront, makeApp, clock } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** Two city bikes for two days from Wednesday 10 March 2027, 10:00 in Amsterdam. */
const BIKES = { resource: "11", start: "2027-03-10T09:00:00Z", end: "2027-03-12T09:00:00Z", quantity: 2 };
/** The meeting room from 10:00 to 12:00. */
const ROOM = { resource: "13", start: "2027-03-10T09:00:00Z", end: "2027-03-10T11:00:00Z" };

async function quoteFor(app: App, token: string, rental: Record<string, unknown> = BIKES) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: rental });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method = "host_confirms") => ({ method, offer: jws, ...rental, customer: CUSTOMER, note: "Arriving by train." });
  return { answer: r.json, offer: r.json.offer?.offer, jws, body };
}

test("quote: Checkfront's session total for exactly these days, tax included shown, signed, at most 15 minutes, the session closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { answer, offer, jws } = await quoteFor(app, token);
  assert.equal(answer.state, "quoteable");
  assert.deepEqual(payloadOf(jws), offer);
  assert.deepEqual([offer.kind, offer.contract, offer.node_id], ["rental_offer", "rental/1", "checkfront"]);
  assert.ok(Date.parse(offer.valid_until) - Date.parse(offer.generated_at) <= 15 * 60_000);
  assert.deepEqual(offer.request, { ...BIKES, extras: [] });
  assert.deepEqual(offer.lines, [{ kind: "rental", id: "11", label: "City bike, 2 days", quantity: 2, total: 6000 }]);
  assert.deepEqual(offer.price, { currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 6000, charges: [], discounts: [], taxes: [{ label: "Tax included", amount: 1041, included: true }], total: 6000 });
  assert.deepEqual(offer.rental, { resource: { id: "11", name: "City bike", type: "equipment" }, timezone: "Europe/Amsterdam", local_start: "2027-03-10T10:00", local_end: "2027-03-12T10:00", location: { id: "main", name: "Velo & Co" }, return_location: { id: "main", name: "Velo & Co" } });
  assert.deepEqual(offer.booking, { methods: ["host_confirms"], payment: "with_business" });
  const rated = app.system.to("/item/11").at(-1)!;
  assert.deepEqual([rated.query.get("start_date"), rated.query.get("end_date"), rated.query.get("param[qty]")], ["20270310", "20270311", "2"]);
  assert.equal(app.system.to("/booking/session/end").length, 1);
  assert.ok([...app.system.sessions.values()].every((s) => !s.open), "nothing held in Checkfront by a quote");
});

test("quote: an hourly item with tax added on top; the total is subtotal plus tax", async () => {
  const app = makeApp();
  const token = await app.connect();
  const { offer } = await quoteFor(app, token, ROOM);
  assert.deepEqual(offer.lines, [{ kind: "rental", id: "13", label: "Meeting room, 2 hours", quantity: 1, total: 5000 }]);
  assert.deepEqual([offer.price.subtotal, offer.price.taxes, offer.price.total], [5000, [{ label: "Tax", amount: 1050, included: false }], 6050]);
  const rated = app.system.to("/item/13").at(-1)!;
  assert.deepEqual([rated.query.get("start_time"), rated.query.get("end_time")], ["10:00", "12:00"]);
});

test("quote: what cannot be rented as asked is unavailable or unknown, with the reason; nothing invented", async () => {
  const app = makeApp();
  const token = await app.connect();
  const ask = async (over: Record<string, unknown>) => (await quoteFor(app, token, { ...BIKES, ...over })).answer;
  assert.equal((await ask({ resource: "14" })).reason, "unknown_resource", "nightly items are not offered");
  assert.equal((await ask({ extras: [{ id: "16", quantity: 1 }] })).reason, "unknown_extra");
  assert.equal((await ask({ return_location: "elsewhere" })).reason, "one_way_not_offered");
  assert.equal((await ask({ start: "2027-03-01T12:30:00Z", end: "2027-03-02T12:30:00Z" })).reason, "too_soon");
  assert.equal((await ask({ quantity: 11 })).reason, "booked");
  assert.equal((await ask({ ...ROOM, end: "2027-03-10T10:30:00Z", quantity: 1 })).reason, "too_short");
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...BIKES, location: "elsewhere" } })).status, 400);
  // A price Checkfront writes with more decimals than the currency has is not rounded: no quote.
  const odd = makeApp({ system: fakeCheckfront({ on: (c) => (c.path === "/booking/session" ? new Response(JSON.stringify({ request: { status: "OK" }, booking: { session: { id: "s1", sub_total: "60.005", tax_total: "0.00", tax_inc_total: "0.00", discount: "0.00", total: "60.005", item: { "1": { item_id: 11, rate: { item_total: "60.005", qty: 2 } } } } } }), { status: 200 }) : undefined) }) });
  const t = await odd.connect();
  const u = (await quoteFor(odd, t)).answer;
  assert.equal(u.state, "unknown");
});

test("book: one offer makes one booking in Checkfront, with the customer's form fields; its state; cancel is idempotent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body() });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.state, "requested");
  const again = await app.bizplug.call("POST", "/v1/book", { token, body: q.body() });
  assert.deepEqual(again.json, first.json);
  assert.equal(app.system.bookings.size, 1);
  const made = [...app.system.bookings.values()][0];
  assert.deepEqual([made.status_id, made.customer_name, made.customer_email, made.customer_phone, made.note, made.qty], ["PEND", CUSTOMER.name, CUSTOMER.email, CUSTOMER.phone, "Arriving by train.\nBooked through BizPlug.", 2]);
  const create = app.system.to("/booking/create")[0];
  assert.ok(create.form.get("session_id"));
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("instant") })).status, 400, "only host_confirms");
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: { ...q.body(), quantity: 3 } })).status, 400, "not the rental quoted");

  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json, { id: first.json.id, state: "requested" });
  made.status_id = "HOLD";
  assert.equal((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json.state, "confirmed");
  for (let i = 0; i < 2; i++) assert.deepEqual((await app.bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).json, { state: "cancelled" });
  assert.equal(made.status_id, "STOP");
  assert.equal(app.system.to("/update").length, 1);
  assert.equal((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json.state, "cancelled");
  assert.equal((await app.bizplug.call("GET", `/v1/book/${first.json.id.slice(0, -3)}AAA`, { token })).status, 404);
});

test("book: taken since the quote, or a price changed, is 409 and nothing is made; a started rental cannot be cancelled", async () => {
  const app = makeApp();
  const token = await app.connect();
  const a = await quoteFor(app, token, ROOM);
  const b = await quoteFor(app, token, ROOM);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: a.body() })).json.state, "requested");
  const taken = await app.bizplug.call("POST", "/v1/book", { token, body: { ...b.body(), customer: { name: "Bo", email: "bo@example.com" } } });
  assert.deepEqual([taken.status, taken.json.error.code], [409, "unavailable"]);
  assert.equal(app.system.bookings.size, 1);

  const c = await quoteFor(app, token, BIKES);
  app.system.prices.set(11, 1600);
  const dearer = await app.bizplug.call("POST", "/v1/book", { token, body: c.body() });
  assert.deepEqual([dearer.status, dearer.json.error.code], [409, "unavailable"]);
  assert.ok([...app.system.sessions.values()].every((s) => !s.open), "the session opened to check is closed");

  const room = [...app.system.bookings.values()][0];
  const id = (await app.bizplug.call("POST", "/v1/book", { token, body: a.body() })).json.id;
  app.time.advance(9 * 86_400_000);
  assert.ok(room.start_date * 1000 <= app.time.now());
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${id}`, { token })).status, 409);
});

test("book: a booking whose answer was lost is found with booking/index, not made twice", async () => {
  const time = clock();
  let lose = true;
  const system = fakeCheckfront({
    now: time.now,
    on: async (c) => {
      if (c.path === "/booking/create" && lose) {
        lose = false;
        await system.fetch(`${API}/booking/create`, { method: "POST", headers: { authorization: `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}` }, body: c.form.toString() });
        return new Response("", { status: 502 });
      }
      return undefined;
    },
  });
  const app = makeApp({ system, time });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body() })).status, 503);
  app.time.advance(3 * 60_000);
  const retry = await app.bizplug.call("POST", "/v1/book", { token, body: q.body() });
  assert.equal(retry.json.state, "requested", retry.text);
  assert.equal(system.bookings.size, 1);
  const look = system.to("/booking/index").at(-1)!;
  assert.deepEqual([look.query.get("customer_email"), look.query.get("item_id")], [CUSTOMER.email, "11"]);
  assert.match(look.query.get("created_date")!, /^>\d+$/);
});
