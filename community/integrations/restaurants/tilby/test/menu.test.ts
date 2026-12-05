/** The menu as order/1 shows it, and a basket priced from it in minor units, VAT included, never rounded. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf } from "../../../kit/src/index.ts";
import { parseHours, isOpen, toUtc, local } from "../src/time.ts";
import { instance } from "./helpers.ts";

test("menu: items on sale with their price list's price in minor units, photos, allergens and options", async () => {
  const a = instance("orders");
  const token = await a.connect();
  const r = await a.bizplug.call("GET", "/v1/menu", { token });
  assert.equal(r.status, 200);
  const m = r.json;
  assert.deepEqual([m.currency, m.minor_unit, m.prices_include_tax], ["EUR", true, true]);
  assert.deepEqual(m.categories, [{ id: "1", name: "Pizze", image_url: "https://mediastore.tilby.example/cat/pizze.jpg" }, { id: "2", name: "Bevande" }]);
  assert.deepEqual(m.items.map((i: { id: string }) => i.id), ["101", "102", "103", "104", "202", "201", "206"], "by category, then Tilby's own order; deleted, not on sale and hidden-category items left out");
  const marg = m.items[0];
  assert.deepEqual(marg, {
    id: "101",
    name: "Margherita",
    description: "Pomodoro, mozzarella, basilico.",
    category_ids: ["1"],
    price: 800,
    tax_rate: 10,
    image_urls: ["https://mediastore.tilby.example/items/101.jpg"],
    allergens: ["Glutine", "Latte"],
    available: true,
    option_groups: [
      { id: "50", name: "Impasto", min: 0, max: 1, options: [{ id: "50.501", name: "Classico", price: 0, default: true }, { id: "50.502", name: "Integrale", price: 100, default: false }] },
      { id: "60", name: "Aggiunte", min: 0, max: 1, options: [{ id: "60.601", name: "Bufala", price: 200, default: false }, { id: "60.602", name: "Senza formaggio", price: -100, default: false }] },
    ],
  });
  const byId = (id: string) => m.items.find((i: { id: string }) => i.id === id);
  assert.equal(byId("102").option_groups.find((g: { id: string }) => g.id === "61").min, 1, "a required variation is a required choice");
  assert.equal(byId("102").option_groups.find((g: { id: string }) => g.id === "62").options[0].price, 475, "50 % of 9.50 is exactly 4.75");
  assert.equal(byId("103").option_groups.find((g: { id: string }) => g.id === "63"), undefined, "15 % of 10.33 is not a whole cent: the value is left out, never a rounded price (and its group with it)");
  assert.equal(byId("103").available, true, "an optional choice lost: the item is still ordered without it");
  assert.deepEqual([byId("104").available, byId("104").option_groups.some((g: { id: string }) => g.id === "64"), "unpriced" in byId("104")], [false, false, false], "a required choice with no exact price left: not orderable, and nothing internal shown");
  for (const i of m.items) for (const g of i.option_groups) for (const o of g.options) assert.ok(Number.isInteger(o.price), `${i.id} ${o.id}: an option's price is always an exact integer`);
  assert.equal(byId("202").price, null, "sold by weight: no exact price");
  assert.equal(byId("206").price, null, "3.333 is not an amount in cents");
  assert.deepEqual(byId("201").image_urls, ["https://mediastore.tilby.example/acqua.jpg"]);
  assert.equal(byId("201").tax_rate, 22);
  assert.equal(byId("201").allergens, undefined, "no allergens entered: none claimed");

  // Another price list: its own price and department.
  const two = instance("orders", { tilby: a.tilby });
  const t2 = await two.connect({ price_list: "2" });
  assert.equal((await two.bizplug.call("GET", "/v1/menu", { token: t2 })).json.items[0].price, 750);
});

const BASKET = {
  items: [{ item: "101", options: ["60.601", "50.502"], quantity: 2 }, { item: "201", quantity: 1 }],
  fulfilment: { type: "pickup", when: "asap" },
};

test("quote: priced line by line in minor units, VAT included and shown per rate, signed for 10 minutes", async () => {
  const a = instance("orders");
  const token = await a.connect();
  const r = await a.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(r.json.state, "quoteable", r.text);
  const offer = r.json.offer.offer;
  assert.deepEqual(payloadOf(r.json.offer.signature.jws), offer);
  assert.deepEqual(offer.lines, [
    { item: "101", name: "Margherita", options: [{ id: "50.502", name: "Integrale", price: 100 }, { id: "60.601", name: "Bufala", price: 200 }], quantity: 2, unit_price: 1100, total: 2200, tax_rate: 10 },
    { item: "201", name: "Acqua naturale", options: [], quantity: 1, unit_price: 150, total: 150, tax_rate: 22 },
  ]);
  assert.deepEqual(offer.price, {
    currency: "EUR", minor_unit: true, exact: true, tax_included: true, subtotal: 2350, charges: [], discounts: [],
    taxes: [{ label: "IVA 10%", rate: 10, amount: 200, included: true }, { label: "IVA 22%", rate: 22, amount: 27, included: true }],
    total: 2350,
  });
  assert.deepEqual(offer.request.items[0].options, ["50.502", "60.601"], "options sorted: the request is signed as normalised");
  assert.deepEqual(offer.fulfilment, { type: "pickup", when: "asap", ready_at: "2027-03-01T12:20:00Z" });
  assert.deepEqual(offer.ordering, { methods: ["host_confirms"], payment: "at_restaurant" });
  assert.equal(Date.parse(offer.valid_until) - Date.parse(offer.generated_at), 10 * 60_000);
  assert.deepEqual([offer.canonical_domain, offer.node_id, offer.contract], ["adapters.example", "tilby", "order/1"]);
  // The key set the offer is checked against.
  const jwks = await a.bizplug.browse("/.well-known/jwks.json");
  assert.equal(jwks.json.keys[0].kid, JSON.parse(Buffer.from(r.json.offer.signature.jws.split(".")[0], "base64url").toString()).kid);
});

test("quote: what cannot be ordered as asked says why, line by line, and signs nothing", async () => {
  const a = instance("orders");
  const token = await a.connect();
  const quote = (items: unknown[], fulfilment: unknown = { type: "pickup", when: "asap" }) => a.bizplug.call("POST", "/v1/quote", { token, body: { items, fulfilment } });
  const cases: [unknown[], string][] = [
    [[{ item: "999", quantity: 1 }], "unknown_item"],
    [[{ item: "204", quantity: 1 }], "unknown_item"],
    [[{ item: "102", quantity: 1 }], "options_required"],
    [[{ item: "102", options: ["61.611", "61.612"], quantity: 1 }], "too_many_options"],
    [[{ item: "101", options: ["61.611"], quantity: 1 }], "unknown_option"],
    [[{ item: "101", variant: "101.2", quantity: 1 }], "unknown_option"],
    [[{ item: "103", options: ["63.631"], quantity: 1 }], "unknown_option"],
    [[{ item: "104", quantity: 1 }], "no_price"],
    [[{ item: "104", options: ["64.641"], quantity: 1 }], "no_price"],
    [[{ item: "202", quantity: 1 }], "no_price"],
    [[{ item: "206", quantity: 1 }], "no_price"],
  ];
  for (const [items, reason] of cases) {
    const r = await quote(items);
    assert.deepEqual([r.json.state, r.json.problems?.[0]?.reason, r.json.offer], ["unavailable", reason, undefined], JSON.stringify(items));
  }
  assert.equal((await quote([{ item: "102", options: ["61.612", "62.621"], quantity: 1 }])).json.offer.offer.price.total, 950 + 475);
  // Times: the lead time, the pickup hours (mon-sat 12:00-14:30 19:00-23:00, Rome), and pickup only.
  const at = async (when: string) => (await quote([{ item: "201", quantity: 1 }], { type: "pickup", when })).json;
  assert.equal((await at("2027-03-01T12:10:00Z")).problems[0].reason, "too_soon");
  assert.equal((await at("2027-03-01T13:30:00Z")).problems[0].reason, "closed", "14:30 in Rome: closed");
  assert.equal((await at("2027-03-01T18:30:00Z")).state, "quoteable", "19:30 in Rome");
  assert.equal((await at("2027-03-07T18:30:00Z")).problems[0].reason, "closed", "a Sunday");
  assert.equal((await quote([{ item: "201", quantity: 1 }], { type: "delivery", postal_code: "20121" })).json.problems[0].reason, "fulfilment_not_offered");
  assert.equal((await quote([{ item: "201", quantity: 100 }])).status, 400, "a quantity the contract does not allow");
});

test("time: local hours in the restaurant's zone, across the change to summer time", () => {
  assert.equal(toUtc("2027-03-27", 19 * 60, "Europe/Rome"), Date.parse("2027-03-27T18:00:00Z"));
  assert.equal(toUtc("2027-03-28", 19 * 60, "Europe/Rome"), Date.parse("2027-03-28T17:00:00Z"));
  assert.deepEqual(local(Date.parse("2027-03-28T17:00:00Z"), "Europe/Rome"), { date: "2027-03-28", minutes: 19 * 60, seconds: 0, day: "sun" });
  const h = parseHours("mon-fri 12:00-14:30 19:00-23:00; sun 18:00-24:00")!;
  assert.deepEqual(h.mon, [[720, 870], [1140, 1380]]);
  assert.deepEqual(h.sun, [[1080, 1440]]);
  assert.equal(h.sat, undefined);
  assert.equal(isOpen(h, Date.parse("2027-03-01T11:30:00Z"), "Europe/Rome"), true);
  assert.equal(isOpen(h, Date.parse("2027-03-06T11:30:00Z"), "Europe/Rome"), false);
  for (const bad of ["", "lunch", "mon 12-14", "fri-mon 12:00-14:00", "mon 14:00-12:00", "mon"]) assert.equal(parseHours(bad), null, bad);
});
