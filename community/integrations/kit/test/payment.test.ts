/** payment/1 (DRAFT) in the kit: one checkout per order, a signed receipt that is paid only for what was asked, refunds once each, and the contract's files. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AdapterError, createCaller, MemoryKv, readCheckout, readRefund, receiptState, verifyJws, type Kit } from "../src/index.ts";
import { Till, tillAdapter } from "../example/payment.ts";
import { bizplugKey, clock, env } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const ORDER = { order_ref: "bpord_0001abcd", amount_minor: 4500, currency: "USD", mode: "test", description: "Two flat whites <b>to go</b>", return_url: "https://www.bizplug.ai/pay/bpord_0001abcd" };

function setup() {
  const time = clock();
  const till = new Till();
  let kit!: Kit<{ key: string; mode: "test" | "live" }>;
  const made = tillAdapter({ till, made: (k) => (kit = k) }).create(env({ REQUIRE_SIGNED_READS: "off" }), { store: new MemoryKv(time.now), now: time.now });
  const b = createCaller({ baseUrl: "https://adapter.example", listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now, contract: "payment/1" });
  const connect = async (key = "demo-test-key") => (await b.call("POST", "/v1/connect", { body: { fields: { key } } })).json.connection_token as string;
  const ref = (url: string) => url.split("/pay/")[1];
  return { time, till, kit, made, b, connect, ref };
}

test("a checkout request and a refund are read strictly", () => {
  assert.equal(readCheckout(ORDER).description, "Two flat whites to go");
  for (const [over, part] of [[{ order_ref: "x" }, "order_ref"], [{ amount_minor: 0 }, "amount_minor"], [{ amount_minor: 4.5 }, "amount_minor"], [{ currency: "usd" }, "currency"], [{ currency: "HUF" }, "currency"], [{ mode: "prod" }, "mode"], [{ description: " " }, "description"], [{ return_url: "http://www.bizplug.ai/x" }, "return_url"], [{ return_url: "javascript:alert(1)" }, "return_url"]] as [Record<string, unknown>, string][])
    assert.throws(() => readCheckout({ ...ORDER, ...over }), says(part), JSON.stringify(over));
  assert.equal(readCheckout({ ...ORDER, return_url: "http://localhost:3000/pay/x" }, true).return_url, "http://localhost:3000/pay/x");
  assert.deepEqual(readRefund({ refund_id: "bpref_0001" }), { refund_id: "bpref_0001" });
  assert.throws(() => readRefund({ refund_id: "bpref_0001", amount_minor: -1 }), says("amount_minor"));
  assert.throws(() => readRefund({}), says("refund_id"));
});

test("receiptState: paid only for the checkout's own amount, currency and mode", () => {
  const c = { reference: "r", order_ref: "o", amount_minor: 4500, currency: "USD", mode: "test" as const };
  const paid = { state: "paid" as const, amount_minor: 4500, currency: "USD", mode: "test" as const };
  assert.equal(receiptState(c, paid).state, "paid");
  assert.equal(receiptState(c, { ...paid, amount_minor: 45 }).state, "mismatch");
  assert.equal(receiptState(c, { ...paid, currency: "EUR" }).state, "mismatch");
  assert.equal(receiptState(c, { ...paid, mode: "live" }).state, "mismatch", "a test checkout is never paid by a live payment, nor the other way round");
  assert.equal(receiptState(c, { state: "paid", mode: "test" }).state, "mismatch", "paid with no amount said");
  assert.deepEqual(receiptState(c, { ...paid, refunded_minor: 1000 }), { state: "partly_refunded", refunded_minor: 1000 });
  assert.deepEqual(receiptState(c, { ...paid, refunded_minor: 9999 }), { state: "refunded", refunded_minor: 4500 });
  assert.equal(receiptState(c, { state: "open", mode: "test" }).state, "open");
});

test("one order, one checkout; the receipt is signed and turns paid only when the payment system says so", async () => {
  const s = setup();
  const token = await s.connect();
  const first = await s.b.call("POST", "/v1/checkout", { token, body: ORDER });
  assert.equal(first.status, 200);
  assert.equal(first.json.state, "open");
  assert.match(first.json.url, /^https:\/\/adapter\.example\/pay\/till_/);
  const again = await s.b.call("POST", "/v1/checkout", { token, body: ORDER });
  assert.equal(again.json.id, first.json.id);
  assert.equal(s.till.sessions.size, 1);
  const other = await s.b.call("POST", "/v1/checkout", { token, body: { ...ORDER, amount_minor: 1 } });
  assert.equal(other.status, 400, "the same order for another amount");
  assert.match(other.json.error.message, /already has a checkout/);
  assert.equal(s.till.sessions.size, 1);

  const open = (await s.b.call("GET", `/v1/checkout/${first.json.id}`, { token })).json;
  assert.equal(open.receipt.state, "open");
  assert.equal(open.receipt.paid_at, undefined);
  assert.ok(s.till.pay(s.ref(first.json.url), s.time.now()));
  const paid = (await s.b.call("GET", `/v1/checkout/${first.json.id}`, { token })).json;
  assert.deepEqual({ ...paid.receipt, checked_at: 0, paid_at: 0, checkout_id: 0 }, { kind: "payment_receipt", contract: "payment/1", node_id: "payment-example", checkout_id: 0, order_ref: ORDER.order_ref, amount_minor: 4500, currency: "USD", mode: "test", state: "paid", refunded_minor: 0, paid_at: 0, checked_at: 0 });
  const v = verifyJws(paid.signature.jws, { keys: [s.made.cfg.publicKey] });
  assert.ok(v.ok && v.payload.state === "paid" && v.payload.order_ref === ORDER.order_ref);
  assert.ok(!JSON.stringify(paid).includes("demo-test-key"));
});

test("a payment of another amount is a mismatch, never paid; a page that closed is expired", async () => {
  const s = setup();
  const token = await s.connect();
  const c = (await s.b.call("POST", "/v1/checkout", { token, body: ORDER })).json;
  s.till.pay(s.ref(c.url), s.time.now(), 45);
  assert.equal((await s.b.call("GET", `/v1/checkout/${c.id}`, { token })).json.receipt.state, "mismatch");
  const d = (await s.b.call("POST", "/v1/checkout", { token, body: { ...ORDER, order_ref: "bpord_0002abcd" } })).json;
  s.time.advance(31 * 60_000);
  assert.equal((await s.b.call("GET", `/v1/checkout/${d.id}`, { token })).json.receipt.state, "expired");
  assert.equal(s.till.pay(s.ref(d.url), s.time.now()), false);
});

test("a checkout id opens only for its own connection, and cannot be changed", async () => {
  const s = setup();
  const token = await s.connect();
  const elsewhere = await s.connect();
  const c = (await s.b.call("POST", "/v1/checkout", { token, body: ORDER })).json;
  assert.equal((await s.b.call("GET", `/v1/checkout/${c.id}`, { token: elsewhere })).status, 404);
  const raw = Buffer.from(c.id, "base64url");
  const forged = Buffer.from(raw.toString("latin1").replace("4500", "0045"), "latin1").toString("base64url");
  assert.notEqual(forged, c.id);
  assert.equal((await s.b.call("GET", `/v1/checkout/${forged}`, { token })).status, 404);
  // A test connection never opens a live checkout.
  assert.equal((await s.b.call("POST", "/v1/checkout", { token, body: { ...ORDER, order_ref: "bpord_0003abcd", mode: "live" } })).status, 400);
  const live = await s.connect("demo-live-key");
  assert.equal((await s.b.call("POST", "/v1/checkout", { token: live, body: { ...ORDER, mode: "live" } })).json.mode, "live");
  assert.equal((await s.b.call("POST", "/v1/connect", { body: { fields: { key: "nope" } } })).status, 400);
});

test("refunds: only of a paid checkout, never more than what is left, once per refund id", async () => {
  const s = setup();
  const token = await s.connect();
  const c = (await s.b.call("POST", "/v1/checkout", { token, body: ORDER })).json;
  const refund = (body: Record<string, unknown>) => s.b.call("POST", `/v1/checkout/${c.id}/refund`, { token, body });
  assert.equal((await refund({ refund_id: "bpref_0001" })).status, 409, "not paid yet");
  s.till.pay(s.ref(c.url), s.time.now());
  assert.equal((await refund({ refund_id: "bpref_0001", amount_minor: 5000 })).status, 400);
  const part = await refund({ refund_id: "bpref_0001", amount_minor: 1000 });
  assert.deepEqual([part.json.receipt.state, part.json.receipt.refunded_minor], ["partly_refunded", 1000]);
  const repeat = await refund({ refund_id: "bpref_0001", amount_minor: 1000 });
  assert.equal(repeat.json.receipt.refunded_minor, 1000, "the same refund id refunds once");
  assert.equal((await refund({ refund_id: "bpref_0001", amount_minor: 2000 })).status, 400, "the same id for another amount");
  const rest = await refund({ refund_id: "bpref_0002" });
  assert.deepEqual([rest.json.receipt.state, rest.json.receipt.refunded_minor], ["refunded", 4500]);
  assert.ok(verifyJws(rest.json.signature.jws, { keys: [s.made.cfg.publicKey] }).ok);
  assert.equal((await refund({ refund_id: "bpref_0003" })).status, 409, "nothing is left");
});

test("payment/1 routes: every call signed; the stand-in page pays only on a developer's machine", async () => {
  const s = setup();
  const token = await s.connect();
  assert.equal((await s.b.call("GET", "/v1/status", { token })).json.label, "Till (test)");
  assert.equal((await s.b.call("GET", "/v1/status", { token, signature: false })).status, 401);
  assert.equal((await s.b.call("POST", "/v1/checkout", { token, signature: false, body: ORDER })).status, 401);
  assert.equal((await s.b.call("GET", "/v1/menu", { token })).json.error.message, "Not a payment/1 call.");
  const c = (await s.b.call("POST", "/v1/checkout", { token, body: ORDER })).json;
  const path = new URL(c.url).pathname;
  assert.match((await s.b.browse(`${path}?pay=1`)).text, /stand-in payment page/, "not local: the page pays nothing");
  assert.equal((await s.b.call("GET", `/v1/checkout/${c.id}`, { token })).json.receipt.state, "open");
});

test("payment-1: a DRAFT OpenAPI file whose every reference resolves and whose paths are the kit's routes, named on its page", () => {
  const read = (name: string) => readFileSync(new URL(`../contracts/${name}`, import.meta.url), "utf8");
  const routes = ["/v1/connect", "/v1/connect/token", "/v1/status", "/v1/checkout", "/v1/checkout/{id}", "/v1/checkout/{id}/refund"];
  const spec = JSON.parse(read("payment-1.openapi.json"));
  assert.equal(spec.openapi, "3.1.0");
  assert.match(spec.info.title, /\(DRAFT\)$/);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...routes].sort());
  for (const r of new Set(JSON.stringify(spec).match(/"#\/components\/[a-zA-Z]+\/[A-Za-z]+"/g) ?? [])) {
    const [, , kind, k] = JSON.parse(r).split("/");
    assert.ok(spec.components[kind]?.[k], `${r} resolves`);
  }
  const page = read("payment-1.md");
  assert.match(page, /DRAFT/);
  for (const route of routes) assert.ok(page.includes(route), `payment-1.md names ${route}`);
  for (const state of spec.components.schemas.Receipt.properties.state.enum) assert.ok(page.includes(`\`${state}\``), `payment-1.md names ${state}`);
});
