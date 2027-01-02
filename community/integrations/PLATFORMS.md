# Platforms BizPlug adapters can connect to

Researched December 2026. A catalog for engineers choosing which adapter to build next. How to build one: [kit/GUIDE.md](kit/GUIDE.md).

**Read this first: how much to trust a row.**

- **[V]** read in the vendor's official docs during this research. **[S]** secondary source only (search summary, aggregator, help page, blog). **[?]** not found or not reachable.
- Many vendor doc sites could not be fetched during this pass (DNS failures, 403/401, index-only pages), so most rows lean on [S]. Treat [S] and [?] as leads to confirm before you start, not as facts. Plans, prices and approval rules change; check the vendor page the same day you start.
- Status: **buildable now** = self-serve credential plus docs enough to build and test against a stand-in or a free/trial account. **on request** = you must ask the vendor (email, form, support) or a plan upgrade is needed before you get a credential or sandbox. **partner-only** = signed agreement or approval program first. **avoid** = no API, shut down, or not for customers.
- "Fits" names the contract. `stay/1` (live), and the DRAFT contracts in [kit/contracts/](kit/contracts/README.md): `order/1`, `table/1`, `appt/1`, `quote/1`, `activity/1`, `rental/1` and `track/1`. Their reference adapters are listed there and in the line below. "needs new contract" means the platform's shape was not covered when this was researched (see [Contract gaps](#contract-gaps)); `activity/1`, `rental/1` and `track/1` have been drafted since.
- Regions: BizPlug has clients in Qatar, Italy and the US. Where a platform is not available there, the row says so.
- Evidence and longer notes live outside the repo (per-engine research files); each row's docs link is the place to re-verify.

