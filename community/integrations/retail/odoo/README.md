# Odoo adapter (DRAFT reference for `order/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** An adapter for businesses that sell from [Odoo](https://www.odoo.com)'s
Sales app (shops, florists, delis, grocers, furniture and electronics stores) by the
[`order/1`](../../kit/contracts/order-1.md) DRAFT contract, on the [kit](../../kit/README.md).
BizPlug's listing check accepts `order/1`, a business can connect an `order/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), and the plug-in then uses it when answering customers. But this
adapter is deployed and listed, but nothing here has run against a real Odoo database: every test runs against a stand-in built from
Odoo's documented External API. See [Verify against a real account](#verify-against-a-real-account).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`odoo.json`](listing/odoo.json) | `order/1` | `<ADAPTER_BASE_URL>/odoo` | Its saleable Odoo products (variants with their attributes, prices, internal categories) in the plug-in, quotes taxed as Odoo taxes them and signed, and pickup orders that reach Odoo as quotations the business confirms |

BizPlug runs this adapter at `https://adapters.bizplug.ai/odoo`. Its listing is published as `community/integrations/odoo.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first.

**Why `retail/`.** Odoo serves many of the order engine's industries at once; like Shopify and WooCommerce it sits under
the broadest of them. A restaurant on Odoo's Point of Sale is not served here (see [Not built](#not-built)).

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/retail/odoo
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Odoo, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against a real Odoo, on your machine
```

## What a business needs

- **Odoo with the Sales app**, on Odoo Online, odoo.sh or its own server, version 17, 18 or 19 (or later).
- **Access to Odoo's external API.** On odoo.com it is only on the **Custom** pricing plan: Odoo's documentation says
  it is not available on One App Free or Standard. Self-hosted and odoo.sh databases have it.
- **A user the adapter acts as**, with Sales rights (read products, taxes and the company; create contacts and
  quotations), and an **API key** of that user. Orders appear as made by this user; a dedicated user ("BizPlug") makes
  them easy to find.
- **Products** marked *Can be sold*, with their sales price and customer taxes set, in the user's company.

## How to connect

1. In Odoo, signed in as that user: avatar > **My Preferences** (or My Profile) > **Account Security** > **New API Key**.
   Give it a name and a duration and copy the key: Odoo shows it once. Odoo 19 keys last at most three months: make
   a new one and connect again before it runs out.
2. In BizPlug, `connect.kind: "fields"`:

| Field | | |
| --- | --- | --- |
| `odoo_url` | required | The address you open Odoo at: `mycompany.odoo.com`, `https://erp.example.com`. Only `https` is accepted, and only that host is ever called; any path is dropped. |
| `api_key` | required | The user's API key. Sealed in the connection token; the adapter keeps no copy. |
| `database` | Odoo 17/18, or several databases | The database name. Sent as `X-Odoo-Database` on Odoo 19, the `db` argument on 17/18. |
| `login` | Odoo 17/18 | The user's login (usually an email), for `common.authenticate`. |
| `pickup_hours` | optional | `mon-fri 09:00-18:00; sat 10:00-16:00` in the user's time zone (Odoo's API has no shop hours the adapter reads). Without it any time is quoted and the business confirms each order. |
| `lead_minutes` | default 60 | The shortest time from now an order can be picked up. |

**Which API.** Connecting first tries Odoo's **JSON-2 API** (Odoo 19 and later): `POST <url>/json/2/res.users/context_get`
with `Authorization: bearer <key>`, which answers the user id and time zone. Where `/json/2` does not exist (404), it
uses the **JSON-RPC API** of Odoo 17 and 18: `common.authenticate(db, login, key, {})` for the user id, then
`object.execute_kw(db, uid, key, model, method, args, kwargs)` for every call. Odoo removes `/jsonrpc` in Odoo 22 (fall
2028) and in Odoo Online 21.1 (winter 2027), so a database that moves to 19 or later moves to JSON-2 when it connects
again.

Connecting then reads the user's company (`res.users.company_id`; its name, address, country code, phone, website and
currency), checks that Odoo's `decimal_places` for the currency are the contract's minor unit, and that the company has
a product to sell. The connection token holds the address, database, key, transport and these settings.

## How Odoo maps to `order/1`

**Menu.** `product.product` `search_read` with `sale_ok`, `active` and the user's company (or none), ordered by name, up
to 1,000 variants (200 for a search):

| order/1 | Odoo |
| --- | --- |
| item | a product template (`product_tmpl_id`); `id` is the template's id |
| variants | its variants (`product.product`): `id` the product's id, `name` and `attributes` from `product_template_variant_value_ids` (`product.template.attribute.value`: `name`, `attribute_id`), `sku` its `default_code` |
| item without variants | a template with one variant and no attribute values: sold as that product |
| `price` | `lst_price` (sales price plus the variant's extra) in minor units exactly (`10.005` EUR has no price) |
| `prices_include_tax` | as most of the taxed products are; a product taxed the other way has no price |
| `tax_rate` | its customer tax's percentage, when it has exactly one |
| categories | the internal category (`categ_id`), named by its last part |
| `truncated` | more than 1,000 variants, or more than 500 templates |
| `stock`, `option_groups`, `allergens`, `image_urls` | not set: Odoo's sales orders do not stop at zero stock; attribute extras are variants, not add-ons; Odoo has no allergen field; product images are served only to signed-in users unless published |

`?q=` searches `name` and `default_code` (`ilike`, without wildcards), `?category=` is `categ_id child_of <id>`.

**Quote** (`POST /v1/quote`), which creates nothing in Odoo: the basket's products are read again, priced from
`lst_price`, and taxed from their customer taxes (`taxes_id`, `account.tax`) of the connection's company, as Odoo works
out percentages: a tax included in the price is `price × rate / (100 + Σ rates)`, an added one `price × rate / 100`,
rounded half up per line or once per tax over the order, as the company's `tax_calculation_rounding_method` says.
Only percentage taxes that do not change the next tax's base (`include_base_amount: false`) are priced; a fixed, group
or code tax, a basket mixing included and added taxes, or an unknown rounding method answer `unknown` or `no_price`,
never a guessed figure.

**Order** (`POST /v1/order`, `host_confirms` only): `sale.order` `create`, a **quotation** (state `draft`) the business
sees under Sales > Quotations:

- `partner_id`: the contact with the customer's email (`=ilike`), or a new contact (name, email, phone).
- `order_line`: each product with its quantity and `price_unit` set to the signed unit price (a line's note added to
  its description), and a note line (`display_type: "line_note"`) with the pickup time in the user's zone, the
  customer's note and phone.
- `client_order_ref` `bizplug-<offer key>`, `origin` `BizPlug`, `commitment_date` the pickup time, `company_id`.
- **The signed total.** Odoo's own `amount_total` is read back; if it is not the signed total (a fiscal position,
  a tax changed, a price Odoo recomputed) the quotation is deleted (`unlink`) and the answer is `409 unavailable`.
