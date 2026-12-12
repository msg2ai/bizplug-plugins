# Shopify adapter (DRAFT reference for `order/1`)

**Status: DRAFT reference, deployed and listed, run on one Shopify development store (11 December 2026), not yet with a customer in ChatGPT or Claude.** One of the first two shop adapters, built to show that the
[`order/1`](../../kit/contracts/order-1.md) DRAFT contract is not shaped by restaurants alone, and to give BizPlug's
shop industries (retail, fashion, electronics, furniture, beauty e-commerce, florists, grocery, convenience stores,
subscription boxes) a reference on the [kit](../../kit/README.md). BizPlug's listing check accepts `order/1`, a
business can connect an `order/1` integration under Partner integrations in the BizPlug portal (plug-in 0.100.0), and
the plug-in then uses it when answering customers. The tests run against a stand-in built from Shopify's documented
GraphQL Admin API; the adapter has also run once against a real development store, from a machine and through the
BizPlug portal: see [Run on a development store](#run-on-a-development-store) and what is still
[to verify](#to-verify-in-a-development-store).

| Listing | Contract | Answers at | What a shop gets |
| --- | --- | --- | --- |
| [`shopify.json`](listing/shopify.json) | `order/1` | `<ADAPTER_BASE_URL>/shopify` | Its Shopify products (variants by size and colour, prices, stock, photos, collections) in the plug-in, quotes priced and taxed by Shopify itself and signed, and pickup orders sent to Shopify as draft orders it confirms |

BizPlug runs this adapter at `https://adapters.bizplug.ai/shopify`. Its listing is published as `community/integrations/shopify.json` (from the draft in `listing/`), so a business can connect it; it has run on one development store only, so connect it on a test plug-in first.

**Why `retail/`.** Adapters sit in their industry's folder. Shopify and WooCommerce serve many of the order engine's
industries at once (a fashion shop, a florist and an electronics store run the same Shopify), so they sit under the
broadest of them, BizPlug's `retail` industry, whose engine row ("Product search and reserve in store") is exactly
what this adapter does. Restaurant systems stay in `restaurants/`.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/retail/shopify
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Shopify, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Shopify, on your machine (needs a store and its app)
```

`npm run demo` connects, reads the catalog, searches it, gets a signed quote with Shopify's tax, places an order, reads
its state and cancels it, every request signed with the development key.

## Connecting a store

`connect.kind: "fields"`. Everything is done by the merchant alone, in their own store; nothing needs Shopify's or
BizPlug's approval.

**Why the Admin API, not the Storefront API.** The Storefront API reads products, prices and `availableForSale`, but
the only orders it makes are checkouts the customer pays online. A pickup the shop confirms and takes payment for
needs a draft order (or an unpaid order), and only the Admin API makes those. It also gives inventory counts and the
shop's tax setting.

**How the merchant gets credentials.** Since 2026-01-01 Shopify no longer lets a merchant create a "custom app" in the
store admin (existing ones keep working). The self-serve way is now an app made in Shopify's **Dev Dashboard** by the
merchant's own organization and installed on their own store:

1. Sign in to the Dev Dashboard (dev.shopify.com) with the account that owns the store. Under **Stores**, the store
   must be listed in the same organization: an app can only get a token for a store of its own organization.
2. **Apps > Create app.** Give it a name. Under **API access > Scopes** enter
   `read_products,read_inventory,write_draft_orders,read_orders`. The app URL can stay as it is; the adapter never
   opens it. Press **Create app**, then **Release**: creating the app also releases its first version.
3. **Settings > Access requests > Protected customer data > Manage.** Under **Level 1: Customer data** press
   **Select customer data**, tick a reason (**App functionality**), **Apply reasons**, then **Save**. Without this
   Shopify refuses every quote: "This app is not approved to access the CalculatedDraftOrder object". For a
   development store it takes effect at once; Shopify's page says only public apps are reviewed. Level 2 (name,
   email, phone, address) is not needed.
4. **Overview > Installs > Test app**, choose the store, and press **Install**.
5. **Settings > Credentials:** copy the **client ID** and the **client secret** (press Reveal) into BizPlug.

The adapter exchanges them for an access token with the **client credentials grant**
(`POST https://<shop>.myshopify.com/admin/oauth/access_token`, `grant_type=client_credentials`). The token lasts 24
hours (`expires_in: 86399`); the adapter keeps it sealed in its store (one name per shop and credentials, so every
instance shares it) and asks a new one when it runs out or Shopify refuses it (one retry). A merchant who still has a
legacy custom app can give its **Admin API access token** (`shpat_...`) instead; it does not expire.

| Field | | |
| --- | --- | --- |
| `shop_domain` | required | `your-store.myshopify.com`; the name alone, `https://...myshopify.com/...` and an `admin.shopify.com/store/<name>` link are read too. Only `*.myshopify.com` is ever called. |
| `client_id`, `client_secret` | either these | The Dev Dashboard app's credentials. Sealed in the connection token. |
| `admin_token` | or this | A legacy custom app's token. |
| `pickup_hours` | optional | `mon-fri 09:00-18:00; sat 10:00-16:00` in the shop's time zone (Shopify's API has no store hours). Without it any time is quoted and the shop confirms each order. |
| `lead_minutes` | default 60 | The shortest time from now an order can be picked up. |
| `reserve_hours` | default 24 | How long a draft order holds its items in stock (`reserveInventoryUntil`); 0 does not hold them. |

Connecting checks the credentials (a token), the app's scopes (`currentAppInstallation.accessScopes`; `write_x`
counts as `read_x`), the shop (`shop`: name, `currencyCode`, `taxesIncluded`, `ianaTimezone`, address) and that it has
an active product. The connection token holds the credentials and these settings; the shop's tax setting and every
price are read again at each quote.

