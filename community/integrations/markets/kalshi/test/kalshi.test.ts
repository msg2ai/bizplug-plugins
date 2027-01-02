import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MARKET_CATEGORIES } from "../../../kit/src/index.ts";
import { CATEGORIES, addressed, categoryOf, marketOf } from "../src/app.ts";
import { NOW, event, makeApp, market, series } from "./helpers.ts";

test("every call needs BizPlug's signature, and there is nothing to connect or to send", async () => {
  const { bizplug, get } = makeApp();
  assert.equal((await bizplug.call("GET", "/v1/status", { signature: false })).status, 401);
  assert.equal((await bizplug.call("GET", "/v1/markets?q=fed", { signature: false })).status, 401);
  const s = await get("/v1/status");
  assert.deepEqual([s.status, s.json], [200, { ok: true, label: "Kalshi", billing: { state: "free" } }]);
  for (const [m, p] of [["POST", "/v1/connect"], ["POST", "/v1/markets"], ["POST", "/v1/order"], ["GET", "/v1/orders"]] as const) assert.equal((await bizplug.call(m, p, m === "POST" ? { body: {} } : {})).status, 404, `${m} ${p}`);
});

test("search by words finds open markets, by what people call them", async () => {
  const { search } = makeApp();
  assert.deepEqual(await search("fed decision"), ["KXFEDDECISION-27MAR"]);
  assert.deepEqual(await search("Inflation"), ["KXCPIYOY-27JAN"]);
  assert.deepEqual(await search("recessions"), ["KXRECSSNBER-27"], "a plural finds it; the one about the Senate is left out");
  assert.deepEqual(await search("zebra"), []);
  assert.deepEqual(await search("temperature"), [], "closes tomorrow: not offered by a search");
});

test("an address finds its market, or its series' open ones; another site's finds nothing", async () => {
  const { search } = makeApp();
  assert.deepEqual(addressed("https://kalshi.com/markets/kxfeddecision/fed-meeting/kxfeddecision-27mar?x=1#y"), { event: "KXFEDDECISION-27MAR", series: "KXFEDDECISION" });
  assert.deepEqual(await search("https://kalshi.com/markets/kxfeddecision/fed-meeting/kxfeddecision-26dec"), ["KXFEDDECISION-26DEC"]);
  assert.deepEqual(await search("kalshi.com/markets/kxfeddecision/fed-meeting"), ["KXFEDDECISION-27MAR"]);
  assert.deepEqual(await search("KXFEDDECISION-27MAR-H0"), ["KXFEDDECISION-27MAR"], "an answer's own ticker");
  assert.deepEqual(await search("https://kalshi.com/markets/kxhighny/x/kxhighny-26dec17"), ["KXHIGHNY-26DEC17"]);
  assert.deepEqual(await search("https://example.com/markets/kxfeddecision"), []);
});

test("sports, elections, politics and crypto are left out, however they are asked for", async () => {
  const { search, get } = makeApp();
  for (const q of ["super bowl", "presidential race", "bitcoin", "https://kalshi.com/markets/kxnfl/x/kxnfl-27", "KXSUPERBOWLAD-27", "KXTAX-27"]) assert.deepEqual(await search(q), [], q);
  for (const id of ["KXNFL-27", "KXSUPERBOWLAD-27", "KXTAX-27"]) {
    assert.equal((await get(`/v1/markets/${id}`)).status, 404, id);
    assert.equal((await get(`/v1/markets/${id}/history?outcome=${id}`)).status, 404, id);
  }
  const of = (over: Record<string, unknown>) => categoryOf(series("KX", "A title", "Companies", over) as never);
  assert.equal(of({}), "companies");
  for (const over of [{ categories: ["Companies", "Politics"] }, { categories: ["Companies", "Elections"] }, { tags: ["Sports"] }, { tags: ["Crypto"] }, { title: "Super Bowl ads" }, { title: "Who will be elected" }, { category: "Social" }, { category: "Mentions" }]) assert.equal(of(over), null, JSON.stringify(over));
  for (const c of Object.values(CATEGORIES)) assert.ok((MARKET_CATEGORIES as readonly string[]).includes(c));
});

