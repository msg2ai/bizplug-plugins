/** Products and availability from Bókun's OCTO answers: mapping, money in minor units, start times in the business's time zone, places left. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { cancellation, minorOf, splitKey, toSlot } from "../src/mapping.ts";
import { clock, DUBAI_TOKEN, instance } from "./helpers.ts";

type Slot = { date: string; start?: string; local_time?: string; available: boolean; reason?: string; remaining: number | null; prices?: { category: string; price: number }[] };

test("products: one per product and option, plain text, https photos, ticket categories in minor units, cancellation, meeting point", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/products", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.currency, r.json.minor_unit, r.json.prices_include_tax], ["EUR", true, true]);
  assert.deepEqual(r.json.products.map((p: { id: string; title: string }) => [p.id, p.title]), [["1201:DEFAULT", "Capri boat tour"], ["1400:STD", "Amalfi paper museum - Standard entry"], ["1400:GUIDED", "Amalfi paper museum - Guided visit"]], "the USD charter is left out: one currency per connection");
  assert.deepEqual(r.json.products[0], {
    id: "1201:DEFAULT",
    title: "Capri boat tour",
    description: "A day around Capri by gozzo boat.",
    image_urls: ["https://images.bokun.example/capri.jpg"],
    duration_minutes: 480,
    timed: true,
    meeting_point: { name: "Amalfi harbour, Molo Pennello", address: "Molo Pennello, 84011 Amalfi, IT", latitude: 40.6333, longitude: 14.6029 },
    ticket_categories: [{ id: "adult", name: "Adult", min_age: 18, max_age: 99, price: 9500 }, { id: "child", name: "Child", min_age: 4, max_age: 17, price: 5000 }],
    min_tickets: 1,
    max_tickets: 12,
    cancellation: { summary: "24 hours", refund_schedule: [{ hours_before_start: 24, refund_percent: 100 }] },
  });
  const museum = r.json.products[1];
  assert.equal(museum.timed, false, "OPENING_HOURS: a day ticket");
  assert.deepEqual(museum.ticket_categories.map((c: { name: string; price: number }) => [c.name, c.price]), [["Adult", 700], ["Student", 450]], "a unit with no title is named by its type");
  assert.deepEqual(museum.cancellation, { summary: "Not refundable: this booking cannot be cancelled for a refund.", refund_schedule: [] }, "Bókun's 9999 days: never");
});

test("money: OCTO's integers passed on only when their precision is the currency's", () => {
  assert.equal(minorOf({ retail: 9500, currency: "EUR", currencyPrecision: 2 }, "EUR"), 9500);
  assert.equal(minorOf({ retail: 9500, currency: "EUR", currencyPrecision: 3 }, "EUR"), null, "another precision: not this currency's minor unit");
  assert.equal(minorOf({ retail: 95.5, currency: "EUR", currencyPrecision: 2 }, "EUR"), null, "not an integer");
  assert.equal(minorOf({ retail: 9500, currency: "USD", currencyPrecision: 2 }, "EUR"), null, "another currency");
  assert.equal(minorOf({ retail: 12500, currency: "KWD", currencyPrecision: 3 }, "KWD"), 12500);
  assert.equal(minorOf({ retail: 1500, currency: "JPY", currencyPrecision: 0 }, "JPY"), 1500);
  assert.equal(minorOf({ retail: 1500, currency: "HUF", currencyPrecision: 2 }, "HUF"), null, "a currency whose digits differ between runtimes");
  assert.deepEqual(splitKey("1201:DEFAULT"), { productId: "1201", optionId: "DEFAULT" });
  assert.equal(splitKey("1201"), null);
  assert.deepEqual(cancellation({ id: "x", cancellationCutoffAmount: 90, cancellationCutoffUnit: "minute" }), { summary: "Free cancellation up to 2 hours before the start.", refund_schedule: [{ hours_before_start: 2, refund_percent: 100 }] });
  assert.equal(cancellation({ id: "x" }), null);
});

test("availability: OCTO's local start times read in UTC, also across the spring clock change; places left; prices per start", async () => {
  const t = instance();
  const token = await t.connect();
  const r = await t.bizplug.call("GET", "/v1/availability?product=1201:DEFAULT&from=2027-03-05&to=2027-03-06", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.product, r.json.timezone, r.json.currency], ["1201:DEFAULT", "Europe/Rome", "EUR"]);
  assert.deepEqual(r.json.slots.map((s: Slot) => [s.date, s.local_time, s.start, s.available, s.reason ?? null, s.remaining]), [
    ["2027-03-05", "09:30", "2027-03-05T08:30:00Z", true, null, 12],
    ["2027-03-05", "14:00", "2027-03-05T13:00:00Z", false, "sold_out", 0],
    ["2027-03-06", "09:30", "2027-03-06T08:30:00Z", true, null, 2],
    ["2027-03-06", "14:00", "2027-03-06T13:00:00Z", true, null, 12],
  ]);
  assert.deepEqual(r.json.slots[0].prices, [{ category: "adult", price: 9500 }, { category: "child", price: 5000 }]);
  assert.ok(!JSON.stringify(r.json).includes("+01:00"), "OCTO's availability ids stay inside the adapter");
  // Rome moves to summer time in the night of 27 to 28 March 2027: 09:30 is 08:30 UTC before, 07:30 after.
  const dst = await t.bizplug.call("GET", "/v1/availability?product=1201:DEFAULT&from=2027-03-27&to=2027-03-28", { token });
  assert.deepEqual(dst.json.slots.filter((s: Slot) => s.local_time === "09:30").map((s: Slot) => s.start), ["2027-03-27T08:30:00Z", "2027-03-28T07:30:00Z"]);
  const august = await t.bizplug.call("GET", "/v1/availability?product=1201:DEFAULT&from=2027-08-10", { token });
  assert.deepEqual(august.json.slots[0].prices, [{ category: "adult", price: 11400 }, { category: "child", price: 6000 }], "a season's price: per start, not the product's from-price");
});

test("availability: Dubai's start times in Asia/Dubai, a day product, a closed day, a passed cut-off; refusals", async () => {
  const time = clock(Date.parse("2027-03-05T10:00:00Z")); // 14:00 in Dubai, 11:00 in Rome
  const d = instance({ time });
  const token = await d.connect({ octo_token: DUBAI_TOKEN });
  const safari = await d.bizplug.call("GET", "/v1/availability?product=77:DEFAULT&from=2027-03-05&to=2027-03-06", { token });
  assert.equal(safari.json.timezone, "Asia/Dubai");
  assert.deepEqual(safari.json.slots.map((s: Slot) => [s.local_time, s.start, s.available, s.reason ?? null]), [["15:30", "2027-03-05T11:30:00Z", false, "too_soon"], ["15:30", "2027-03-06T11:30:00Z", true, null]], "Bókun's cut-off (2 hours before) has passed for today's");
  const t = instance({ time });
  const rome = await t.connect();
  const museum = await t.bizplug.call("GET", "/v1/availability?product=1400:STD&from=2027-03-07&to=2027-03-08", { token: rome });
  assert.deepEqual(museum.json.slots, [
    { date: "2027-03-07", available: true, remaining: 50, prices: [{ category: "adult", price: 700 }, { category: "student", price: 450 }] },
    { date: "2027-03-08", available: false, reason: "closed", remaining: 0, prices: [{ category: "adult", price: 700 }, { category: "student", price: 450 }] },
  ], "a day product has no start; Mondays closed");
  assert.equal((await t.bizplug.call("GET", "/v1/availability?product=9999:X&from=2027-03-07", { token: rome })).status, 404);
  assert.equal((await t.bizplug.call("GET", "/v1/availability?product=1201:DEFAULT&from=2027-03-01&to=2027-04-15", { token: rome })).status, 400, "more than 31 days");
  assert.equal((await t.bizplug.call("GET", "/v1/availability?product=1201:DEFAULT&from=2027-03-01", { token: rome, signature: false })).status, 401);
});

test("a slot: OCTO's form or nothing", () => {
  const p = { id: "1", availabilityType: "START_TIME" as const };
  assert.equal(toSlot({ id: "a", localDateTimeStart: "2027-03-05 09:30", available: true, status: "AVAILABLE" }, p, "EUR", 0), null);
  assert.deepEqual(toSlot({ id: "a", localDateTimeStart: "2027-03-05T09:30:00-05:00", available: true, status: "FREESALE", vacancies: 3 }, p, "EUR", 0), { date: "2027-03-05", start: "2027-03-05T14:30:00Z", local_time: "09:30", available: true, remaining: null, availabilityId: "a" }, "freesale: no limit");
});
