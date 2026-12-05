# BizPlug adapter for Starter Jobs

> **Not connected to Starter Jobs yet.** This folder was made with the adapter kit's `new` command. It is a complete
> `quote/1` adapter that passes its tests, but it still talks to the kit's imaginary field-service system. It serves
> Starter Jobs once `src/system.ts` calls Starter Jobs's real API. The steps are in the kit's
> [implementation guide](../../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves a home-service business's Starter Jobs services and prices to its BizPlug
plug-in, gives signed estimates for a described job, and sends the customer's job request to Starter Jobs for the
business to price and confirm, by BizPlug's [`quote/1` contract](../../contracts/quote-1.md) (a DRAFT: BizPlug does
not call it yet). It is built on the [adapter kit](../../README.md): no database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter Jobs and plays BizPlug's part against it: it
connects, reads the location and the services, gets a signed estimate and one that needs a visit, sends the request
twice (one lead), reads its state, withdraws it and disconnects. Every request is signed the way BizPlug signs it,
and nothing leaves your machine.

```bash
npm test         # what the adapter promises BizPlug, against the stand-in
npm run dev      # the adapter alone on http://127.0.0.1:8787, with nothing to set
```

## Make it yours

1. `src/system.ts`: the calls to Starter Jobs's API. Rewrite the insides of each method; keep what they answer.
2. `test/helpers.ts`: the stand-in. Make it answer as Starter Jobs's documentation says, then run `npm test`.
3. `src/app.ts`: only where Starter Jobs differs: how its prices map to quote/1's models (`serviceOf`), what a lead
   carries, and its statuses (`STATES`).

The estimate itself is the kit's (`priceEstimate`): an adapter whose system has a price list but no estimate call
writes no price arithmetic of its own.

## What a business enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter Jobs account. |

Write here where in Starter Jobs a business finds its key, and what the key must be allowed to do.

## What is kept, and where

| What | Where |
| --- | --- |
| The business's API key | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| An estimate | Nowhere: it is in the signed offer. |
| A request | In Starter Jobs, as a lead. Its id here carries Starter Jobs's lead id. |
| "This estimate already became a request" | The store, for 24 hours, under a name made from the estimate. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From Starter Jobs to `quote/1`

Fill this in as you write `src/system.ts`: for each call, which page of Starter Jobs's documentation it comes from.

| `quote/1` | Starter Jobs |
| --- | --- |
| `POST /v1/connect` | `GET /v1/company` and `GET /v1/services`, to check the key |
| `GET /v1/status`, `/v1/location`, `/v1/services` | The same two, read once a minute for each connection |
| `POST /v1/estimate` | Worked out here from those prices (the kit's `priceEstimate`), signed; never binding |
| `POST /v1/request` | `GET /v1/services` again (still offered, same price), then `POST /v1/leads` |
| `GET /v1/request/{id}` | `GET /v1/leads/{id}` |
| `DELETE /v1/request/{id}` | `POST /v1/leads/{id}/withdraw`, only while the lead is `new` |

### State mapping

| Starter Jobs lead | `quote/1` |
| --- | --- |
| `new` | `requested` |
| `reviewing` | `reviewing` |
| `scheduled` | `scheduled` |
| `quoted` | `quoted` (with the quote's total when it has one) |
| `won` | `accepted` |
| `done` | `completed` |
| `lost` | `declined` |
| `withdrawn` | `cancelled` |

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This
adapter adds one, for testing against another address than Starter Jobs's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter Jobs account. Until `src/system.ts` is rewritten that
is everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