## How Shopify maps to `order/1`

**Menu** (`products(query: "status:active", sortKey: TITLE)`, pages of 25 products with 25 variants each, which stays
under Shopify's 1,000-point query cost; up to 100 products without a search):

| order/1 | Shopify |
| --- | --- |
| item | an `ACTIVE` product; `id` is the number of its global id (`gid://shopify/Product/8001` is `8001`) |
| variants | the product's variants: `id` the variant's number, `name` its option values (`Black / M`), `attributes` its `selectedOptions` (Colour Black, Size M), `sku`, `image_url` (its first media image) |
| `variant_required` | a product with real variants; one with only Shopify's "Default Title" variant is an item without variants, sold as that variant |
| `price` | the variant's `price` (a decimal as text in the shop's currency) in minor units **exactly**, for every currency (JPY `"15000.0"` is 15000, KWD `"12.345"` is 12345; `"10.005"` USD has no price); a product with variants: its lowest |
| `prices_include_tax` | the shop's `taxesIncluded` (Settings > Taxes and duties) |
| `available` | `availableForSale`, and not a counted stock of 0 |
| `stock` | `inventoryQuantity`, only when the inventory is tracked and the variant is not sold when out of stock (`inventoryPolicy: DENY`) |
| categories | the product's collections (the first three) |
| `image_urls` | the product's media images, https only |
| `truncated` | more products than read, or a product with more than 25 variants (the quote reads any variant) |
| `option_groups`, `allergens`, `dietary`, `tax_rate` | not set: Shopify has no add-on options of its own, no allergen fields, and its tax depends on the address |

`?q=` is passed to Shopify's own product search (words only: no field names or operators), `?category=` as
`collection_id:<id>`; neither is cached.

**Quote** (`POST /v1/quote`): the basket's products and variants are read as Shopify has them now (`nodes(ids:)`:
status, `availableForSale`, inventory, price), stock counted over every line of a variant, then **Shopify prices it
itself** with `draftOrderCalculate`, which creates nothing: the variants and quantities, no automatic discounts, a
"Pickup in store" shipping line at 0, and the shop's own address as the address, so tax is worked out where the order
is picked up. The offer signs Shopify's figures: `subtotal` (which must equal the variants' prices), its `taxLines`
grouped per title and rate, `included` as the shop is set up, and `total` (which must equal the subtotal, plus the tax
when it is added). Anything that does not add up, a currency other than the shop's, or a calculation Shopify refuses
answers `unknown`: never a price Shopify did not give. Why Shopify and not locally: a shop whose prices exclude tax
(the US, Canada) has its tax from Shopify Tax or its own rules, by address; only Shopify can state it exactly.

