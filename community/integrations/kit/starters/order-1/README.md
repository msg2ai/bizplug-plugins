# BizPlug adapter for Starter Shop

> **Not connected to Starter Shop yet.** This folder was made with the adapter kit's `new` command. It is a complete
> `order/1` adapter that passes its tests, but it still talks to the kit's imaginary shop system. It serves
> Starter Shop once `src/system.ts` calls Starter Shop's real API. The steps are in the kit's
> [implementation guide](../../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves a business's Starter Shop catalog (products, sizes and colours, stock, prices) to
its BizPlug plug-in, prices a customer's basket with a signed quote and places the order, by BizPlug's
[`order/1` contract](../../contracts/order-1.md) (**DRAFT**: BizPlug does not call it yet). It is built on the
[adapter kit](../../README.md): no database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter Shop and plays BizPlug's part against it: it
connects, reads the shop and its catalog, searches it, gets a signed quote, places an order, places it again (the
same order), reads its state and cancels it. Every request is signed the way BizPlug signs it, and nothing leaves
your machine.

```bash
npm test        # what the adapter promises BizPlug, against the stand-in
npm run dev     # the adapter alone on http://127.0.0.1:8787, with nothing to set
```

## Make it yours

Three files, in this order:

1. `src/system.ts`: the calls to Starter Shop's API. Each method is one question; rewrite its inside, keep what it
   answers.
2. `test/helpers.ts`: the stand-in. Make it answer as Starter Shop's documentation says, then run `npm test`.
3. `src/app.ts`: only where Starter Shop differs: how a business connects, how a product becomes a menu item
   (`itemOf`), how a basket is checked (`checkBasket`), and how an order is placed. Take out `bizplug_checkout` (from
   `METHODS` and the listing) if Starter Shop cannot hold stock for a while and take a payment for it.

## What a business enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter Shop account. |
| `pickup_hours` (optional) | When orders can be picked up, as `mon-fri 10:00-19:00; sat 10:00-14:00`. Empty: any time. |
| `lead_minutes` (optional) | The shortest time from now an order can be ready. Default 30. |

Write here where in Starter Shop a business finds its key, and what the key must be allowed to do.

## What is kept, and where

| What | Where |
| --- | --- |
| The business's API key and its pickup settings | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A quote | Nowhere: it is in the signed offer. |
| An order | In Starter Shop. Its id here carries Starter Shop's own id and the signed total. |
| "This quote already became an order" | The store, for 24 hours, under a name made from the quote. Nothing of the customer, the basket or the price. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From Starter Shop to `order/1`

Fill this in as you write `src/system.ts`: for each call, which page of Starter Shop's documentation it comes from.

| `order/1` | Starter Shop |
| --- | --- |
| `POST /v1/connect`, `GET /v1/status`, `GET /v1/location` | `GET /v1/shop` |
| `GET /v1/menu` (`q`, `category`, `truncated`) | `GET /v1/collections` and `GET /v1/products?search=&collection=`, five pages of 100 at most |
| `POST /v1/quote` | `GET /v1/products/{id}` for each product of the basket: on sale, stock and price now |
| `POST /v1/order` | `POST /v1/orders`: `pending` (host_confirms) or `reserved` for 45 minutes (bizplug_checkout) |
| `GET /v1/order/{id}` | `GET /v1/orders/{id}` |
| `POST /v1/order/{id}/confirm` | `POST /v1/orders/{id}/pay` |
| `DELETE /v1/order/{id}` | `DELETE /v1/orders/{id}` |

Order states: `pending` is `requested`, `reserved` is `held` (`released` once it runs out or is cancelled), `paid` is
`confirmed`, `accepted` and `ready` as they are, `collected` is `completed`, `declined` and `cancelled` as they are.

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This
adapter adds one, for testing against another address than Starter Shop's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter Shop account. Until `src/system.ts` is rewritten that
is everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