- **One quote, one quotation.** The kit's `placeOnce` claims the quote; before creating, `search_read` on
  `client_order_ref` finds a quotation an earlier attempt made.
- **The business confirms** it in Odoo (Confirm) and takes payment at pickup.

| order/1 state | Odoo `sale.order` |
| --- | --- |
| `requested` | `draft` or `sent` (a quotation) |
| `accepted` | `sale` (or `done` before Odoo 17): a confirmed order |
| `completed` | `delivery_status` `full`, where the Inventory app is installed |
| `cancelled` | `cancel`, or the record deleted |

`DELETE /v1/order/{id}` calls `action_cancel` (with `disable_cancel_warning`) while the order is still a quotation; a
confirmed order answers `409`.

## What is verified, and what is not

**Read in Odoo's documentation** (External API, 19.0 and 18.0, December 2026): the JSON-2 endpoint
`POST /json/2/<model>/<method>`, `Authorization: bearer`, `X-Odoo-Database` only when needed, named arguments with
`ids` and `context`, errors as 4xx/5xx with `{ name, message, arguments, context, debug }` and 401 for a bad key;
`res.users/context_get` for the user id; API keys made under Account Security, at most three months; external API only
on the Custom plan on odoo.com; `/xmlrpc`, `/jsonrpc` removed in Odoo 22 and Odoo Online 21.1; `common.authenticate(db,
username, password, {})` and `execute_kw(db, uid, password, model, method, args, kwargs)`; `search_read` with domain,
fields and limit; `create`.

**Not in those pages, from Odoo's models as commonly documented, unverified here:** the JSON-RPC envelope
(`{"jsonrpc":"2.0","method":"call","params":{"service","method","args"}}` and `error.data.name`); the field names
`lst_price`, `taxes_id`, `product_template_variant_value_ids`, `account.tax` `amount_type`/`amount`/`price_include`/
`include_base_amount` (`price_include` is computed from `price_include_override` since Odoo 18),
`res.company.tax_calculation_rounding_method`, `sale.order` `state` values, `client_order_ref`, `commitment_date`,
`delivery_status` (Inventory), `display_type: "line_note"`; which HTTP status JSON-2 gives a `UserError`; whether
`create` with `vals_list` answers a list of ids on both APIs (the adapter takes either).

### Verify against a real account

A free trial database (`demo.odoo.com/start`, or a local Odoo 17/18/19 in Docker) is enough; Odoo Online trials may
not open the external API (Custom plan).

1. Connect by JSON-2 on Odoo 19 and by JSON-RPC on Odoo 17 and 18; a wrong key, an expired key, a wrong database.
2. Whether `/json/2/...` on Odoo 17/18 answers 404 (the switch to JSON-RPC relies on it), also behind a proxy.
3. The read rights a Sales user needs for `res.company`, `res.currency`, `account.tax` and `product.template.attribute.value`.
4. **Tax:** that the quote's figures equal `amount_tax`/`amount_total` of the quotation Odoo makes, for an included VAT
   (EU), added sales taxes (US) and both rounding methods; and that `price_include` reads correctly on Odoo 18/19.
5. **Price:** that a `price_unit` given in `create` is kept (a pricelist does not replace it), and what a customer's
   fiscal position does to a new or an existing contact.
6. That matching a contact by email is wanted (or a dedicated "BizPlug customers" tag should be used).
7. `action_cancel` on a draft returns no wizard with `disable_cancel_warning`, on 17, 18 and 19.
8. `delivery_status` values (`pending`, `started`, `partial`, `full`) and whether `full` is right for a pickup.
9. Multi-company: products with another company, a user whose default company is not the shop's.
10. Rate limits on Odoo Online (none documented).

## Not built

- `bizplug_checkout`: would need a payment recorded in Odoo (`account.payment`, or confirming and invoicing): to design
  with BizPlug's checkout.
- Delivery and shipping (delivery carriers, `sale_stock`), pricelists and discounts (`price_unit` is the sales price),
  optional products, product images, stock counts.
- Odoo **Point of Sale** (`pos.order`) for restaurants: a POS order belongs to a session and is paid at the till; a
  restaurant on Odoo is better served by a `table/1`/`order/1` adapter for the POS, not built here.
- Odoo 16 and earlier (JSON-RPC works the same, but state `done` and field names were not checked).

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)); it reads no variable of its own. It keeps
nothing between calls, so it runs without a store. `node src/server.ts` runs the adapter alone.
