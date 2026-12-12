# BizPlug adapter contracts

An adapter connects a business's own system to its BizPlug plug-in by one **contract**: the HTTP calls BizPlug makes,
what each answers, and how a price is signed so nobody can change it on the way. Pick the contract by what the
business sells, not by its software: a salon on any scheduling tool is `appt/1`; a shop on any platform is `order/1`.

| Contract | What it sells | BizPlug industries | Reference adapters | Starter | Status |
| --- | --- | --- | --- | --- | --- |
| [`stay/1`](../../../../integrations/stay-1.md) ([OpenAPI](../../../../integrations/stay-1.openapi.json)) | Nights: units, a calendar, a signed quote, a hold or a request | Hotels (hospitality), vacation rentals, casinos' rooms: the stay engine booked by the night | [Guesty](../../vacation-rentals/guesty/), [Hospitable](../../vacation-rentals/hospitable/), [Lodgify](../../vacation-rentals/lodgify/), [Smoobu](../../vacation-rentals/smoobu/), [Beds24](../../vacation-rentals/beds24/), [Hostaway](../../vacation-rentals/hostaway/), [Cloudbeds](../../hospitality/cloudbeds/), [Channex](../../hospitality/channex/) (not listed yet), [OwnerRez](../../vacation-rentals/ownerrez/) (not listed yet) | [stay-1](../starters/stay-1/) | **Live** |
| [`order/1`](order-1.md) ([OpenAPI](order-1.openapi.json)) | A basket: a menu or catalog (variants, SKUs, stock), a signed price, an order to collect or deliver | Restaurants, coffee shops, food delivery, ghost kitchens, grocery, retail, fashion, electronics, florists, subscription boxes (the order engine) | [Tilby](../../restaurants/tilby/), [Foodics](../../restaurants/foodics/), [Loyverse](../../restaurants/loyverse/), [Clover](../../restaurants/clover/), [Lightspeed Restaurant](../../restaurants/lightspeed-restaurant/), [Shopify](../../retail/shopify/), [WooCommerce](../../retail/woocommerce/), [BigCommerce](../../retail/bigcommerce/), [Odoo](../../retail/odoo/) | [order-1](../starters/order-1/) | DRAFT 0.2.0 |
| [`table/1`](table-1.md) ([OpenAPI](table-1.openapi.json)) | A table: open times, a signed slot, a reservation request | Restaurants and bars, as a second partner integration beside `order/1` (from plug-in 0.102.0) | [Tilby](../../restaurants/tilby/) (`tilby-tables`), [resOS](../../restaurants/resos/) | [table-1](../starters/table-1/) | DRAFT |
| [`appt/1`](appt-1.md) ([OpenAPI](appt-1.openapi.json)) | Time: services, staff, open times, a signed slot, an appointment (instant, confirmed by the business, or on its own page), reschedule | The appointment engine's 30-odd industries: dental, medical, beauty, fitness, legal, tutoring, consulting, demos | [Cal.com](../../appointments/calcom/), [SimplyBook.me](../../appointments/simplybook/), [Acuity Scheduling](../../appointments/acuity/), [Calendly](../../appointments/calendly/), [Zoho Bookings](../../appointments/zoho-bookings/), [HubSpot Meetings](../../appointments/hubspot-meetings/), [Mindbody](../../wellness/mindbody/), [Zenoti](../../wellness/zenoti/), [Boulevard](../../wellness/boulevard/), [Vagaro](../../wellness/vagaro/), [NexHealth](../../dental/nexhealth/), [Open Dental](../../dental/opendental/), [Dentally](../../dental/dentally/) | [appt-1](../starters/appt-1/) | DRAFT |
| [`quote/1`](quote-1.md) ([OpenAPI](quote-1.openapi.json)) | A priced job: services and how each is priced, a signed estimate or "needs a visit", a request the business prices | Cleaning, plumbing, electricians, HVAC, landscaping, pest control, moving, solar, catering (the quote engine) | [Jobber](../../home-services/jobber/), [ServiceM8](../../home-services/servicem8/) | [quote-1](../starters/quote-1/) | DRAFT |
| [`activity/1`](activity-1.md) ([OpenAPI](activity-1.openapi.json)) | A product on a date, often at a start time, per ticket category, with limited places | Tour operators, travel, theme parks, museums, sports teams, cruise lines, bars and nightlife, wedding services (stay engine, `span: "single"`) | [Bókun](../../tours-activities/bokun/), [Rezdy](../../tours-activities/rezdy/) | [activity-1](../starters/activity-1/) | DRAFT |
| [`rental/1`](rental-1.md) ([OpenAPI](rental-1.openapi.json)) | Something for a range of time, by the hour, day or week: resources, availability, a signed rental quote, a booking | Car rental, coworking, events and venues (stay engine, `span: "days"`); equipment, bike or court hire through one of these plug-ins | [Booqable](../../rentals/booqable/), [Checkfront](../../rentals/checkfront/) | [rental-1](../starters/rental-1/) | DRAFT |
| [`track/1`](track-1.md) ([OpenAPI](track-1.openapi.json)) | Records: a public directory, a verified look-up, a request and its state (no price, no offer) | Chambers of commerce, associations, nonprofits, directories, property management, utilities, government, transit, pharmacies (the track engine) | [Wild Apricot](../../associations/wildapricot/), [Airtable](../../associations/airtable-members/) (`airtable-members`) | [track-1](../starters/track-1/) | DRAFT |
| [`payment/1`](payment-1.md) ([OpenAPI](payment-1.openapi.json)) | A payment: a page on the business's own payment account, a signed receipt, a refund | None yet: BizPlug does not call it, and the listing check does not accept it | [example/payment.ts](../example/payment.ts) (a stand-in payment system) | none | DRAFT 0.1.0 |
| [`identity/1`](identity-1.md) ([OpenAPI](identity-1.openapi.json)) | Proof, not a sale: an agent's credential, the person's delegation to it and a fresh presentation, checked against one challenge; or a person's sign-in on a page behind the adapter, with the profile fields asked; a signed result | None yet: BizPlug does not call it, and the listing check does not accept it | [example/identity.ts](../example/identity.ts), [example/identity-signin.ts](../example/identity-signin.ts), [OpenID Connect](../../identity/oidc/) (a stand-in provider only) | none | DRAFT 0.2.0 |
| [`lead/1`](lead-1.md) ([OpenAPI](lead-1.openapi.json)) | Nothing: a person who asked for something, handed to the business's own system (a CRM, a help desk) as their record with one message, once, with nothing read back | None yet: BizPlug does not call it, and the listing check does not accept it. BizPlug sends requests to some systems itself, by destinations a business sets up in the portal; `lead/1` is for a system it has no destination for | [Twenty](../../mcp-servers/twenty/) (over Twenty's own MCP server; stand-in only), [example/lead.ts](../example/lead.ts) (a stand-in system) | none | DRAFT 0.1.0 |

