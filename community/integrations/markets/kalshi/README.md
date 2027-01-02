# Kalshi adapter (DRAFT reference for `market/1`)

**Status: running at `https://adapters.bizplug.ai/kalshi` since 16 December 2026, and listed; `market/1` is a DRAFT.** What [Kalshi](https://kalshi.com)'s prediction markets expect,
read only, for the **Market outlook** activity of a BizPlug plug-in, by the
[`market/1`](../../kit/contracts/market-1.md) DRAFT contract, built on the [adapter kit](../../kit/README.md). It was run
against Kalshi's live public API on 16 December 2026 (searches, markets, a month of history); the tests run against a
stand-in with the shapes it answered.

It reads Kalshi's public market data, which needs no account and no key. **It cannot trade**: there is no such call in
it and no key to make one with. Each market carries the address of its own page at Kalshi (`url`), where a figure can be
checked; people can trade on that page.

## Still to settle

**Permission to show the data.** The calls need no key, but Kalshi's
[Developer Agreement](https://assets.kalshi.com/Kalshi-Developer-Agreement.pdf) covers its API and asks for Kalshi's
written authorization to share the data with others. Get Kalshi's authorization before you run a copy of this adapter for
other people. The MIT licence here covers the code, not Kalshi's data, name or logo; the logo is not in this repository.

## Try it

Node 22.18 or later, no install and no account.

```bash
cd community/integrations/markets/kalshi
npm test                              # no network
npm run try -- "fed decision"         # the real Kalshi: words, category:weather, or a market's address
npm run dev                           # the adapter on 127.0.0.1:8787, for BizPlug on the same machine
```

## What is left out

| | How |
| --- | --- |
| Sports, elections, politics, crypto | A series of which any category or tag is one of these, and any series, event or answer whose words say so ("Super Bowl ads" is filed under Companies). From a search, by address and by id alike. |
| Every category not in `CATEGORIES` (`src/app.ts`) | Kalshi's Social and Mentions among them, and any it adds later. |
| Markets that close within three days | From a search only: a card would lose them at once. Their address still finds them. |

"Nominee" is an election's word too, so it leaves a market out, except in an Entertainment series whose title or tags name
an award ("Oscar nominees: Best Picture"). The other words still count there: an award category with a name among its
answers that reads like politics or sports is left out.

Politics goes with elections because Kalshi files election questions under both. The words catch some markets that are
harmless (a question that only mentions a president): that is the side to be wrong on.

## How Kalshi maps to `market/1`

| `market/1` | Kalshi |
| --- | --- |
| A market | An event with its nested markets (`GET /events/{ticker}`); its category from its series |
| An outcome | One of the event's markets: `yes_sub_title` the name, `title` the question |
| `chance` | The middle of the best yes bid and ask while they are at most 10 cents apart, else the last trade, else none |
| `volume_24h` | `volume_24h_fp` of the answer's market |
| `shape` | One market: `yes_no`. Mutually exclusive: `range` when they are number bands, else `one_of`. Not exclusive: `levels` when they are all "above" or all "below", else `several` |
| `url` | `https://kalshi.com/events/{ticker}`, which Kalshi sends on to the market's page |
| `history` | Daily candlesticks, the same rule for each day's closing prices |
| `search` | Kalshi has no search by words. The series of each served category are read (kept six hours) and matched on title and tags, and the open events of the best 24 are read, four at a time, until there are enough |

An event is kept one minute, a history half an hour. Kalshi limits how fast it may be asked (it answered 429 to about
17 quick calls in a row): after a 429 the adapter waits a second and asks once more, then answers 503.

## Settings

Only the kit's ([Deploy](../../kit/README.md)), and `KALSHI_API_BASE` (default
`https://external-api.kalshi.com/trade-api/v2`). `CONNECTION_SECRET_KEY` is asked for as of every adapter and never used.
