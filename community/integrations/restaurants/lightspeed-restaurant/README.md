# Lightspeed Restaurant adapter (DRAFT reference for `order/1`)

**Status: DRAFT, not connectable.** Lightspeed gives access to the K-Series API **by approval**: an API client is
issued through Lightspeed's partner and developer programme, not self-serve. This adapter was built **from the public
documentation only** (the API reference at https://api-docs.lsk.lightspeed.app, its OpenAPI file `source.json`, and
the guides at https://api-portal.lsk.lightspeed.app, read in December 2026). It has never run against a Lightspeed
account: every test and the demo run against a stand-in built from those docs. BizPlug's listing check accepts
the [`order/1`](../../kit/contracts/order-1.md) DRAFT contract, a business can connect an `order/1` integration under
Partner integrations in the BizPlug portal (plug-in 0.100.0), and the plug-in then uses it when answering customers;
this adapter is deployed but not started or listed. See
[Verify against a real account](#verify-against-a-real-account).

[Lightspeed Restaurant](https://www.lightspeedhq.com/pos/restaurant/) (K-Series) is a cloud POS for restaurants,
cafés and bars. BizPlug is not affiliated with Lightspeed.

| Listing | Contract | Answers at | What a restaurant gets |
| --- | --- | --- | --- |
| [`lightspeed-restaurant.json`](listing/lightspeed-restaurant.json) | `order/1` | `<ADAPTER_BASE_URL>` (or `/lightspeed-restaurant` beside others) | Its Lightspeed menu (items, prices, photos, allergens, modifiers) in the plug-in, signed takeaway quotes, and pickup orders sent to its POS as unpaid To Go orders |

BizPlug has deployed this adapter at `https://adapters.bizplug.ai/lightspeed-restaurant`, but it is not started until
BizPlug has its own Lightspeed API client (`LIGHTSPEED_RESTAURANT_CLIENT_ID` and `LIGHTSPEED_RESTAURANT_CLIENT_SECRET`).
The listing still waits in this folder (`listing/`) until the adapter has been tested on a real Lightspeed account; a
separate pull request then publishes it as `community/integrations/lightspeed-restaurant.json`. Lightspeed must also
approve the adapter first.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/restaurants/lightspeed-restaurant
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Lightspeed; the sign-in, settings, menu, quote, order, notification
npm test            # the adapter's tests, no network
npm run demo -- --keep   # then: node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract order/1 --dev --insecure-local --write --token <printed token>
```

## What a restaurant needs

- A Lightspeed Restaurant K-Series account with **online ordering set up** for the location: the Order and Pay
  (Online Ordering) API enabled, a POS device that accepts online orders, and a **takeaway order profile**
  (`deliveryMode: TAKE_AWAY`). The adapter reads the location's readiness (`GET /o/op/1/onlineOrderReadiness`) and
  gives no price while it is not `READY`.
- A menu whose items have **SKUs** (an order names items by SKU) and prices that **include tax** (EU menus usually).
- A login that can approve the access the adapter asks for (`orders-api`, `financial-api`, `offline_access`).

## Connecting a restaurant

`connect.kind: "redirect"` (stay/1 §10). K-Series has no personal API token: access is the OAuth2 authorization code
flow, with the API client Lightspeed issued to whoever runs this adapter.

1. In BizPlug's portal the restaurant presses Connect; BizPlug opens `<base>/connect?state=...&return_url=...`. The
   adapter checks BizPlug's signed state and sends the browser to Lightspeed's sign-in
   (`https://auth.lsk-prod.app/realms/k-series/protocol/openid-connect/auth`) with its client id, the redirect URI
   `<base>/oauth/callback` and the scopes `orders-api financial-api offline_access`.
2. Lightspeed sends the browser back with a code. The adapter exchanges it at the token endpoint (`.../token`, HTTP
   Basic with the client id and secret, form-encoded `grant_type=authorization_code`) and reads the account's
   locations (`GET /o/op/data/businesses`; currency and time zone from `GET /f/data/businesses`), their menus
   (`GET /o/op/1/menu/list`) and takeaway order profiles (`GET /o/op/data/account-profiles`).
3. One page asks the restaurant to choose: the **menu** online orders show, the **takeaway order profile** (its prices
   are the menu's, and orders are placed under it), optional **pickup hours** (`mon-fri 12:00-14:30 19:00-23:00;
   sat-sun 19:00-23:30`; empty: any time) and the **minutes to prepare** an order (default 20).
4. The adapter makes a **webhook endpoint** for the connection (`PUT /o/wh/1/webhook`, `endpointId: bizplug-<id>`,
   URL `<base>/webhook/<id>`, basic auth with a password derived from the connection id and the adapter's key) and
   sends the browser back to BizPlug with a one-time code; BizPlug exchanges it at `POST /v1/connect/token`.

**What is kept.** The connection token carries the choices (location, menu, profile, hours), nothing secret. The
OAuth tokens are kept **sealed in the store** under the connection's id: K-Series access tokens live 25 minutes and a
refresh token (with `offline_access`) 40 days and is **single use** (each renewal returns a new one and the old one
stops working). One caller renews at a time among all instances that share the store, and the new pair is written
before it is used. The store must survive a restart (`STORE_URL`), or every connection ends at the next restart; the
adapter refuses to start outside localhost without one. Order notifications are kept for 30 days. Disconnecting
deletes the webhook endpoint and the tokens.

## How K-Series maps to the contract

**Menu** (`GET /o/op/2/menu/load/{menuId}?businessLocationId=&accountProfile=<profile>&richContent=true`):

| order/1 | K-Series |
| --- | --- |
| categories | the menu's top-level groups (screens); an item in a sub-screen belongs to its screen |
| item id | the item's `sku` (at most 25 characters, as an order requires; items without a usable SKU are left out) |
| `price` | `productPrice` (decimal) in minor units exactly; a price that is not a whole number of cents is `null` (shown, not quoted) |
| `tax_rate` | `defaultTaxPercentage` |
| `prices_include_tax` | true when every item has `taxIncludedInPrice: true` |
| `description`, `image_urls`, `allergens` | `itemRichData`: the first `texts[].description`; `rawImageUrl`, `squareImageUrl`, `previewImageUrl` when https; `allergenCodes` as given (codes such as `cereals`, not translated) |
| `option_groups` | `menuModifierGroups` (product modifiers; `minimumSelection` or `mustSelectAnItem`, `maximumSelection` or `multiSelectionPermitted`; each option adds its `productPrice`), then `productionInstructionList` (free, one choice unless `multiSelectionPermitted`) |
| `available`, `stock` | sales restrictions (`GET /o/op/1/itemAvailability`): `count` 0 is sold out, more is the stock left; an item without a restriction is not counted |
| left out | `asSubItem` items (not sold alone), combos (`menuDeal`), product modifiers at the top level |

**Quote.** Priced here from the menu (read again when older than a minute), pickup only, `asap` is now plus the
minutes to prepare; before that is `too_soon`, outside the pickup hours `closed`. Answered `unknown` when the location
is not `READY` for online orders, or when a line's price does not include tax (tax added at the till can depend on
conditions the API warns about, `conditionalTaxRules`, so it is never signed). `taxes` is left empty.

**Order** (`host_confirms` only): `POST /o/op/1/order/toGo` with `businessLocationId`, `thirdPartyReference:
bizplug-<offer key>` (unique, at most 48 characters), the connection's `endpointId`, `customerInfo` (`firstName`,
`lastName`, `email`, `contactNumberAsE164` when the phone is in E.164 form), `accountProfileCode`,
`orderCollectionTimeAsIso8601` (the quote's ready time), `maxTimeToAttemptOrderDeliverToPos: 300000`, `orderNote`
(the customer's note and the lines' notes; K-Series has no per-line note), and `items` by `sku` with `modifiers`
(`modifierId` of production instructions) and `subItems` (product modifiers by `sku`, quantity 1). **No `payment`**:
the order is unpaid and paid at pickup. Before sending, the basket is priced again from Lightspeed: a price changed or
an item sold out answers `409 unavailable` and sends nothing. One quote makes one order: the kit's `placeOnce` claims
the quote, and Lightspeed itself answers `409` to a `thirdPartyReference` used before, which the adapter takes as
"already made".

**State.** K-Series has no call that reads an online order back: its outcome comes as notifications to the webhook
endpoint the order named. The adapter keeps the latest per order (never going back to an earlier state):

| order/1 state | Notification `status` |
| --- | --- |
| `requested` | none yet |
| `accepted` | `SUCCESS`, `DELIVERED` (the POS has the order) |
| `ready` | `READY_FOR_PICKUP` |
| `completed` | `CLOSED` (the check was closed) |
| `cancelled` | `CANCELLED` (voided on the POS) |
| `declined` | `FAILURE` (not delivered to the POS) |

**Cancel.** K-Series has no call that withdraws an order ("there is no endpoint to void a receipt", Online Ordering
FAQ). `DELETE /v1/order/{id}` answers `{ "state": "cancelled" }` when the POS cancelled it, else `409 unavailable`:
the customer calls the restaurant.

## Verify against a real account

Read in the docs but not run: every item below needs a trial account (`https://api.trial.lsk.lightspeed.app`,
`https://auth.lsk-demo.app/...`; set `LIGHTSPEED_RESTAURANT_API_BASE` and `LIGHTSPEED_RESTAURANT_AUTH_BASE`) and an
API client from Lightspeed.

1. The sign-in: that the authorize URL takes `scope=orders-api financial-api offline_access` as sent, and that the
   token answer carries `refresh_expires_in` (the adapter assumes 40 days when it does not).
2. That `GET /f/data/businesses` (financial-api) gives `currencyCode` and `timezone` for each location, and that its
   `blID` equals the Order and Pay location `id`. Without them a location is not offered.
3. The menu: that the price of a **product modifier** sent as a sub-item is its `productPrice` (and not `extraPrice`,
   which the docs describe for combos). If the POS charges otherwise, the signed total would not be what the till
   charges: check one order's check (`GET /o/op/1/order/accounts/{accountIdentifier}`) against its quote.
4. That production instructions are accepted as `modifiers: [{ modifierId: "<ikentooModifierId>" }]`.
5. That the menu loaded with `accountProfile=<takeaway code>` gives the takeaway prices the till charges.
6. `itemAvailability` with no `skus` lists every restricted item, and how `count` behaves for an item that is not
   restricted.
7. The notification webhook: the exact `status` values posted for an order (the reference names `FAILURE`,
   `READY_FOR_PICKUP`, `CANCELLED`, `DELIVERED`, account `CLOSED`; `SUCCESS` is inferred from the notification's
   `ikentooAccountIdentifier` "for a SUCCESS event"), whether `PUT /o/wh/1/webhook` creates an endpoint per API
   client (one per connection here), and that basic auth is sent as configured.
8. Whether an online order must be accepted by staff on the POS, or is opened on the POS directly (here `accepted`
   means the POS has it).
9. That `orderCollectionTimeAsIso8601` is shown to the kitchen as the pickup time, and how `orderNote` prints.
10. Rate limits (none documented; a 429 answers `upstream_unavailable`).

## Limits

- **Pickup only.** Delivery (`deliveryAddress`) is not offered: no delivery fee or area in the API to quote.
- **No BizPlug checkout.** An order is sent unpaid; `payment` (with a merchant's payment method code) is not used.
- **No price where tax is added at the till** (North American menus, usually): those quotes answer `unknown`.
- Combos (`menuDeal`) are not offered; neither are table (Local) orders, discounts or tips.
- At most 10 locations are offered on the settings page, and 500 items per menu.
- No state is read back from Lightspeed; it is only what its notifications said. A notification that never comes
  leaves the order `requested`.

## Deploy

As every adapter ([kit/README.md](../../kit/README.md)), plus:

| Variable | | |
| --- | --- | --- |
| `LIGHTSPEED_RESTAURANT_CLIENT_ID`, `LIGHTSPEED_RESTAURANT_CLIENT_SECRET` | required | The API client Lightspeed issued. Its redirect URI must be `<base_url>/oauth/callback` (https). |
| `LIGHTSPEED_RESTAURANT_API_BASE` | default `https://api.lsk.lightspeed.app` | `https://api.trial.lsk.lightspeed.app` for a trial account. |
| `LIGHTSPEED_RESTAURANT_AUTH_BASE` | default `https://auth.lsk-prod.app/realms/k-series/protocol/openid-connect` | `https://auth.lsk-demo.app/realms/k-series/protocol/openid-connect` for trial. API clients are bound to the environment they were issued for. |
| `STORE_URL` | required outside localhost | A store that survives a restart: the single-use refresh tokens live there. |

The webhook URL `<base_url>/webhook/<connection id>` must be reachable by Lightspeed (it takes POSTs with basic auth).