test("a market: its shape, its answers and their chances, never a guessed figure, and its own page at Kalshi", async () => {
  const { get } = makeApp();
  const fed = (await get("/v1/markets/KXFEDDECISION-27MAR")).json.market;
  assert.deepEqual([fed.title, fed.subtitle, fed.category, fed.shape, fed.status, fed.closes_at, fed.volume, fed.source, fed.read_at], ["Fed decision in Mar 2027?", "On Mar 17, 2027", "economy", "one_of", "open", "2027-03-17T17:59:00.000Z", 302, "Kalshi", new Date(NOW).toISOString()]);
  assert.deepEqual(fed.outcomes.map((o: { name: string; chance: number }) => [o.name, o.chance]), [["Cut 25bps", 0.005], ["Fed maintains rate", 0.41], ["Hike 25bps", 0.5]], "far apart: the last trade");
  assert.equal(fed.url, "https://kalshi.com/events/KXFEDDECISION-27MAR");
  assert.ok(!/https?:/.test(JSON.stringify({ ...fed, url: undefined })), "no address in any other field");
  const cpi = (await get("/v1/markets/KXCPIYOY-27JAN")).json.market;
  assert.deepEqual([cpi.shape, cpi.outcomes.map((o: { name: string }) => o.name)], ["levels", ["Above 2.9%", "Above 3.1%"]], "in order of the level");
  const spx = (await get("/v1/markets/KXINXY-27")).json.market;
  assert.deepEqual([spx.shape, spx.outcomes.map((o: { name: string }) => o.name)], ["range", ["7999.99 or below", "8000 to 8999.99", "9000 or above"]]);
  const rec = (await get("/v1/markets/KXRECSSNBER-27")).json.market;
  assert.deepEqual([rec.shape, rec.outcomes[0].name, rec.outcomes[0].chance], ["yes_no", "Yes", 0.275]);
  const none = marketOf(event("KXA-1", "A?", [market("KXA-1", "Yes", { yes_bid_dollars: "0.0000", yes_ask_dollars: "1.0000", last_price_dollars: "0.0000" })]) && { ...event("KXA-1", "A?", [market("KXA-1", "Yes", { yes_bid_dollars: "0.0000", yes_ask_dollars: "1.0000", last_price_dollars: "0.0000" })]), readAt: NOW }, series("KXA", "A", "Economics") as never);
  assert.equal(none?.outcomes[0].chance, null);
});

test("an award's nominees are served; a party's nominee and an award market that reads like politics are not", () => {
  const of = (s: Record<string, unknown>, title: string, names: string[]) => marketOf({ ...event("KXA-1", title, names.map((n, i) => market(`KXA-1-${i}`, n))), readAt: NOW }, series("KXA", "A", "Entertainment", s) as never);
  const nominees = of({ title: "Oscar nominations for Best Picture", tags: ["Oscars"] }, "Oscar nominees: Best Picture", ["Tides of Change", "The Last Lighthouse"]);
  assert.deepEqual([nominees?.category, nominees?.shape, nominees?.outcomes.length], ["entertainment", "several", 2]);
  assert.ok(of({ title: "will nominee win golden globe", tags: ["Golden Globes"] }, "Golden Globe Winner: Best Animated Film", ["Tides of Change"]), "the series' own title says nominee");
  assert.equal(of({ title: "Who will be the nominee", tags: [] }, "Democratic nominee?", ["A person"]), null, "no award named");
  assert.equal(of({ title: "Film awards", tags: ["Awards"] }, "Best guest?", ["A senator"]), null, "the other words still count");
  assert.equal(of({ title: "Oscar nominations", category: "World", categories: ["World"], tags: ["Oscars"] }, "Nominees?", ["A"]), null, "Entertainment only");
});

