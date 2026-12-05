# BizPlug adapter contracts

An adapter connects a business's own system to its BizPlug plug-in by one **contract**: the HTTP calls BizPlug makes,
what each answers, and how a price is signed so nobody can change it on the way. Pick the contract by what the
business sells, not by its software: a salon on any scheduling tool is `appt/1`; a shop on any platform is `order/1`.

| Contract | What it sells | BizPlug industries | Reference adapters | Starter | Status |
| --- | --- | --- | --- | --- | --- |
| [`stay/1`](../../../../integrations/stay-1.md) ([OpenAPI](../../../../integrations/stay-1.openapi.json)) | Nights: units, a calendar, a signed quote, a hold or a request | Vacation rentals, hotels, B&Bs, campsites, every plug-in on the stay engine booked by the night | [Guesty](../../vacation-rentals/guesty/), [Hospitable](../../vacation-rentals/hospitable/), [Lodgify](../../vacation-rentals/lodgify/); in a pull request: Smoobu ([#56](https://github.com/msg2ai/bizplug-plugins/pull/56)), Beds24 ([#61](https://github.com/msg2ai/bizplug-plugins/pull/61)), Hostaway ([#63](https://github.com/msg2ai/bizplug-plugins/pull/63)), Cloudbeds ([#64](https://github.com/msg2ai/bizplug-plugins/pull/64)) | [stay-1](../starters/stay-1/) | **Live** |
| [`order/1`](order-1.md) ([OpenAPI](order-1.openapi.json)) | A basket: a menu or catalog (variants, SKUs, stock), a signed price, an order to collect or deliver | Restaurants, coffee shops, food delivery, ghost kitchens, grocery, retail, fashion, electronics, florists, subscription boxes (the order engine) | [Tilby](../../restaurants/tilby/), [Shopify](../../retail/shopify/), [WooCommerce](../../retail/woocommerce/); in a pull request: BigCommerce ([#65](https://github.com/msg2ai/bizplug-plugins/pull/65)), Odoo ([#66](https://github.com/msg2ai/bizplug-plugins/pull/66)), Foodics ([#67](https://github.com/msg2ai/bizplug-plugins/pull/67)), Loyverse ([#70](https://github.com/msg2ai/bizplug-plugins/pull/70)), Clover ([#71](https://github.com/msg2ai/bizplug-plugins/pull/71)), Lightspeed Restaurant ([#78](https://github.com/msg2ai/bizplug-plugins/pull/78)) | [order-1](../starters/order-1/) | DRAFT 0.2.0 |
| [`table/1`](table-1.md) ([OpenAPI](table-1.openapi.json)) | A table: open times, a signed slot, a reservation request | Restaurants, bars | [Tilby](../../restaurants/tilby/) (`tilby-tables`); in a pull request: resOS ([#68](https://github.com/msg2ai/bizplug-plugins/pull/68)) | [table-1](../starters/table-1/) | DRAFT |
| [`appt/1`](appt-1.md) ([OpenAPI](appt-1.openapi.json)) | Time: services, staff, open times, a signed slot, an appointment (instant, confirmed by the business, or on its own page), reschedule | The appointment engine's 30-odd industries: dental, medical, beauty, fitness, legal, tutoring, consulting, demos | [Cal.com](../../appointments/calcom/); in a pull request: SimplyBook.me ([#54](https://github.com/msg2ai/bizplug-plugins/pull/54)), Acuity Scheduling ([#57](https://github.com/msg2ai/bizplug-plugins/pull/57)), Calendly ([#62](https://github.com/msg2ai/bizplug-plugins/pull/62)), Zoho Bookings ([#69](https://github.com/msg2ai/bizplug-plugins/pull/69)), Mindbody ([#72](https://github.com/msg2ai/bizplug-plugins/pull/72)), NexHealth ([#73](https://github.com/msg2ai/bizplug-plugins/pull/73)), HubSpot Meetings ([#74](https://github.com/msg2ai/bizplug-plugins/pull/74)), Open Dental ([#75](https://github.com/msg2ai/bizplug-plugins/pull/75)), Dentally ([#76](https://github.com/msg2ai/bizplug-plugins/pull/76)), Zenoti ([#77](https://github.com/msg2ai/bizplug-plugins/pull/77)), Boulevard ([#79](https://github.com/msg2ai/bizplug-plugins/pull/79)) | [appt-1](../starters/appt-1/) | DRAFT |
| [`quote/1`](quote-1.md) ([OpenAPI](quote-1.openapi.json)) | A priced job: services and how each is priced, a signed estimate or "needs a visit", a request the business prices | Cleaning, plumbing, electricians, HVAC, landscaping, pest control, moving, solar, catering (the quote engine) | [Jobber](../../home-services/jobber/); in a pull request: ServiceM8 ([#55](https://github.com/msg2ai/bizplug-plugins/pull/55)) | [quote-1](../starters/quote-1/) | DRAFT |
| [`activity/1`](activity-1.md) ([OpenAPI](activity-1.openapi.json)) | A product on a date, often at a start time, per ticket category, with limited places | Tour operators, travel, theme parks, museums, sports teams, cruise lines, shows, nightlife, events (stay engine, `span: "single"`) | [Bókun](../../tours-activities/bokun/); in a pull request: Rezdy ([#58](https://github.com/msg2ai/bizplug-plugins/pull/58)) | [activity-1](../starters/activity-1/) | DRAFT |
| [`rental/1`](rental-1.md) ([OpenAPI](rental-1.openapi.json)) | Something for a range of time, by the hour, day or week: resources, availability, a signed rental quote, a booking | Equipment and bike hire, car rental, coworking, event rentals (stay engine, `span: "days"`/hours) | [Booqable](../../rentals/booqable/); in a pull request: Checkfront ([#60](https://github.com/msg2ai/bizplug-plugins/pull/60)) | [rental-1](../starters/rental-1/) | DRAFT |
| [`track/1`](track-1.md) ([OpenAPI](track-1.openapi.json)) | Records: a public directory, a verified look-up, a request and its state (no price, no offer) | Chambers of commerce, associations, nonprofits, directories, property management, utilities, government, transit, pharmacies (the track engine) | [Wild Apricot](../../associations/wildapricot/); in a pull request: Airtable ([#59](https://github.com/msg2ai/bizplug-plugins/pull/59)) (`airtable-members`) | [track-1](../starters/track-1/) | DRAFT |

**Reference adapters** are the ones in this repository, each in its industry's folder. Those marked "in a pull
request" are not merged yet: their code is in that pull request until it is merged. None
of them is deployed or listed: each listing file waits in its adapter's own `listing/` folder.

**DRAFT** means the contract may still change: each draft is the reference its first adapters are built against, so
BizPlug's side can be written against something that already runs. The listing check ([check-listing.ts](../../../../integrations/check-listing.ts))
knows every contract here. `order/1` is called by the order engine's plug-ins from plug-in version 0.99.0; no plug-in
calls the other drafts yet. **Live** means BizPlug calls it today and accepts listings.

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

## Build one

```bash
node kit/bin/new.ts acme --contract appt/1          # a complete adapter for an imaginary system, tests passing
node kit/bin/conform.ts <base_url> --contract appt/1 --dev --field api_key=...   # check a running adapter
```

The whole path, from one command to a pull request, is in the guide:
[Build an adapter in an afternoon](../GUIDE.md#build-an-adapter-in-an-afternoon). Which systems are worth an adapter
next, and by which contract: [PLATFORMS.md](../../PLATFORMS.md).
