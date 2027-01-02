# Market outlook contract `market/1` — DRAFT

**Status: DRAFT 0.1.0.** Its first adapter is [Kalshi](../../markets/kalshi/README.md). BizPlug calls it for the
**Market outlook** activity, from plug-in version 0.143.0. The kit's conformance runner does not cover it yet.
It may change until it is published.

Machine-readable: [`market-1.openapi.json`](market-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

`market/1` says what a **prediction market** expects: a question ("Fed decision in March 2027?"), its answers, and how
likely the market makes each one. A business picks a few markets that matter to its customers (a mortgage broker, the
next rate decision) and its plug-in shows them in the card, with the source and the time they were read.

- **Read only.** There is no call that trades, no price to take, and no account. A market may name its own
  page at the source (`url`), where a reader can check the figure; no other field carries an address.
- **Public data, so no connection.** No business account is behind it: the listing says `"connect": { "kind": "none" }`,
  there is no `/v1/connect` and no connection token. BizPlug's signature is required on **every** call instead.
- **Nothing about a customer.** No call carries anything about the person who looks at the card, or which business asks.
- **No sports, no elections, no politics.** The contract has no category for them. An adapter leaves those markets out
  whatever its source files them under, from a search and by their own id alike (`not_found`).
- **Never a guessed figure.** An answer nobody has priced has `chance: null`.

It follows [`stay/1`](../../../../integrations/stay-1.md) for the rest: `BizPlug-Contract: market/1`, the request
signature, the error format, the deadlines and the limits. There are no signed offers: nothing is sold.

## 1. Calls

| Call | Answers |
| --- | --- |
| `GET /v1/status` | `{ "ok": true, "label": "Kalshi", "billing": { "state": "free" } }` |
| `GET /v1/markets?q=&category=&limit=` | `{ "markets": [Market] }`: open markets that fit, the best first |
| `GET /v1/markets/{id}` | `{ "market": Market }`, also when it is closed or settled |
| `GET /v1/markets/{id}/history?outcome=&days=` | `{ "market", "outcome", "points": [{ "at", "chance" }] }`, oldest first |

`q` is words (at most 300 characters) or the address of a market's page at the source. `category` is one of §3.
`limit` is 1 to 20 (default 10), `days` 1 to 90 (default 30). A day without a price is left out of `points`.

## 2. A market

```json
{
  "id": "EX-27MAR",
  "title": "Rate decision in March 2027?",
  "subtitle": "On March 17, 2027",
  "category": "economy",
  "shape": "one_of",
  "status": "open",
  "closes_at": "2027-03-17T17:59:00.000Z",
  "outcomes": [
    { "id": "EX-27MAR-HOLD", "name": "No change", "question": "Will the rate stay the same in March 2027?", "chance": 0.375, "volume_24h": 4120 },
    { "id": "EX-27MAR-UP", "name": "Raise by 0.25%", "question": "Will the rate go up by 0.25% in March 2027?", "chance": 0.565, "volume_24h": 9875 }
  ],
  "volume": 252880,
  "source": "Kalshi",
  "url": "https://example.com/markets/EX-27MAR",
  "read_at": "2026-12-16T12:00:00.000Z"
}
```

| Field | |
| --- | --- |
| `shape` | `yes_no`: one question with a chance of yes, its one outcome named "Yes". `one_of`: several answers, exactly one comes true. `range`: value ranges, in order, the value lands in one. `levels`: "above 3%", "above 3.5%", in order, each with its own chance. `several`: answers that are each their own yes or no question. |
| `status` | `open`, `closed` (trading ended, no result yet) or `settled`. |
| `outcomes` | At most 30, the likeliest when the source has more; `outcomes_total` then says how many it has. Ids and market ids are 1 to 80 letters, digits, `.`, `_` or `-`. |
| `chance` | 0 to 1, or `null`. Only `one_of` and `range` add up to about 1; market prices rarely do so exactly, and an adapter does not correct them. |
| `volume_24h` | Optional, on an outcome: how many of its contracts were traded in the last 24 hours, in the source's own contracts. Left out when the source does not say; never worked out from something else. |
| `result` | `yes` or `no` on an outcome, once settled; `chance` is then 1 or 0. `settled_at` is on the market. |
| `volume` | How much was traded so far, in the source's own contracts: a thin market says less. |
| `url` | Optional: the market's own page at the source, `https`. The listing names its host in `source_hosts`; BizPlug drops an address on any other, and links to none without that list. |
| `read_at` | When the adapter read the figures from the source, not when it answered. |

Every text is one line of plain text without an address. A source's logo never comes from an adapter: BizPlug shows one only
from its own site, after reading the source's brand rules.

## 3. Categories

`economy`, `finance`, `commodities`, `companies`, `weather`, `technology`, `entertainment`, `health`, `transport`,
`world`. An adapter maps its source's own categories onto these by a list of the ones it serves, so a category the
source adds later is left out until somebody looks at it.

## 4. What an adapter must do

1. **Keep what it read for a while** (a minute is enough for a price). Every card of every plug-in reads the same few
   markets, and a source limits how fast it may be asked.
2. **Say when the source did not answer** (`upstream_unavailable`, 503). It never answers with an old figure under a
   new `read_at`.
3. **Have the right to show the data.** The adapter's page says what the source's terms allow, and what is not known.

## 5. Build one

`createMarketApp` (`kit/src/market.ts`) reads and checks every call; an adapter gives it four functions: `status`,
`search`, `market` and `history`. [Kalshi's](../../markets/kalshi/src/app.ts) is the example.
