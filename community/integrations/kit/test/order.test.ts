/**
 * order/1 (DRAFT) in the kit: the basket as the contract defines it, signed order offers, one offer one order, and
 * the routes around a small adapter written here (a corner café with a fixed menu).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, createCaller, createKit, createOrderApp, contractOffers, json, loadKitConfig, MemoryKv, payloadOf, placeOnce, readBasket, signJws, readCustomer, readMethod, readOrderExtras, type Conn } from "../src/index.ts";
import { bizplugKey, clock, env, NOW, strangerKey } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const BASKET = { items: [{ item: "espresso", quantity: 2 }, { item: "toast", variant: "toast-large", options: ["ham", "cheese"], quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };

test("a basket: read as asked, options sorted, every field checked by name", () => {
  assert.deepEqual(readBasket(BASKET, NOW), {
    items: [{ item: "espresso", options: [], quantity: 2 }, { item: "toast", variant: "toast-large", options: ["cheese", "ham"], quantity: 1 }],
    fulfilment: { type: "pickup", when: "asap" },
  });
  assert.equal(readBasket({ ...BASKET, fulfilment: { type: "pickup", when: "2027-03-01T13:00:00.000Z" } }, NOW).fulfilment.when, "2027-03-01T13:00:00Z");
  assert.deepEqual(readBasket({ ...BASKET, fulfilment: { type: "delivery", postal_code: " 20121 " } }, NOW).fulfilment, { type: "delivery", when: "asap", postal_code: "20121" });
  const cases: [Record<string, unknown>, string][] = [
    [{ items: [] }, "items must be a list"],
    [{ items: Array.from({ length: 51 }, () => ({ item: "x", quantity: 1 })) }, "more than 50"],
    [{ items: [{ item: "a b", quantity: 1 }] }, "items[0].item"],
    [{ items: [{ item: "x", quantity: 0 }] }, "items[0].quantity"],
    [{ items: [{ item: "x", quantity: 100 }] }, "items[0].quantity"],
    [{ items: [{ item: "x", quantity: 1.5 }] }, "items[0].quantity"],
    [{ items: [{ item: "x", quantity: 1, options: ["a", "a"] }] }, "twice"],
    [{ items: [{ item: "x", quantity: 1, variant: 7 }] }, "items[0].variant"],
    [{ fulfilment: undefined }, "fulfilment is required"],
    [{ fulfilment: { type: "drone" } }, "fulfilment.type"],
    [{ fulfilment: { type: "pickup", when: "tonight" } }, "fulfilment.when"],
    [{ fulfilment: { type: "pickup", when: "2027-03-01T13:00:00+01:00" } }, "fulfilment.when"],
    [{ fulfilment: { type: "pickup", when: "2027-03-01T11:00:00Z" } }, "has passed"],
    [{ fulfilment: { type: "pickup", when: "2027-03-20T11:00:00Z" } }, "14 days"],
    [{ fulfilment: { type: "delivery" } }, "postal_code"],
  ];
  for (const [over, part] of cases) assert.throws(() => readBasket({ ...BASKET, ...over }, NOW), says(part), JSON.stringify(over).slice(0, 80));
});

test("an order's notes, customer and delivery address", () => {
  const basket = readBasket({ ...BASKET, fulfilment: { type: "delivery", postal_code: "20121" } }, NOW);
  const extras = readOrderExtras({ items: [{ note: "very <b>hot</b>\nplease" }, {}], note: "ring twice", fulfilment: { address: { line1: "Via Roma 1", city: "Milano", postal_code: "20121", country: "it" } } }, basket);
  assert.deepEqual(extras, { lineNotes: ["very hot please", ""], note: "ring twice", address: { line1: "Via Roma 1", city: "Milano", postal_code: "20121", country: "IT" } });
  assert.throws(() => readOrderExtras({ fulfilment: { address: { line1: "Via Roma 1", city: "Milano", postal_code: "20122" } } }, basket), says("not the one quoted"));
  assert.throws(() => readOrderExtras({}, basket), says("line1 and city"));
  assert.deepEqual(readCustomer({ customer: { name: " Ana ", email: "ana@example.com", phone: "+39 333 123 4567" } }, { phoneRequired: true }), { name: "Ana", email: "ana@example.com", phone: "+39 333 123 4567" });
  assert.throws(() => readCustomer({ customer: { name: "Ana", email: "ana@example.com" } }, { phoneRequired: true }), says("customer.phone"));
  assert.throws(() => readMethod({ method: "bizplug_checkout" }, ["host_confirms"]), says("does not take orders by bizplug_checkout"));
  assert.throws(() => readMethod({ method: "cash" }, ["host_confirms"]), says("method must be one of"));
});

/** A café with a fixed menu, built only from the kit: what an order/1 adapter needs and no more. */
function cafe(time = clock(), store = new MemoryKv(time.now)) {
  const cfg = loadKitConfig(env(), { id: "cafe-test", tokenPrefix: "caf" });
  const kit = createKit<{ shop: string }>(cfg, { store, now: time.now });
  const offers = contractOffers(kit, "order_offer");
  const prices: Record<string, number> = { espresso: 150, toast: 450, "toast-large": 600, ham: 100, cheese: 50 };
  const placed: string[] = [];
  const handle = createOrderApp(kit, {
    async connect(body) {
      const shop = String((body.fields as Record<string, unknown>)?.shop ?? "");
      if (shop !== "corner") throw new AdapterError("invalid_request", "No such shop.");
      return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), shop }), label: "Corner café" });
    },
    status: async () => json(200, { ok: true, label: "Corner café", items: 2, billing: { state: "free" } }),
    location: async () => json(200, { id: "corner", name: "Corner café", currency: "EUR", timezone: "Europe/Rome", fulfilment: ["pickup"], methods: ["host_confirms"] }),
    menu: async () => json(200, { currency: "EUR", minor_unit: true, categories: [], items: [] }),
    async quote(conn, body) {
      const basket = readBasket(body, kit.now());
      const lines = basket.items.map((l) => ({ ...l, total: ((prices[l.variant ?? l.item] ?? 0) + l.options.reduce((s, o) => s + (prices[o] ?? 0), 0)) * l.quantity }));
      const total = lines.reduce((s, l) => s + l.total, 0);
      return json(200, { state: "quoteable", offer: offers.sign({ ...offers.draft(conn, basket), availability: { available: true }, lines, price: { currency: "EUR", minor_unit: true, exact: true, tax_included: true, total }, ordering: { methods: ["host_confirms"] } }) });
    },
    async order(conn, body) {
      const method = readMethod(body, ["host_confirms"]);
      const { offer, key } = offers.read(conn, body.offer);
      if (!offers.same(offer, readBasket(body, kit.now()))) throw new AdapterError("invalid_request", "The basket is not the one quoted.");
      readCustomer(body);
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        work: async () => {
          placed.push(key);
          return { state: "requested", id: kit.refs.mint(conn, method, [`sale-${placed.length}`]) };
        },
      });
      return json(200, answer);
    },
    async orderState(conn, id) {
      const parts = kit.refs.open(conn, "host_confirms", id);
      if (!parts) throw new AdapterError("not_found", "No such order on this connection.");
      return json(200, { state: "requested", id });
    },
  });
  const bizplug = createCaller({ baseUrl: cfg.baseUrl.toString().replace(/\/$/, ""), listing: cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle, now: time.now });
  const connect = async () => (await bizplug.call("POST", "/v1/connect", { body: { fields: { shop: "corner" } } })).json.connection_token as string;
  return { kit, handle, bizplug, connect, placed, time, cfg };
}