**Order** (`POST /v1/order`, `host_confirms` only): `draftOrderCreate`, Shopify's own way to record an order the
merchant confirms. The draft has the variants (each line's note as a line `customAttribute`), the customer's email,
the shop's address with the customer's name as the address, the pickup shipping line, a `note` (pickup time in the
shop's zone, the customer's note and phone), `tags: ["bizplug", "bizplug-<offer key>"]`, `customAttributes`
(`bizplug_offer`, `Pickup`, `Phone`) and `reserveInventoryUntil`. Then:

- **The signed total.** The draft's `totalPriceSet` must be the signed total. If it is not (a price or tax changed
  since the quote), the draft is deleted at once and the answer is `409 unavailable`: nothing stays made.
- **One quote, one draft.** The kit's `placeOnce` claims the quote. Before creating, `draftOrders(query:
  "tag:\"bizplug-<key>\"")` finds a draft an earlier attempt made (its answer lost); one at the signed total is the
  answer, one at another total (its deletion failed) is deleted.
- **The shop confirms** by completing the draft in Shopify (Mark as paid, or Payment due later), and takes payment in
  store.

| order/1 state | Shopify |
| --- | --- |
| `requested` | draft `OPEN` or `INVOICE_SENT` |
| `accepted` | draft `COMPLETED`: an order, not yet fulfilled |
| `completed` | the order's `displayFulfillmentStatus` is `FULFILLED` (picked up) |
| `cancelled` | the draft deleted, or the order's `cancelledAt` set |

`DELETE /v1/order/{id}` deletes a draft that is still open (`draftOrderDelete`); a completed one answers `409`.

## What is verified, and what is not

**Read in Shopify's docs** (shopify.dev, API version 2026-10, December 2026): the client credentials grant (Dev
Dashboard apps installed on a store of the same organization, `expires_in` 86399, no `scope` parameter) and the end of
new legacy custom apps on 2026-01-01; `DraftOrderInput` (lineItems, email, note, tags, customAttributes, shippingAddress,
shippingLine, `reserveInventoryUntil`, `acceptAutomaticDiscounts`); `draftOrderCalculate` (needs `write_draft_orders`,
creates nothing) and `CalculatedDraftOrder` (`subtotalPriceSet`, `totalTaxSet`, `totalPriceSet`, `taxesIncluded`,
`taxLines`); `draftOrders(query:)` filtering by `tag`; `ProductVariant` (`price` Money, `availableForSale`,
`inventoryQuantity`, `inventoryPolicy`, `inventoryItem`, `selectedOptions`, `media`; `image` deprecated); money as a
Decimal string that may drop trailing zeros (`"21.4"`); query cost limits; THROTTLED errors.

**Built and tested here against a stand-in.** The stand-in answers the documented shapes; its tax is a stand-in's.

### Run on a development store

On 11 December 2026, against one Shopify development store with Shopify's sample products (15 active products, 3
collections, USD, prices without tax, no store address), a Dev Dashboard app of the store's own organization with
the four scopes, and API version 2026-10. Once from a machine (`run` in development mode, every request signed with
the development key) and once through BizPlug's portal and the adapter at `adapters.bizplug.ai/shopify`.

| Step | What answered |
| --- | --- |
| Connect | The client credentials grant gave a token (`expires_in` 86399) with the four scopes; the shop, its currency and its tax setting were read. In the portal: connected, and **Check the connection** passed. |
| Status, location | 15 products; the shop's name, currency and time zone. The address held the country only, as the store has none. |
| Menu | 15 products with variants, prices and stock counts, 3 collections. A tracked product out of stock and one with untracked inventory read as documented. |
| Search, collection | `q=snowboard`: 14 products, by Shopify's own search. `category=<collection id>`: 7 products. |
| Quote | Two lines (a variant twice, a product without variants once): the subtotal `draftOrderCalculate` gave, equal to the variants' prices, signed. No tax lines: see below. An unknown item answered `unknown_item`. |
| Order | A draft order at the signed total, with the tags, the note (pickup time in the shop's zone, phone), the custom attributes and the "Pickup in store" line at 0. Shopify's admin showed "Items reserved until" 24 hours later. The same quote ordered again answered the same order. |
| State, cancel | `requested` while the draft was open; `DELETE` deleted the draft in Shopify and the state read `cancelled`. |

What the run showed that the docs did not:

- **Protected customer data, Level 1, is needed** for `draftOrderCalculate` (and so for every quote), also on a
  development store. It is a setting of the app, not a scope: connect passes without it and the first quote fails.
  Connecting does not check it.
- **The customer's email is written with Level 1 alone** and shows on the draft. Reading it back needs Level 2, which
  the adapter never does.
- **The customer's name shows once the shop has an address.** The adapter sends the name on the shop's own address
  as the draft's shipping address. With no store address the draft showed neither (first run); after a store
  address was set (second run, the same day) the draft showed the customer's name over that address, and the
  customer linked by email. Reading the name back through the API needs Level 2, which the adapter never does.
- **No tax was calculated, with or without an address.** Shopify Tax was active, but the store collected in no
  state, and its admin read "Estimated tax: Not calculated" on both drafts. The **Collect in a new state** dialog
  under Taxes and duties > United States offered no state to pick on this development store, so a store that adds
  tax is still not run. Item 3 below is still open.
- **The pickup address has no state.** The store's address carries its state (`provinceCode`), but `order/1`'s
  location address has no field for it (`line1`, `line2`, `city`, `postal_code`, `country`), so customers see the
  street, city and ZIP code only.
- **An active product on no sales channel is listed** (item 8 below): the Admin API gave 15 active products where
  the store's own storefront endpoint answered 11 the same day.

Not run: a draft completed by the shop (`accepted`, `completed`), a store that adds tax (see above), the
`shop_not_permitted` error, a legacy `shpat_` token, rate limits, and the whole of it with a customer in ChatGPT or
Claude.

### To verify in a development store

A development store and a Dev Dashboard app are free and self-serve (a Shopify Partner or organization account).

1. ~~The client credentials grant on a merchant's own store and app, end to end~~ (run, see above); the
   `shop_not_permitted` error for a store outside the app's organization (the merchant must create the app in the
   store's own organization).
2. Whether `read_inventory` is needed for `inventoryQuantity` and `inventoryItem.tracked` (the docs name only
   `read_products`), and whether `read_orders` is needed for `draftOrder.order`.
3. **Tax at pickup:** whether `draftOrderCalculate` with the shop's address as `shippingAddress` and a 0 shipping line
   gives the tax Shopify charges at the store's point of sale, in the US (Shopify Tax), Canada and the EU; and whether a
   draft with no address at all would tax 0.
4. Whether the "Pickup in store" custom shipping line should instead be Shopify's local pickup delivery method (it
   is not settable on a draft order through the API, as far as the docs say), and how the draft shows in Orders >
   Drafts and on the POS.
5. Whether a tag search finds a draft created a moment ago (search indexing delay), which the retry relies on.
6. `reserveInventoryUntil`: the shop sees "Items reserved until" on the draft (run, see above); whether the stock
   count of another channel goes down while it holds is not checked.
7. `productsCount(query:)` and `collection_id:` in a product search; query cost for 25 × 25 with media.
8. Whether a product's `status: ACTIVE` is enough, or publication to a sales channel should also be required (a
   product active but on no channel would show here).
9. Whether `displayFulfillmentStatus` is the right "picked up" signal for local pickup orders, or the fulfillment
   order's status (`READY_FOR_PICKUP`) should map to `ready`.
10. Multi-currency (Shopify Markets): quotes are in the shop's currency only; presentment currencies are not used.
11. Rate limits: the GraphQL leaky bucket per app and store (THROTTLED answers `upstream_unavailable`).

## Not built

- `bizplug_checkout`: would need an order Shopify marks paid from BizPlug's charge (`draftOrderComplete` with a
  payment, or `orderMarkAsPaid`): to design with BizPlug's checkout.
- Shipping and local delivery (see `order/1` §9: a shipping rate depends on the full address).
- Discount codes and automatic discounts (`acceptAutomaticDiscounts: false`), gift cards, bundles, selling plans
  (subscriptions), and products with more than 25 variants in the menu (they can still be ordered).
- Several locations: stock is the total `inventoryQuantity`, the pickup address the shop's.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `SHOPIFY_API_VERSION` | default `2026-10` | The GraphQL Admin API version every call names. Shopify supports a version for a year: move it on each year. |

Use a durable store (`STORE_URL`) so instances share the 24-hour access tokens; without one each instance asks its own.
`node src/server.ts` runs the adapter alone.