**Already built, so not in the wanted list.** All merged on main, each in its folder under `community/integrations/` (BizPlug runs them at `https://adapters.bizplug.ai/<id>`, except Jobber, Lightspeed Restaurant, Square, Mindbody and Open Dental, which are not started until BizPlug has their settings; 33 are listed as `community/integrations/<id>.json`): Guesty, Lodgify, Hospitable, Smoobu, Beds24, Hostaway (`vacation-rentals/`) and Cloudbeds (`hospitality/`), stay/1; Channex (`hospitality/channex`, stay/1: a channel manager, merged as code only, not run or listed yet); OwnerRez (`vacation-rentals/ownerrez`, stay/1: a personal access token for one's own account, merged as code only, not run against a real account or listed yet; many accounts on one address need its OAuth app); Tilby (`restaurants/tilby`, order/1 and table/1); Foodics, Loyverse, Clover, Lightspeed Restaurant (`restaurants/`), Shopify, WooCommerce, BigCommerce, Odoo (`retail/`), order/1; Square (`restaurants/square`, order/1: menu, signed prices with taxes and discounts, pickup orders paid on Square's own page; code only, run on Square's sandbox but not with a real shop, not listed yet, and it needs a Square application of BizPlug's); resOS (`restaurants/resos`), table/1; Cal.com, SimplyBook.me, Acuity Scheduling, Calendly, Zoho Bookings, HubSpot Meetings (`appointments/`), Mindbody, Zenoti, Boulevard, Vagaro (`wellness/`), NexHealth, Open Dental, Dentally (`dental/`), appt/1; Jobber, ServiceM8 (`home-services/`), quote/1; Bókun, Rezdy (`tours-activities/`), activity/1; Booqable, Checkfront (`rentals/`), rental/1; Wild Apricot, Airtable, as `airtable-members`, and Google Sheets, as `google-sheets-members` (`associations/`; not run or listed yet: it needs an OAuth client of BizPlug's), track/1.

## Wanted adapters: build one (best first)

Ranked by reach (users, and fit for Qatar/Italy/US) times how buildable it is today. Platforms already built (above) are left out.

| # | Platform | Engine | Contract | Why it is here | Check first |
| --- | --- | --- | --- | --- | --- |
| 1 | **Square Appointments** | appt | appt/1 | Fully self-serve, free sandbox with 10 test accounts; the best catalog (prices and images) [V]. Orders are built (`restaurants/square`): its sign-in, locations and catalog reading are there to start from. | Not in Italy or Qatar [V/S]; Appointments writes need a paid Plus/Premium plan [V]. |
| 2 | **Google Sheets** | track | track/1 | Built, as a DRAFT: `associations/google-sheets-members`. Universal fallback for the small-org long tail, next to Airtable; free to test [V]. | Run against a real account; a few cases are left to try ([what is verified](associations/google-sheets-members/README.md#what-is-verified-and-what-is-not)). |
| 3 | **Cliniko** | appt | appt/1 | Per-user API key, self-serve [V]; clinics. | Regional shards (au1 etc.) go in the sealed token [V]; trial [?]. |
| 4 | **PrestaShop** | order | order/1 | Merchant enables the webservice [V]; EU strong [S]. | Self-hosted: the shop URL goes in the token; totals are computed locally. |
| 5 | **Ecwid** | order | order/1 | Custom app secret token or OAuth [V]. | No test mode: use a spare store [V]; plan gate [?]. |
| 6 | **Zid** | order | order/1 | Self-serve Partner Dashboard app, draft orders [V]; KSA and MENA, the nearest open option to Qatar [S]. | OAuth2 plus `X-Manager-Token`, both rotate [V]; payment only through a ZidPay link. |
| 7 | **Mews** | stay | stay/1, no change | Public demo at `api.mews-demo.com` [V]; EU strong [S]. | Production needs certification [V]; a BizPlug-level ClientToken plus a per-business AccessToken. |
| 8 | **Pretix** | activity | activity/1 | Token from team settings, hosted or self-hosted [V]; EU, usable in Italy [S]. | A test-mode event [?]; `simulate` as the quote step. |
| 9 | **Microsoft Bookings** | appt | appt/1 | Graph API on M365 Business Premium [V]; global per tenant. | Tenant admin consent; shared bookings only [V]. |

Next in line: Lightspeed Retail X-Series (order/1), Open311 (track/1, open standard), HubSpot CRM and Pipedrive (quote/1 fallback), OfficeRnD (coworking), Housecall Pro and Zuper (quote/1), AirLabs/AviationStack (airlines, track/1).

## appt (32 industries)

Contract appt/1: services with price (and image where the vendor has one), slots, create booking, status, cancel, webhooks.

| Platform | Fits | Access | Auth | Sandbox | Regions | Status | Docs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Cal.com | appt/1 (reference) | Self-serve API key; most endpoints list Teams/Orgs plan [V] | Bearer `cal_...` key, or OAuth [V] | Test keys exist [V] | Global, self-host possible | built: `appointments/calcom` | [docs](https://cal.com/docs/api-reference/v2/introduction) |
| Calendly | appt/1 | Personal token (admin/owner) or OAuth app [V] | Bearer / OAuth2 [V] | None documented [?] | Global | built: `appointments/calendly` | [docs](https://developer.calendly.com) |
| Zoho Bookings | appt/1 | Self-serve OAuth client in Zoho API console; plan gate [?] | OAuth2 `Zoho-oauthtoken` [V] | None documented; Free plan has an API quota [V] | 8 data centers incl. EU, India, Saudi Arabia [V] | built: `appointments/zoho-bookings` | [docs](https://www.zoho.com/bookings/help/api/v1/) |
| Cliniko | appt/1 (clinics) | Per-user API key, self-serve [V] | Basic, key as username [V] | Free trial [?] | Regional shards (au1 etc.) [V] | buildable now | [docs](https://docs.api.cliniko.com/developer-portal) |
| Square Appointments | appt/1 (best catalog: prices + images) | Self-serve; writes need paid Plus/Premium [V] | OAuth or personal access token [V] | Square Sandbox [V] | US, CA, AU, UK, ES [S]; not Italy or Qatar | buildable now (US/UK/ES) | [docs](https://developer.squareup.com/docs/bookings-api/what-it-is) |
| Mindbody | appt/1 (classes and appointments) | Self-serve dev account; live needs approval and per-site activation [S] | `Api-Key` + `SiteId` headers [S] | Free sandbox SiteId -99 [S] | Global, US-heavy | built: `wellness/mindbody` | [docs](https://developers.mindbodyonline.com/PublicDocumentation/V6) |
| Acuity Scheduling | appt/1 | Self-serve key; top plan only [S] | Basic (user id + key) or OAuth2 [V] | None documented [?] | Global (US-hosted) | built: `appointments/acuity` | [docs](https://developers.acuityscheduling.com) |
| SimplyBook.me | appt/1 | API plugin + key in admin; plan unconfirmed [?] | JSON-RPC `getToken` (company login + key) [V] | None documented [?] | Global, EU/Asia hosts [S] | built: `appointments/simplybook` | [docs](https://simplybook.me/en/api/developer-api) |
| Microsoft Bookings | appt/1 (shared bookings only) | Tenant admin consent; M365 Business Premium [V] | Entra OAuth [V] | M365 dev tenant [?] | Global (per tenant) | buildable now (consent hurdle) | [docs](https://learn.microsoft.com/en-us/graph/api/resources/booking-api-overview) |
| Zenoti | appt/1 | API key via "backend app" onboarding [V]; plan gate [?] | Key then 24 h access token with refresh [V] | None mentioned [V] | Global, strong Middle East/India [S] | built: `wellness/zenoti` | [docs](https://docs.zenoti.com/) |
| Phorest | appt/1 (salons) | Email api-requests@phorest.com with account number [S] | HTTP Basic issued by support [S] | [?] | EU and US/AU gateways [S] | on request | [docs](https://developer.phorest.com/docs/common-api-use-cases) |
| Vagaro | appt/1 (read-only: no booking API, partner_link) | Request in account Developers section; manual review; paid plan [S] | Client ID + secret for an access token [V] | [?] | US-centric | built: `wellness/vagaro` | [docs](https://docs.vagaro.com/public/reference/api-introduction) |
| Boulevard | appt/1 | Client API gated to Enterprise tier [S] | Business ID + API key, GraphQL [S] | Dev sandbox [S] | US | built: `wellness/boulevard` | [docs](https://developers.joinblvd.com/2020-01/client-api/overview) |
| Pabau | appt/1 (med-spa) | Docs hub public; key from account [?] | Account key (sources conflict) [S] | [?] | UK/EU/ME [?] | on request | [docs](https://support.pabau.com/en/pabau2/how-to-access-the-pabau-api-documentation) |
| Glofox (ABC) | appt/1 (classes) | Email apiactivation@abcfitness.com [S] | Branch ID + key + token headers [S] | [?] | Global | on request | [docs](https://api-portal.glofox.com/api-portal/) |
| Wodify / Pike13 / TeamUp / Momence | appt/1 (classes) | Tier- or application-gated; details mostly [S] | Key or OAuth [S] | [?] | US-heavy (TeamUp UK/EU) | on request | [Wodify](https://docs.wodify.com/docs/getting-started), [Pike13](https://www.pike13.com/api-developer-center), [TeamUp](https://goteamup.com/features/teamup-api) |
| Setmore | appt/1 | Email api@setmore.com; Pro plan [V] | OAuth2 [V/S] | None, live accounts only [V] | Global [?] | on request | [docs](https://www.setmore.com/developers) |
| Timely | appt/1 (salons) | Admin-generated key [V]; plan [?] | API key [V] | [?] | [?] | on request | [docs](https://www.timely.com/api/) |
| Clio Manage | calendar entries only (legal) | Free dev account after intake review [V] | OAuth2 [V] | Dev account [V] | US, CA, EU, AU instances | on request; not a slot engine | [docs](https://docs.developers.clio.com) |
| Dentally | appt/1 (dental) | Access process unknown [?] | OAuth-like scopes (weak) | Sandbox host [V] | UK, APAC, CA | built: `dental/dentally` | [docs](https://developer.dentally.co) |
| Doctolib | appt/1 | Partner-only; docs password-gated [S] | Issued by Doctolib [S] | [?] | FR, DE, IT [?] | partner-only | [docs](https://partner-api.doctolib.com/documentation/guide/introduction) |
| Jane App | read-mostly | Approval-based partner program; API lacks booking-create and availability [V] | OAuth2 + PKCE [S] | Partner sandbox [S] | CA/US/AU/UK | partner-only | [docs](https://developers.jane.app) |
| Booksy | appt/1 | Partner onboarding only [S] | RS256 JWT then bearer [S] | [?] | US/PL/UK/IT [?] | partner-only | (401 to us) |
| Fresha, Treatwell, Planity | none | No public API; marketplace partner terms [S] | n/a | n/a | Global / EU incl. Italy (Treatwell, Planity FR) | partner-only | [Fresha](https://terms.fresha.com/partner-terms) |
| Dentrix, SimplePractice, Mangomint, Google Calendar appointment schedules | none | No public API, or partner exchange only [S] | n/a | n/a | US | avoid | |
| Wellyx | [?] | Nothing found [?] | [?] | [?] | [?] | unknown | |

Italy and Qatar: nothing here is Italy- or Qatar-native and open. Doctolib (IT presence), Booksy and Treatwell matter commercially for Italian beauty and health but are partner-only. Zoho Bookings (Saudi data center) and Zenoti (Middle East presence) are the closest to the Gulf.

## order (14 industries; includes restaurants)

Contract order/1 (catalog with prices and images, signed quote, order, status, cancel). Restaurant rows are carried from earlier research with their tags; table reservation rows follow.

| Platform | Fits | Access | Auth | Sandbox | Regions | Status | Docs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| WooCommerce | order/1 | Merchant makes REST keys in settings [V] | Basic key/secret over HTTPS [V] | Any free WP + Woo install [S] | Global, big in Italy [S] | built: `retail/woocommerce` | [docs](https://woocommerce.github.io/woocommerce-rest-api-docs/) |
| Shopify | order/1 (draft order = hold; cart `checkoutUrl` handoff) | Self-serve app [V]; legacy custom apps no longer creatable; client-credentials tokens only for your own org's stores (24 h) [V]; per-merchant install via OAuth [?] | Admin API token / Storefront token [V] | Free dev store [?] | Global | built: `retail/shopify` | [docs](https://shopify.dev/docs/api/admin-graphql/latest/mutations/draftOrderCreate) |
| BigCommerce | order/1 | Store-level API account, self-serve [V] | Static `X-Auth-Token` + scopes [V] | Trial store [?] | Global | built: `retail/bigcommerce` | [docs](https://docs.bigcommerce.com/docs/start/authentication/api-accounts) |
| Ecwid | order/1 | Custom app secret token; plan [?] | Secret token or OAuth [V] | No test mode; use a spare store [V] | Global | buildable now | [docs](https://docs.ecwid.com/api-reference/rest-api) |
| Square (Catalog + Orders) | order/1 (CalculateOrder prices it, a payment link makes it). An unpaid order made by API is not supported at the POS: Square's documented way is paid first [V] | Fully self-serve [V] | OAuth2 or personal token [V] | Free sandbox, 10 test accounts [V] | US, UK, FR, ES, IE, AU, CA, JP; **not Italy, not Qatar** [V/S] | built: `restaurants/square` | [docs](https://developer.squareup.com/docs/devtools/sandbox/overview) |
| PrestaShop | order/1 | Merchant enables webservice [V] | Webservice key per resource [V] | Self-hosted | EU strong [S] | buildable now (shop URL in token) | [docs](https://devdocs.prestashop-project.org/9/webservice/tutorials/creating-access/) |
| Lightspeed Retail X-Series | order/1 | Personal token (Plus plan) or OAuth; unapproved apps up to 30 stores [V] | Bearer; OAuth refresh rotates [V] | Trial [?] | Global | buildable now | [docs](https://x-series-api.lightspeedhq.com/docs/authorization) |
| Lightspeed Retail R-Series | order/1 | OAuth2 client registration [V partial] | OAuth2 [V] | [?] | NA mostly | on request | [docs](https://developers.lightspeedhq.com/retail/introduction/introduction/) |
| Foodics (Qatar/Saudi POS) | order/1 (calculator, create, cancel) | App and sandbox by email to support@foodics.com [V] | OAuth2, tokens do not expire; 90 req/min [V] | Yes `api-sandbox.foodics.com/v5` [V] | MENA; regions not stated [?] | built: `restaurants/foodics` | [docs](https://developers.foodics.com/guides/get-started) |
| Zid (Saudi) | order/1 (draft order) | Partner Dashboard app, self-serve [V] | OAuth2 + `X-Manager-Token`; both tokens rotate [V] | [?] | KSA, MENA [S] | buildable now (payment via ZidPay link only) | [docs](https://docs.zid.sa/authorization) |
| Salla (Saudi) | order/1 partial; create-order unconfirmed [?] | Verified Partners account [V] | OAuth2, 14-day token + refresh [V] | [?] | KSA, MENA [S] | buildable now for catalog; order [?] | [docs](https://docs.salla.dev/) |
| Wix Stores | order/1 (Create Order, Draft Orders) | Wix app; unpublished apps capped at 5 calls/hour per site | OAuth app, `MANAGE-ORDERS` [V] | [?] | Global | buildable only once published in App Market | [docs](https://dev.wix.com/docs/api-reference/business-solutions/e-commerce/orders/orders/create-order.md) |
| Squarespace Commerce | read catalog/orders; create is import only | API key needs Commerce Advanced; OAuth needs approval [V] | Key or OAuth [V] | none stated [?] | Global | on request; use link handoff | [docs](https://developers.squarespace.com/commerce-apis/authentication-and-permissions) |
| Magento / Adobe Commerce | order/1 | Self-hosted integration; SaaS via IMS [V] | OAuth1a / IMS [V] | Self-hosted | Global | buildable (details unverified) | [docs](https://developer.adobe.com/commerce/webapi/rest/) |
| Odoo | order/1, quote/1 | JSON-2 API; external API on the Custom plan on odoo.com [V] | Bearer API key [V] | Local instance | Global, common in Italian SMEs | order/1 built: `retail/odoo` | [docs](https://www.odoo.com/documentation/19.0/developer/reference/external_api.html) |
| Clover | order/1 plausible | Self-serve dev account; app review to publish [V] | OAuth2 [V] | Yes `apisandbox.dev.clover.com` [V] | NA, AT/DE/IE/NL/UK; not Italy [S] | built: `restaurants/clover` | [docs](https://docs.clover.com/dev/docs/making-rest-api-calls) |
| Tilby (Italian POS) | order/1 + table/1 | Sandbox on request, certification, paid quote for production [V] | Static shop token [V] | On request [V] | Italy | built: `restaurants/tilby` | [docs](https://developer.tilby.com/docs) |
| Cassa in Cloud (TeamSystem) | order/1 [?] | Access process unknown [?] | [?] | [?] | Italy, very widespread | on request, unverified | [portal](https://api-doc.cassanova.com/) |
| Deliverect | order/1 channel side | Partner application, staging, certification [V] | OAuth client-credentials + HMAC [V] | Staging after signup [V] | Italy and EU | partner-only | [docs](https://developers.deliverect.com/docs/become-an-integration-partner) |
| Toast | order/1 | Partner program and approval [V/S] | Client credentials | After approval | US, CA, UK, IE; not Italy | partner-only | [docs](https://doc.toasttab.com/doc/devguide/integrationDevProcess.html) |
| Lightspeed Restaurant (K-Series) | order/1 | Approval-gated, per-business fee [S] | OAuth2 [S] | Trial host after approval [V] | Italy present [S] | built: `restaurants/lightspeed-restaurant` | [docs](https://api-docs.lsk.lightspeed.app) |
| Recharge | subscriptions only | Merchant token [V] | `X-Recharge-Access-Token` [V] | [?] | Global | on request; not order/1 | [docs](https://developer.rechargepayments.com/2021-11/) |

Table reservations (table/1):

| Platform | Fits | Access | Auth | Sandbox | Regions | Status | Docs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| resOS | table/1 (dates, times, booking, cancel; `status: request` = host confirms) | Self-serve key in dashboard [V]; free-plan API access [?] | HTTP Basic, key as username [V] | A free account [?] | Mostly Nordics/EU; Italian UI unclear [?] | built: `restaurants/resos` | [spec](https://resos.com/openapi.json) |
| Formitable | table/1 + order | Public app or per-restaurant key by contacting Formitable [V] | `ApiKey` header [V] | Test restaurant provided [V] | Benelux | on request | [docs](https://formitable.com/en/developers/rest/) |
| Zenchef | table/1 | Docs and demo restaurant by email api-tech-help@zenchef.com [V] | [?] | Demo restaurant on pre-prod [V] | FR/IT/ES/DE | on request | [help](https://help.zenchef.com/hc/en-gb/articles/27690768125597-Zenchef-API) |
| TheFork | table/1 | Contract first [V] | Auth0 client-credentials [V] | None [V] | Very strong in Italy | partner-only | [docs](https://docs.thefork.io) |
| OpenTable, SevenRooms, Resy, Tock | table/1 | Closed partner programs [S] | OAuth2 / key [S] | After approval [?] | Little Italy | partner-only | |
| Quandoo | table/1 | Shutting down: new bookings end 2026-09-30, offline by 2026-12-31 [S] | | | | avoid | |

## quote (15 industries)

Contract quote/1 (request, price or "we will quote", status, cancel).

| Platform | Fits | Access | Auth | Sandbox | Regions | Status | Docs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Jobber | quote/1 (reference) | Self-serve dev account [S] | OAuth2, GraphQL [S] | Dev account / GraphiQL [S] | Global, US/CA-centric | built: `home-services/jobber` | [docs](https://developer.getjobber.com/docs/) |
| ServiceM8 | quote/1 | Private app key, self-serve; public app needs partner registration [V] | `X-API-Key` or OAuth2 [V] | None stated [?] | AU/NZ/UK/US | built: `home-services/servicem8` | [docs](https://developer.servicem8.com/docs/) |
| Housecall Pro | quote/1 | API needs the MAX plan; keys by admin [V] | API key [V]; OAuth for partners [S] | Mentioned only [V] | US | buildable now (MAX merchants) | [docs](https://docs.housecallpro.com/) |
| Zuper | quote/1 | Self-serve key in Developer Hub [V]; plan [?] | `x-api-key` [S]; region base URL discovery [S] | [?] | Multi-region | buildable now | [docs](https://docs.zuper.co/Settings/Developer_Hub/API_Keys) |
| Workiz | quote/1 | Developer API add-on [S] | API key v2 [S] | [?] | US | buildable now | [docs](https://developer.workiz.com/v2/) |
| Fergus | quote/1 | Personal access token [S] | Bearer PAT [S] | [?] | NZ/AU | buildable now (verify) | [docs](https://api.fergus.com/docs) |
| SmartMoving | quote/1 (movers) | Lead API free on all plans; read-only Basic key free; write + webhooks on Premium $149/mo [V] | `x-api-key` [V] | None stated [?] | US/CA | buildable now | [docs](https://help.smartmoving.com/en/articles/9739804-smartmoving-s-open-api) |
| Tripleseat | quote/1 (event/venue lead intake) | Public lead-form key; write needs expanded access [S] | OAuth2 / public key [S] | [?] | US/global | buildable now (leads) | [docs](https://support.tripleseat.com/hc/en-us/articles/41942861771543-API-Getting-Started) |
| HubSpot CRM | quote/1 fallback (deals, tickets) | Self-serve; legacy private apps cannot be created after 2026-10-26 [S], so use an OAuth app | OAuth2 [S] | Developer test accounts [?] | Global, EU data center | buildable now | [docs](https://developers.hubspot.com/docs/api/crm/deals) |
| Pipedrive | quote/1 fallback (leads, deals) | Self-serve token or OAuth [V] | Token / OAuth2 [V] | Sandbox account on request [V] | Global | buildable now | [docs](https://developers.pipedrive.com/docs/api/v1) |
| Zoho CRM | quote/1 fallback | Self-serve OAuth client [?] | OAuth2, per-data-center domain [V] | [?] | US, EU, IN, AU, JP, CA, CN [V]; Saudi not listed | buildable now | [docs](https://www.zoho.com/crm/developer/docs/api/v8/) |
| Odoo (CRM, Field Service) | quote/1 | JSON-2 API; plan [?] | API key [V] | Any Odoo DB | Global incl. ME | buildable now | [docs](https://www.odoo.com/documentation/19.0/developer/reference/external_api.html) |
| ServiceTitan | quote/1 (bookings, leads) | Customer-built app needs a qualifying package; third parties using a customer's keys prohibited [S] | OAuth2 client-credentials + app key [V] | Integration env on request [V] | US/CA | on request | [docs](https://help.servicetitan.com/docs/get-started-with-api-dev-portal-v2) |
| simPRO | quote/1 | Partner program [S] | OAuth2 [S] | [?] | AU/NZ/UK/US | on request | [docs](https://developer.simprogroup.com/apidoc/) |
| Service Fusion | quote/1 | Credentials from support; Pro plan [S] | OAuth2 [S] | [?] | US | on request | |
| Aurora Solar | quote/1 (solar) | Tenant keys by admin; restricted keys via account team [S] | Bearer `sk_`/`rk_` keys [S] | `sand_` keys [S] | Global [?] | on request | [docs](https://docs.aurorasolar.com/reference) |
| OpenSolar | quote/1 (solar) | Paid API add-on, per-project fee [S] | [?] | [?] | AU/US/EU/ME [?] | on request | [docs](https://developers.opensolar.com/api/) |
| Enerflo | quote/1 (solar) | Dealer-owned key via super admin [S] | API key / GraphQL bearer [S] | [?] | US | on request | [docs](https://docs.enerflo.io/) |
| Briostack / FieldRoutes (pest) | quote/1 | Public API docs [S] | Briostack OAuth2 [S] | Briostack sandbox [S] | US | on request | |
| Freightos developer portal | quote/1 (rate estimate only) | Self-registered beta [S] | [?] | [?] | Global | buildable now (estimates) | |
| FieldEdge, Applied Epic, EZLynx, HawkSoft, Vertafore, Freightos WebCargo, project44 | quote/1 | Partner or enterprise gated [S] | OAuth2 [S] | After approval [S] | US mostly | partner-only | [Epic](https://devcenter.myappliedproducts.com), [FieldEdge](https://docs-dev.fieldedge.com/) |
| Tradify | none | No public API [S] | | | AU/NZ/UK | avoid | |
| MoveitPro, Caterease, PestPac, Zywave, ACORD | [?] | Not found or not searched [?] | | | | unknown | |

Italy and Qatar: no field-service platform here is Italian or Qatari. Home-service SMEs there are better reached through a CRM fallback (HubSpot, Pipedrive, Zoho, Odoo) or a generic request-to-email adapter.

## stay (14 industries)

stay/1 (per night) fits lodging; tours, tickets, desks and equipment need a dated-slot contract (see gaps). Guesty, Lodgify and Hospitable are live.

| Platform | Fits | Access | Auth | Sandbox | Regions | Status | Docs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Cloudbeds | stay/1 | API key from property account; partner flow for apps [V] | `x-api-key` / Bearer, or OAuth2 [V] | Partner test account by email integrations@cloudbeds.com [V] | Global, strong US/EU [S] | built: `hospitality/cloudbeds` | [docs](https://developers.cloudbeds.com/llms.txt) |
| Hostaway | stay/1 | Dashboard-generated client secret [V]; plan gate [?] | OAuth2 client-credentials, 24-month token [V] | [?] | Global [S] | built: `vacation-rentals/hostaway` | [docs](https://api.hostaway.com/documentation) |
| Beds24 | stay/1 | Invite code in Settings > Marketplace > API [V] | Invite code to refresh token / long-life read-only token [V] | None found [?] | Global, big in EU/UK [S] | built: `vacation-rentals/beds24` | [docs](https://wiki.beds24.com/index.php/API_V2.0) |
| OwnerRez | stay/1 | Personal token for own account; OAuth app for many customers [V] | Basic PAT or OAuth2 [V] | [?] | US-centric [S] | built: `vacation-rentals/ownerrez` (personal access token; OAuth not built) | [docs](https://api.ownerrez.com/help/v2) |
| Smoobu | stay/1 | Key in Settings > Advanced > API Keys; docs ask you to contact them first [V] | HMAC headers; legacy `Api-Key` header ended 2026-10-31 [V] | [?] | EU/DE-centric [S] | built: `vacation-rentals/smoobu` | [docs](https://docs.smoobu.com/) |
| Mews | stay/1 | Public demo tokens; production needs certification [V] | ClientToken + AccessToken + client name [V] | Public demo `api.mews-demo.com` [V] | EU strong, global [S] | buildable now vs demo; production on request | [docs](https://docs.mews.com/connector-api/guidelines/authentication.md) |
| Apaleo | stay/1 | Developer account by email api@apaleo.com [V] | OAuth2 [V] | Developer account [V] | EU (DE) [S] | on request | [docs](https://apaleo.dev/) |
| RoomRaccoon, Little Hotelier / SiteMinder | stay/1 | Partner onboarding [S] | API key [S] | Partner [S] | EU/AU/global | partner-only | [SiteMinder](https://developer.siteminder.com/sm-apis/apps/getting-started) |
| Booking.com, Airbnb connectivity | n/a | Partner-only [S]; use the PMS or channel manager | | | Global | partner-only | |
| Rezdy | activity/1 (drafted since) | Key from dashboard (Integrations > Rezdy API), up to 48 h [V] | `apiKey` [V] | Staging `api.rezdy-staging.com` + demo keys [V] | AU/global, EU/US [S] | built: `tours-activities/rezdy` | [docs](https://developers.rezdy.com/rezdyapi/index-supplier.html) |
| Bokun | activity/1 (reference, drafted since) | API keys in settings; API is a Pro-plan feature [S] | HMAC-signed headers [S] | Test UIs [S] | Iceland/EU/global [S] | built: `tours-activities/bokun` | [docs](https://bokun.dev/) |
| Checkfront | rental/1 (drafted since; built for day and hour rentals) | Key + secret or OAuth2 from Manage > Developer [S]; v4 at apiv4.checkfront.com [S] | Basic / OAuth2 [S] | [?] | Global [S] | built: `rentals/checkfront` | [docs](https://developers.checkfront.com/) |
| TourCMS | activities | Operator key from account [S] | HMAC-SHA256, XML [S] | [?] | UK/EU/global | on request | [docs](https://www.tourcms.com/support/api/mp/) |
| Regiondo | activities (EU) | Keys in operator dashboard; docs gated [S] | Header hash [S] | `sandbox-api.regiondo.com` [S] | DACH/EU | on request | |
| Xola | activities | App approval before key works [S] | `X-API-KEY` [S] | Sandbox endpoint [S] | US-heavy | on request | [docs](https://developers.xola.com/docs/integrate-with-xola) |
| FareHarbor, Peek Pro | activities | Partner approval; Peek via OCTO reseller key [S] | App/user keys, Bearer [S] | [?] | US-heavy | partner-only | [FareHarbor](https://developer.fareharbor.com/api/external/v1/) |
| OfficeRnD | coworking, needs new contract | API app in admin gives client id/secret [V]; plan [?] | OAuth2 client-credentials [V] | [?] | UK/EU/US [S] | buildable now (with a customer account) | [docs](https://developer.officernd.com/) |
| Optix | coworking | Token from Develop > your app; Pro plan [S] | Bearer, GraphQL [V] | Read-only playground [V] | Global [S] | buildable now | [docs](https://developer.optixapp.com/using-the-api) |
| Nexudus | coworking | Add-on registration; REST + Marketplaces API [V]; plan [?] | App credentials [V] | [?] | Global incl. UK/EU/ME [S] | buildable (verify) | [docs](https://learn.nexudus.com/developers/overview) |
| Pretix | events/tickets, needs new contract | Token from team settings; hosted or self-host [V] | Token / OAuth [V] | Test-mode event [?] | EU (DE); usable in Italy [S] | buildable now | [docs](https://docs.pretix.eu/en/latest/api/index.html) |
| Ticket Tailor | events | Key per box office; plan [?] | Basic [V] | [?] | UK/EU/US [S] | buildable for read; order create [?] | [docs](https://developers.tickettailor.com/docs/intro) |
| Eventbrite | events | OAuth/token [?] | OAuth [?] | none documented | Global incl. Italy | read, refund, webhooks only; no order create [V]; link handoff | [docs](https://www.eventbrite.com/platform/api) |
| Humanitix | events | Scoped key by account owner [V] | `x-api-key` [V] | [?] | AU/NZ/UK/US [S] | read-only (writes in alpha) [V] | [docs](https://help.humanitix.com/en/articles/8888275-public-api-documentation) |
| Tixr | events (nightlife) | Apply for partner key [S] | Key pair [S] | [?] | US | partner-only | |
| Booqable | rental/1 (reference, drafted since) | Self-serve token; API is Beta [V] | Bearer [V] | [?] | Global [S] | built: `rentals/booqable` | [docs](https://developers.booqable.com/) |
| HQ Rental, Rent Centric, RentalCarSoftware, TSD | car rental | No public docs found [?] | | | | on request / partner-only | |
| HoneyBook | wedding | No public API [S] | | | | avoid | |

Cruise lines, casinos, theme parks, museums, sports teams: no open platform surfaced in this pass; they run closed ticketing/CRM stacks. Expect partner-only.

## track (11 industries)

No `track` contract exists yet; these are status lookups (case, request, membership, flight, route) with optional create. See gaps.

| Platform | Fits | Access | Auth | Sandbox | Regions | Status | Docs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Airtable | Universal fallback; track/1 for member records (`airtable-members`) | Self-serve token [?] | PAT / OAuth [?] | Free base [?] | Global | built: `associations/airtable-members` | [docs](https://airtable.com/developers/web/api/introduction) |
| Google Sheets | Universal fallback; track/1 for member records (`google-sheets-members`) | Free; 300 req/min per project, 60/min per user [V] | OAuth, `drive.file` with the file picker [V] | Any sheet | Global | built: `associations/google-sheets-members` | [docs](https://developers.google.com/sheets/api/limits) |
| Notion | Directory fallback | Integration share | Bearer [?]; database query changed at version 2025-09-03 [V] | Any workspace | Global | buildable now | [docs](https://developers.notion.com/reference/post-database-query) |
| Open311 GeoReport v2 | Government, utilities, public works (create + token lookup) | Per-city endpoint; most need a city `api_key`; some read-only [V] | `api_key` param [V] | Per city [?] | US mainly, some elsewhere | buildable now (easy stand-in) | [spec](https://wiki.open311.org/GeoReport_v2/) |
| GTFS-Realtime | Public transit status (read) | Public feeds per agency; keys agency-defined [V] | None in spec [V] | n/a | Global | buildable now (read-only) | [spec](https://gtfs.org/documentation/realtime/reference/) |
| AirLabs | Airlines flight status | Self-serve key; free plan [?] | `api_key` [V] | Free plan | Global | buildable now | [docs](https://airlabs.co/docs) |
| AviationStack | Airlines | Self-serve key; `/flights` on all plans [S] | `access_key` [S] | Free plan [S] | Global | buildable now | [docs](https://docs.apilayer.com/aviationstack/docs/api-documentation) |
| FlightAware AeroAPI | Airlines | Self-serve, usage-billed [S] | `x-apikey` [S] | Personal tier, about $5/month free usage [S] | Global | buildable now | [docs](https://www.flightaware.com/commercial/aeroapi/) |
| Amadeus Self-Service | Airlines (flight status) | Self-serve; test env, production approval [S] | OAuth2 client credentials [S] | Test env [S] | Global | buildable now [S] | [docs](https://developers.amadeus.com/) |
| Wild Apricot | Associations, chambers (members, events) | Key or OAuth app [S] | Basic "APIKEY" / OAuth2 [S] | [?] | Global | built: `associations/wildapricot` | [docs](https://api.wildapricot.org/v2.2) |
| Neon One | Nonprofits, associations | Org id + API key [V] | HTTP Basic [V] | Sandbox mentioned [V outline] | Global | buildable now (verify plan) | [docs](https://developer.neoncrm.com/api-v2/) |
| Bloomerang | Nonprofits (donor lookup) | Key or OAuth [S] | `X-API-KEY` / OAuth2 [S] | None offered [S] | US/global | buildable now (own account) | [docs](https://bloomerang.com/features/integrations/api/) |
| Mobilize | Political campaigns (public events, read) | Public GET, no auth [S] | none | n/a | US | buildable now (read-only) | [docs](https://github.com/mobilizeamerica/api) |
| Action Network | Political campaigns | Partner feature, must be approved [V] | `OSDI-API-Token`, 4 req/s [V] | [?] | US | on request | [docs](https://actionnetwork.org/docs) |
| NationBuilder | Political campaigns | Per-app; v2 needs support contact [S] | OAuth2 code flow, 24 h tokens [S] | [?] | US | on request | [docs](https://support.nationbuilder.com/en/articles/9869274-nationbuilder-api-quickstart-guide) |
| Buildium | Property management (maintenance requests) | Open API; plan gating unclear (looks Premium) [S] | Client id/secret headers [S] | [?] | US | on request | [docs](https://developer.buildium.com/) |
| Rent Manager | Property management | API off by default; enable via support [S] | [?] | Behind login [S] | US | on request | |
| AppFolio | Property management | Stack partner program [S] | [?] | Partner sandbox [S] | US | partner-only | [docs](https://www.appfolio.com/stack/partners/api) |
| SeeClickFix / CivicPlus | Government | Open311-compatible services API [S] | `api_key` [S] | [?] | US | on request | |
| Transitland | Public transit lookup | API key, tiers [S] | `apikey` [S] | Free tier [?] | Global | on request | |
| PitchBook | Startup directories (the startups a directory names, with funding) | A separate API contract with paid credits; key from the account manager [V]. Public display must be allowed by that contract | `Authorization: PB-Token` [V] | Sandbox key on request [V] | Global | built and running, not run with a real key or listed: `startup-ecosystem/pitchbook` | [docs](https://documenter.getpostman.com/view/5190535/TzCV1iRc) |
| Yardi, RentCafe, Propertyware, DoorLoop, TenantCloud, MemberClicks, GrowthZone/ChamberMaster, Nimble AMS, Glue Up, Salesforce NPSP, Donorbox, Little Green Light, Raiser's Edge NXT, Accela, Salesforce Gov, SIRI, Moovit, Crunchbase | various | **Not researched or not reachable [?]** | | | | unknown; Yardi, Accela, Nimble, NPSP, RE NXT assumed partner-gated | |
| Cirium, OpenSky | Airlines | Cirium enterprise sales [S]; OpenSky non-commercial [S] | | | | partner-only / avoid | |
| PioneerRx, Rx30, pharmacy systems | Pharmacy | No public API found | | | | avoid | |

Chambers, associations, nonprofits and political-campaign tools are where Qatar (Glue Up is the likely Gulf platform, not verified), Italy and US clients overlap; a second research pass on the [?] row is the highest-value follow-up for track.

## Systems reached by MCP

Some systems offer an MCP server of their own, and many of them belong to no industry: support desks, CRMs, parcel
trackers, form builders. They are listed apart, with their addresses and how sure each is, in
[mcp-servers/README.md](mcp-servers/README.md), the folder for adapters whose other side is an MCP server.

## Contract gaps

As researched. Since then the kit has drafted `activity/1` (dated activities and tickets), `rental/1` (time-range rentals) and `track/1` (look-ups, directories and applications), with reference adapters ([kit/contracts/](kit/contracts/README.md)).

- **Dated slots (tours, activities, tickets, coworking desks, venues).** stay/1 is per night. Needs a slot contract: catalog with ticket or party types and per-type prices, availability by date plus start time with remaining capacity, create booking with participants and booking-form answers, a quote or hold step (Rezdy quote, Pretix `simulate`, TourCMS check-availability), cancel with fee semantics, webhooks, and a payment mode (many require payment at creation). OCTO (open ticketing standard) would cover Peek, Bokun, Ventrata and others, but its access is partner-gated.
- **Ticket platforms without order creation** (Eventbrite, Humanitix, probably Ticket Tailor): catalog plus link to the hosted checkout only (`partner_link`).
- **Rentals (cars, equipment).** Period with quantity, pickup/return location, deposit, per-day or per-hour pricing. stay/1 may serve per-day vehicle classes with a unit-to-class mapping.
- **Venues and weddings** (Tripleseat): lead or date-hold, not instant booking; quote/1-shaped.
- **appt/1.** Make price and images optional (Calendly has neither; Cal.com has price only). Add an optional staff or resource id; class capacity and waitlist (fitness); phone plus email for the guest; opaque cancel version (Square requires one); polling fallback where webhooks are absent; slot-window limits (Calendly 31 days, Zoho one date per call); a reserve then confirm then pay flow (Zenoti); payments, memberships and intake forms are out of scope today.
- **quote/1.** Separate request and quote objects, and a `pending_review` state for insurance, freight and solar where no instant price exists. Many field-service APIs expose no price list or images and no webhooks, so polling is needed. Cancel is unknown on most.
- **order/1.** Money as decimal strings (WooCommerce) versus minor units, and tax-inclusive versus exclusive pricing. Only Square, Foodics and Wix drafts compute a total natively; WooCommerce, BigCommerce and PrestaShop need local totals. Recording a payment BizPlug took (Square EXTERNAL, Wix payments, Foodics payments; Zid forces its own payment link). Delivery and shipping need an address variant of fulfilment (Zid needs lat/lng). Arabic text and `Accept-Language` for Zid, Salla, Foodics. Subscriptions (Recharge) need their own contract.
- **track.** No contract exists. Needs lookup by id (case, member, flight, route) and optional create returning an id or token. Open311 returns a token first and the request id later (polling). Flight APIs bill per query, so the key must belong to the business. Property and membership lookups need an identity or PII check.
- **Credentials and the kit.** OAuth platforms (Shopify, Zid, Salla, Lightspeed, Zoho, Square) need the `redirect` connect and refresh storage in `kit.store`; Zid and Lightspeed rotate refresh tokens on use. Self-hosted platforms (WooCommerce, PrestaShop, Magento) and regional ones (Zoho data center, Cliniko shard, Zuper region) need a base URL or region inside the sealed token. HMAC-signed APIs (Smoobu, Bokun, TourCMS) need a secret pair, not a single token. Mews needs a BizPlug-level ClientToken plus a per-business AccessToken.