test("order/1 routes: signed on every call, a signed basket quote, one quote makes one order", async () => {
  const c = cafe();
  assert.equal((await c.bizplug.browse("/")).json.contract, "order/1");
  const token = await c.connect();
  assert.equal((await c.bizplug.call("GET", "/v1/menu", { token, signature: false })).status, 401, "a token alone opens nothing");
  assert.equal((await c.bizplug.call("GET", "/v1/location", { token })).json.name, "Corner café");
  const notFound = await c.bizplug.call("GET", "/v1/units", { token });
  assert.deepEqual([notFound.status, notFound.json.error.message], [404, "Not an order/1 call."]);

  const quote = await c.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  assert.equal(quote.json.state, "quoteable");
  const offer = quote.json.offer.offer;
  assert.equal(quote.json.offer.kind, "signed_order_offer");
  assert.deepEqual(payloadOf(quote.json.offer.signature.jws), offer);
  assert.deepEqual([offer.kind, offer.contract, offer.canonical_domain, offer.node_id], ["order_offer", "order/1", "adapter.example", "cafe-test"]);
  assert.equal(offer.price.total, 150 * 2 + 600 + 100 + 50);
  assert.equal(Date.parse(offer.valid_until) - Date.parse(offer.generated_at), 10 * 60_000);

  const customer = { name: "Ana Silva", email: "ana@example.com" };
  const place = (over: Record<string, unknown> = {}) => c.bizplug.call("POST", "/v1/order", { token, body: { method: "host_confirms", offer: quote.json.offer.signature.jws, ...BASKET, customer, ...over } });
  const first = await place();
  assert.equal(first.json.state, "requested");
  assert.deepEqual((await place()).json, first.json, "the same quote placed twice is one order");
  assert.equal(c.placed.length, 1);
  assert.equal((await c.bizplug.call("GET", `/v1/order/${first.json.id}`, { token })).json.state, "requested");

  assert.equal((await place({ items: [{ item: "espresso", quantity: 3 }] })).status, 400, "another basket than the one quoted");
  assert.equal((await place({ method: "bizplug_checkout" })).status, 400);

  // Another connection's token does not place this connection's quote, nor open its order.
  const other = await c.connect();
  const foreign = await c.bizplug.call("POST", "/v1/order", { token: other, body: { method: "host_confirms", offer: quote.json.offer.signature.jws, ...BASKET, customer } });
  assert.match(foreign.json.error.message, /not a quote for this connection/);
  assert.equal((await c.bizplug.call("GET", `/v1/order/${first.json.id}`, { token: other })).status, 404);
});