test("an answer says how much of it was traded in a day, only when Kalshi does", () => {
  const m = marketOf({ ...event("KXA-1", "A?", [market("KXA-1-A", "A", { volume_24h_fp: "19999.07" }), market("KXA-1-B", "B", { volume_24h_fp: "0.00" }), market("KXA-1-C", "C")]), readAt: NOW }, series("KXA", "A", "Economics") as never)!;
  assert.deepEqual(m.outcomes.map((o) => o.volume_24h), [19999, 0, undefined]);
  assert.ok(!("volume_24h" in m.outcomes[2]));
});

test("a settled market says what happened and when", async () => {
  const { get } = makeApp();
  const m = (await get("/v1/markets/KXFEDDECISION-26DEC")).json.market;
  assert.deepEqual([m.status, m.settled_at, m.outcomes.map((o: { chance: number; result: string }) => [o.chance, o.result])], ["settled", "2026-12-09T19:05:56.217Z", [[0, "no"], [1, "yes"]]]);
});

test("more than 30 answers: the likeliest are kept, and the whole number is given", () => {
  const many = Array.from({ length: 40 }, (_, i) => market(`KXA-1-${i}`, `Band ${i}`, { strike_type: "between", floor_strike: i, cap_strike: i + 1, yes_bid_dollars: (i / 100).toFixed(4), yes_ask_dollars: (i / 100 + 0.01).toFixed(4) }));
  const m = marketOf({ ...event("KXA-1", "A?", many, { mutually_exclusive: true }), readAt: NOW }, series("KXA", "A", "Economics") as never)!;
  assert.deepEqual([m.shape, m.outcomes.length, m.outcomes_total, m.outcomes[0].name, m.outcomes.at(-1)!.name], ["range", 30, 40, "Band 10", "Band 39"]);
});

test("history: one point a day, a day without a price left out; only an answer of that market", async () => {
  const { get } = makeApp();
  const h = await get("/v1/markets/KXRECSSNBER-27/history?outcome=KXRECSSNBER-27&days=30");
  assert.deepEqual(h.json.points.map((p: { chance: number }) => p.chance), [0.29, 0.4]);
  assert.equal((await get("/v1/markets/KXRECSSNBER-27/history?outcome=KXNFL-27-A")).status, 404);
  assert.equal((await get("/v1/markets/KXRECSSNBER-27/history")).status, 400);
  assert.equal((await get("/v1/markets/KXRECSSNBER-27/history?outcome=KXRECSSNBER-27&days=400")).status, 400);
});

test("Kalshi is asked once a minute for a market, whoever asks; told to slow down, the adapter waits, then says so", async () => {
  const { get, kalshi, time } = makeApp();
  await Promise.all([get("/v1/markets/KXRECSSNBER-27"), get("/v1/markets/KXRECSSNBER-27"), get("/v1/markets/KXRECSSNBER-27")]);
  assert.equal(kalshi.calls.filter((c) => c.startsWith("/events/")).length, 1);
  time.at += 61_000;
  kalshi.state.fail = 1;
  assert.equal((await get("/v1/markets/KXRECSSNBER-27")).status, 200, "asked once more after a 429");
  time.at += 61_000;
  kalshi.state.fail = 2;
  const r = await get("/v1/markets/KXRECSSNBER-27");
  assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"]);
  assert.equal((await get("/v1/markets/KXRECSSNBER-27")).status, 200, "a failed read is not kept");
});

test("no call this adapter makes could trade, and it holds no key", () => {
  const code = readFileSync(new URL("../src/system.ts", import.meta.url), "utf8") + readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
  assert.ok(!/method:\s*"(POST|PUT|DELETE)"|portfolio|KALSHI-ACCESS/.test(code));
});

test("the listing draft: read only, nothing to connect", () => {
  const l = JSON.parse(readFileSync(new URL("../listing/kalshi.json", import.meta.url), "utf8"));
  assert.deepEqual([l.id, l.contract, l.connect, l.checkout], ["kalshi", "market/1", { kind: "none" }, undefined]);
});