**Reference adapters** are the ones in this repository, each in its industry's folder, all merged. BizPlug runs them at
`https://adapters.bizplug.ai/<id>`; a listed one has its listing published as `community/integrations/<id>.json` (see
[PLATFORMS.md](../../PLATFORMS.md) for which), and the draft stays in its adapter's own `listing/` folder.

**DRAFT** means the contract may still change: each draft is the reference its first adapters are built against, so
BizPlug's side can be written against something that already runs. The listing check ([check-listing.ts](../../../../integrations/check-listing.ts))
knows every contract here. From plug-in version 0.100.0 a business connects the one contract its industry's engine
sells by, under Partner integrations in the portal: `order/1` is used when the plug-in answers customers from plug-in
version 0.99.0 and `appt/1` from 0.100.0; `quote/1`, `activity/1`, `rental/1` and `track/1` from 0.101.0
([every contract and its plug-in version](../COMPATIBILITY.md)); a restaurant connects `table/1` as a second integration beside `order/1`, used from plug-in version 0.102.0. **Live** means BizPlug calls it
today and accepts listings.

## What every contract shares

Every contract after `stay/1` follows it wherever it can, and the kit does that part the same way for all of them:
`BizPlug-Contract` header, BizPlug's request signature, the sealed connection token, `/v1/connect`,
`/v1/connect/token`, `/v1/status`, the key set at `/.well-known/jwks.json`, the error format
`{ "error": { "code", "message" } }`, the deadlines and the size limits. A contract that sells something signs its
offer with the adapter's key (EdDSA, valid at most 15 minutes, `kit/src/offers.ts`) and makes one booking from one
offer (`placeOnce`, `kit/src/once.ts`). Local times across daylight-saving changes are `kit/src/zone.ts`.

| Contract | Kit module | Serve it with | Offer kind |
| --- | --- | --- | --- |
| `stay/1` | `src/stay.ts`, `src/kit.ts` | `createStayApp` | `verified_stay_offer` |
| `order/1` | `src/order.ts`, `src/hours.ts` | `createOrderApp` | `order_offer` |
| `table/1` | `src/table.ts` | `createTableApp` | `table_offer` |
| `appt/1` | `src/appt.ts` | `createApptApp` | `appt_offer` |
| `quote/1` | `src/quote.ts` | `createQuoteApp` | `quote_offer` |
| `activity/1` | `src/activity.ts` | `createActivityApp` | `activity_offer` |
| `rental/1` | `src/rental.ts` | `createRentalApp` | `rental_offer` |
| `track/1` | `src/track.ts` | `createTrackApp` | none |
| `payment/1` | `src/payment.ts` | `createPaymentApp` | none (a signed receipt) |
| `identity/1` | `src/identity.ts`, `src/identity-session.ts` | `createIdentityApp` | none (a signed result) |
| `lead/1` | `src/lead.ts` | `createLeadApp` | none (nothing is priced) |

**The other side may be an MCP server.** A contract says how BizPlug calls an adapter, not how the adapter reaches the
business's system. Where that system offers an MCP server instead of a REST API, the adapter calls its tools with the
kit's `McpClient` (`kit/src/mcp.ts`) and sits in [mcp-servers/](../../mcp-servers/README.md), a folder for those
adapters whatever their industry.

## Build one

```bash
node kit/bin/new.ts acme --contract appt/1          # a complete adapter for an imaginary system, tests passing
node kit/bin/conform.ts <base_url> --contract appt/1 --dev --field api_key=...   # check a running adapter
```

The whole path, from one command to a pull request, is in the guide:
[Build an adapter in an afternoon](../GUIDE.md#build-an-adapter-in-an-afternoon). Which systems are worth an adapter
next, and by which contract: [PLATFORMS.md](../../PLATFORMS.md).