test("order/1: a forged, altered or expired quote places nothing", async () => {
  const c = cafe();
  const token = await c.connect();
  const quote = await c.bizplug.call("POST", "/v1/quote", { token, body: BASKET });
  const jws: string = quote.json.offer.signature.jws;
  const customer = { name: "Ana Silva", email: "ana@example.com" };
  const place = (offer: string) => c.bizplug.call("POST", "/v1/order", { token, body: { method: "host_confirms", offer, ...BASKET, customer } });

  // Signed by someone else, with the same content.
  const forged = signJws(payloadOf(jws), strangerKey, "adapter");
  assert.match((await place(forged)).json.error.message, /not a quote this adapter signed/);
  // The adapter's own signature over a cheaper total does not hold once the total is changed.
  const [h, , s] = jws.split(".");
  const cheaper = Buffer.from(JSON.stringify({ ...payloadOf(jws), price: { ...payloadOf(jws).price as object, total: 1 } })).toString("base64url");
  assert.match((await place(`${h}.${cheaper}.${s}`)).json.error.message, /not a quote this adapter signed/);
  // A stay/1 offer of the same adapter is not an order offer.
  const stayOffer = c.kit.offers.sign({ ...c.kit.offers.draft(c.kit.tokens.open(token)!, { unit: "x", check_in: "2027-04-01", check_out: "2027-04-02", adults: 1, children: 0, nights: 1, last_night: "2027-04-01" }), availability: { available: true } });
  assert.match((await place(stayOffer.signature.jws)).json.error.message, /not a quote this adapter signed/);

  c.time.advance(10 * 60_000 + 1);
  assert.match((await place(jws)).json.error.message, /expired/);
  assert.equal(c.placed.length, 0);
});

test("placeOnce: of many calls at once for one offer, one places it; a failure that made nothing gives the offer back", async () => {
  const store = new MemoryKv();
  let made = 0;
  const work = async () => {
    made++;
    await new Promise((r) => setTimeout(r, 5));
    return { state: "requested", id: "o1" };
  };
  const answers = await Promise.allSettled(Array.from({ length: 5 }, () => placeOnce(store, { key: "k1", method: "host_confirms", expired: false, work })));
  assert.equal(made, 1);
  assert.ok(answers.every((a) => a.status === "fulfilled" || (a.reason as AdapterError).code === "upstream_unavailable"));
  assert.deepEqual(await placeOnce(store, { key: "k1", method: "host_confirms", expired: true, work }), { state: "requested", id: "o1" }, "a repeat after the offer expired answers the same");

  await assert.rejects(placeOnce(store, { key: "k2", method: "host_confirms", expired: false, work: async () => Promise.reject(new AdapterError("unavailable", "sold out")) }), /sold out/);
  assert.deepEqual(await placeOnce(store, { key: "k2", method: "host_confirms", expired: false, work }), { state: "requested", id: "o1" }, "nothing was made, so the offer could be placed again");
  await assert.rejects(placeOnce(store, { key: "k3", method: "host_confirms", expired: false, work: async () => Promise.reject(new Error("timeout")) }));
  await assert.rejects(placeOnce(store, { key: "k3", method: "host_confirms", expired: false, work }), (e: unknown) => e instanceof AdapterError && e.code === "upstream_unavailable", "unknown outcome: held back for a while");
});

test("order/1: a connection's own offers only (the kit refuses an offer for another connection id)", () => {
  const c = cafe();
  const offers = contractOffers(c.kit, "order_offer");
  const a = { id: "conn-a", shop: "corner" } as Conn<{ shop: string }>;
  const b = { id: "conn-b", shop: "corner" } as Conn<{ shop: string }>;
  const signed = offers.sign({ ...offers.draft(a, { x: 1 }, { keep: { sale: 7 } }), availability: { available: true } });
  assert.deepEqual(offers.read(a, signed.signature.jws).kept, { sale: 7 });
  assert.throws(() => offers.read(b, signed.signature.jws), says("not a quote for this connection"));
  const no = offers.sign({ ...offers.draft(a, { x: 1 }), availability: { available: false } });
  assert.throws(() => offers.read(a, no.signature.jws), says("can be ordered"));
  assert.throws(() => offers.sign({ kind: "verified_stay_offer" }));
  assert.equal(offers.same({ request: { b: 1, a: [1, { d: 2, c: 3 }] } }, { a: [1, { c: 3, d: 2 }], b: 1 }), true);
});
