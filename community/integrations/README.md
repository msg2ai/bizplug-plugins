# Free partner integrations

One listing file per integration, `<id>.json`, added by pull request: listings stay in this folder, whatever the industry. An open-source adapter's code may sit in its industry's folder, `<industry>/<id>/` (such as `vacation-rentals/lodgify/`; its listing's `source` then points there); it is checked for secret files. The [kit/](kit/README.md) is shared by every industry. How to build and list one: [integrations/README.md](../../integrations/README.md).

## For developers: an adapter on your machine in one command

To run one on your machine you need no database, no account and no install. With Node 22.18 or later:

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/vacation-rentals/lodgify
npm run demo
```

The demo runs the adapter with a stand-in for its booking system and plays BizPlug's part against it: it connects, reads the units and a calendar, gets a signed quote and books, every request signed the way BizPlug signs. Nothing leaves your machine.

| | |
| --- | --- |
| [kit/](kit/README.md) | What every adapter shares: BizPlug's signature, sealed connection tokens, signed offers, the routes, a server. Every adapter here is built on it. |
| [kit/GUIDE.md](kit/GUIDE.md) | How to build an adapter for another booking system, from one command to its listing. |
| [kit/CHANGELOG.md](kit/CHANGELOG.md), [kit/COMPATIBILITY.md](kit/COMPATIBILITY.md) | The kit's version and what changed in it; which plugin version calls which contract. |
| [mcp-servers/](mcp-servers/README.md) | For a business system that is reached by an MCP server instead of a REST API (a support desk, a CRM, a parcel tracker), whatever the industry: the rules for such an adapter and the MCP servers worth one. One adapter is in it, not listed: [mcp-servers/shopify-storefront/](mcp-servers/shopify-storefront/README.md), over a Shopify store's own MCP endpoint (`order/1`, a checkout link), which ran against Shopify's demo store. |
| [vacation-rentals/guesty/](vacation-rentals/guesty/README.md), [vacation-rentals/hospitable/](vacation-rentals/hospitable/README.md), [vacation-rentals/lodgify/](vacation-rentals/lodgify/README.md), [vacation-rentals/smoobu/](vacation-rentals/smoobu/README.md), [vacation-rentals/beds24/](vacation-rentals/beds24/README.md), [vacation-rentals/hostaway/](vacation-rentals/hostaway/README.md), [hospitality/cloudbeds/](hospitality/cloudbeds/README.md), [hospitality/channex/](hospitality/channex/README.md), [vacation-rentals/ownerrez/](vacation-rentals/ownerrez/README.md), [vacation-rentals/direct-api/](vacation-rentals/direct-api/README.md), [restaurants/tilby/](restaurants/tilby/README.md), [restaurants/resos/](restaurants/resos/README.md), [restaurants/foodics/](restaurants/foodics/README.md), [restaurants/loyverse/](restaurants/loyverse/README.md), [restaurants/clover/](restaurants/clover/README.md), [restaurants/lightspeed-restaurant/](restaurants/lightspeed-restaurant/README.md), [restaurants/square/](restaurants/square/README.md), [retail/shopify/](retail/shopify/README.md), [retail/woocommerce/](retail/woocommerce/README.md), [retail/bigcommerce/](retail/bigcommerce/README.md), [retail/odoo/](retail/odoo/README.md), [appointments/calcom/](appointments/calcom/README.md), [appointments/acuity/](appointments/acuity/README.md), [appointments/calendly/](appointments/calendly/README.md), [appointments/simplybook/](appointments/simplybook/README.md), [appointments/zoho-bookings/](appointments/zoho-bookings/README.md), [wellness/mindbody/](wellness/mindbody/README.md), [appointments/hubspot-meetings/](appointments/hubspot-meetings/README.md), [wellness/zenoti/](wellness/zenoti/README.md), [wellness/boulevard/](wellness/boulevard/README.md), [wellness/vagaro/](wellness/vagaro/README.md), [dental/nexhealth/](dental/nexhealth/README.md), [dental/opendental/](dental/opendental/README.md), [dental/dentally/](dental/dentally/README.md), [home-services/jobber/](home-services/jobber/README.md), [home-services/servicem8/](home-services/servicem8/README.md), [tours-activities/bokun/](tours-activities/bokun/README.md), [tours-activities/rezdy/](tours-activities/rezdy/README.md), [rentals/booqable/](rentals/booqable/README.md), [rentals/checkfront/](rentals/checkfront/README.md), [associations/wildapricot/](associations/wildapricot/README.md), [associations/airtable-members/](associations/airtable-members/README.md), [associations/google-sheets-members/](associations/google-sheets-members/README.md), [startup-ecosystem/luma/](startup-ecosystem/luma/README.md), [associations/glueup/](associations/glueup/README.md) | One adapter each. `npm run dev` runs it against the real booking system on your machine, `npm run play` plays BizPlug's part, and `npm test` needs no network. |
| [server.mts](server.mts), [Dockerfile](Dockerfile) | All of them in one process, or one container image: one port, one pair of keys, one store between them. |

**No database per adapter.** A connection is not stored: it travels, sealed, inside the connection token BizPlug holds, and only the adapter can open it. A quote travels in its signed offer and a booking in its id. The little that must be remembered (a signature already used, a booking system's renewed access token) goes to one key-value store that serves every adapter: memory, a file, Redis or MongoDB ([the store](kit/README.md#the-store)).

**BizPlug's signature on every call.** A connection token alone opens nothing: each call must also carry a signature of BizPlug's, made for that one request and accepted once ([security](kit/README.md#security)).

A pull request that changes an adapter here runs that adapter's own tests; one that changes the kit runs them all.

## Build an adapter for another booking system

```bash
cd bizplug-plugins/community/integrations
node kit/bin/new.ts acme --name "Acme PMS"
cd vacation-rentals/acme
npm run demo
```

The second line makes `vacation-rentals/acme/` (`--industry <industry>` puts it in another industry's folder, such as `restaurants/`): a complete `stay/1` adapter with its tests, a demo, a draft listing and a README, copied from the kit's starter under your booking system's name. It installs nothing and fetches nothing. The new adapter passes its tests at once, because it answers from a stand-in until you give it the booking system's real API. Three files are then yours to write: the calls to that API, a stand-in for it, and what differs in how a business connects and books.

The [implementation guide](kit/GUIDE.md) goes through it step by step, to a deployed adapter and its listing. You need no access to BizPlug to build and test one: BizPlug's part is played on your machine, and its conformance test is public.

![An adapter between BizPlug and a business's system: BizPlug calls the adapter by one contract with a connection token and a signature; the adapter, which is the kit and three files of your own, reaches the business's system by its own API or by its MCP server with the business's own credentials, and answers; a price is a signed offer. A connection lives in its token, a price in its offer, a booking in its id.](kit/architecture.svg)

## Connecting an adapter: onboarding for a business

Each adapter speaks one contract, and a plugin connects only the contracts made for it:

| Contract | For | In the BizPlug portal |
| --- | --- | --- |
| `stay/1` | plugins booked by the night (vacation rentals, hotels) | From plugin version 0.77.0, under **Property management systems (PMS)** |
| `order/1` | plugins that take orders (restaurants, cafés, shops) | From plugin version 0.99.0, under **Ordering and shop systems (POS, e-commerce)** |
| `table/1` | restaurants that take table reservations (beside their ordering system) | From plugin version 0.102.0, under **Table reservation systems** |
| `appt/1` | plugins booked by the appointment (salons, clinics, studios, consultants) | From plugin version 0.100.0, under **Scheduling systems** |
| `quote/1` | home and field services that send estimates | From plugin version 0.101.0, under **Job and quoting systems (field service)** |
| `activity/1` | tours, activities and tickets on a date or at a time | From plugin version 0.101.0, under **Tour, ticket and activity booking systems** |
| `rental/1` | equipment and other rentals by the hour or the day | From plugin version 0.101.0, under **Rental and booking systems** |
| `track/1` | associations and other plugins that look up members or records and take applications | From plugin version 0.101.0, under **Membership and records systems** |

Where a plugin connects the contract, the first steps are the same for every adapter:

1. In the BizPlug portal, add a plugin of the kind the contract is for and publish it to test.
2. Open the plugin under **My plugins**, open **Integrations**, and under the heading named above open **Partner integrations**.
3. Pick the integration and connect it, as described for each adapter below. BizPlug sends what you enter once, signed, to the adapter. A key you enter is kept readable by neither side: the adapter seals it inside the connection token it answers and keeps no copy, and BizPlug's plugin server stores that token and cannot open it. Where you sign in at your own system instead (Hospitable, Jobber, Lightspeed Restaurant, Square), the adapter keeps the access it was given there, sealed, until you disconnect (Hospitable's no longer than 100 days after it was last renewed).
4. Press **Check the connection**. Then choose how customers book or order, where the integration offers more than one way.
5. Ask the plugin on test what a customer would ask (below, per contract), and check the answer against your own system before you request production.

An adapter that is **not listed yet** cannot be picked in the portal: its listing file is added here only once the adapter is deployed. Until then these steps say what connecting will ask for. A listed adapter's README says what has not yet been checked against a live account of its system; step 5 is where you check it. BizPlug is not affiliated with any of these systems.

### Stays: `stay/1`

For plugins booked by the night (vacation rentals, hotels). Connected under **Property management systems (PMS)**. On test, ask for a stay, and check the homes, the open nights and the price.

#### Guesty

Listed: it can be connected in the portal. Code and details: [vacation-rentals/guesty/](vacation-rentals/guesty/README.md).

**You need**

- A Guesty account that can create an Open API application.
- Listings that are active in Guesty.

**In Guesty**

1. Create an Open API application in Guesty. The adapter's README names the place as Integrations, Guesty Open API, or the Marketplace's Open API page, depending on the account; this path has not been checked against a live account.
2. Copy the application's client ID and its client secret. Guesty shows the secret once.

**In the BizPlug portal**

1. **Guesty client ID** and **Guesty client secret** (required).
2. **Your booking page** (optional): where guests book and pay on your own site. It may use `{unit}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Guesty listing IDs** (optional): only these listings, separated by commas. Empty offers every active listing.
4. Press **Connect**. The adapter checks the credentials and the listings with Guesty before it answers.

**How guests book:** On your booking page when you gave one; otherwise on your own checkout with the signed total, or as a request you confirm in Guesty.

**Good to know**

- Guesty gives five access tokens a day per client ID. The adapter asks for one and keeps it for your client ID and secret, so connecting again while it holds one asks Guesty for nothing. After you disconnect, that access token is left to end by itself, within 24 hours.
- Prices in some currencies are left out (the adapter's README lists them): a listing priced in one of them shows no open night, and no total is quoted for it.
- The adapter has not been run against a live Guesty account yet.

#### Hospitable

Not listed yet: it cannot be connected in the portal. Code and details: [vacation-rentals/hospitable/](vacation-rentals/hospitable/README.md).

**You need**

- For prices that bind: an active Hospitable Direct plan. Without it the plugin still shows your homes, open nights and the calendar's nightly prices, and no quote.
- Access that covers `property:read`, `calendar:read` and `quote:write`.
- Properties priced in one currency.

**In Hospitable**

1. With the adapter BizPlug hosts: nothing beforehand. You sign in at Hospitable when you connect and approve the access there. This way needs Hospitable's approval of the adapter as a vendor, which is why it is not listed yet.
2. With an adapter you run for your own account: make a Personal Access Token in Hospitable under Apps, API access, Add new, with read and write.

**In the BizPlug portal**

1. With the adapter BizPlug hosts: press **Connect on adapters.bizplug.ai**, sign in at Hospitable and approve. There is nothing to type, and no property IDs to choose: your listed properties with a guest capacity are offered (the first 50).
2. With your own adapter (its own listing file): **Hospitable access token** (required) and **Hospitable property IDs** (optional, separated by commas), then **Connect**. A long list of IDs may not fit beside the access token, and Connect then says so: leave the list empty to offer every listed property (the first 50).

**How guests book:** On Hospitable's own booking link for the quote. The adapter offers no request to the host and no BizPlug checkout.

**Good to know**

- A connection whose tokens were not renewed for 90 days must be connected again.
- Prices in some currencies are left out (the adapter's README lists them): a property priced in one of them shows no open night, and no total is quoted for it.

#### Lodgify

Listed: it can be connected in the portal. Code and details: [vacation-rentals/lodgify/](vacation-rentals/lodgify/README.md).

**You need**

- A Lodgify account with its Public API key.
- Active properties priced in one currency.

**In Lodgify**

1. Copy the Public API key of your Lodgify account.

**In the BizPlug portal**

1. **Lodgify API key** (required).
2. **Your booking page** (optional): where guests book and pay on your own site. It may use `{property_id}`, `{room_type_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Lodgify property IDs** (optional): only these properties, separated by commas, at most 50. Empty offers your active properties (the first 50 rentals).
4. Press **Connect**.

**How guests book:** On your booking page when you gave one. A request to your Lodgify inbox is always offered: you accept or decline it in Lodgify, and nothing is held or paid before that.

**Good to know**

- The adapter has not been run against a live Lodgify account yet: no listing is published until it has.

#### Smoobu

Listed: it can be connected in the portal. Code and details: [vacation-rentals/smoobu/](vacation-rentals/smoobu/README.md).

**You need**

- A Smoobu account with API access. Smoobu's documentation asks integrators to contact Smoobu before they use the API, and does not say whether every plan includes it.
- Apartments with a maximum occupancy and a currency, all offered ones in one currency.

**In Smoobu**

1. In Smoobu, open Settings > Advanced > API Keys and copy your API key.
2. Press **Generate Secret** next to it and copy the secret. Smoobu shows it only once, and the key alone is not enough: Smoobu accepts only signed calls since 2026-10-31.

**In the BizPlug portal**

1. **Smoobu API key** and **Smoobu API secret** (required).
2. **Your booking page** (optional): where guests book and pay on your own site. It may use `{apartment_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Smoobu apartment IDs** (optional): only these apartments, separated by commas. Empty offers your apartments (the first 50).
4. Press **Connect**. The adapter checks the key and secret and reads the apartments with Smoobu; it refuses a key Smoobu does not accept, an apartment that cannot be offered, apartments in two currencies, or an account with nothing to offer.

**How guests book:** On your booking page when you gave one; a request is always offered, and it lands in Smoobu as a booking marked as not paid, which you keep to accept or cancel to decline. Nothing is paid in the chat.

**Good to know**

- A request blocks the nights in Smoobu at once (and on the channels Smoobu syncs), as a real booking, until you cancel it.
- The quoted total is Smoobu's own price for the stay; Smoobu's documentation does not say whether it includes cleaning fees, extra-guest charges or taxes.
- No check-in times, rules, photos or descriptions are shown. At most 50 apartments, one currency per connection.
- The adapter has not been run against a live Smoobu account yet; it is built from Smoobu's published API documentation.

#### Beds24

Listed: it can be connected in the portal. Code and details: [vacation-rentals/beds24/](vacation-rentals/beds24/README.md).

**You need**

- A Beds24 account whose rooms have daily prices set (Beds24 answers nothing for a room without a price).
- Rooms priced in one currency, or the room IDs of the ones that are.

**In Beds24**

1. In Beds24, open Settings > Marketplace > API and make an invite code.
2. Give it the scopes `read:properties` and `read:inventory` (required), and `read:bookings` and `write:bookings` for booking requests. Without `write:bookings` guests can only book on your own page. Tick "Allow linked properties" if the rooms are in linked properties.
3. Copy the code. It works once, within 24 hours.

**In the BizPlug portal**

1. **Beds24 invite code** (required).
2. **Your booking page** (optional): where guests book and pay on your own site. It may use `{room_id}`, `{property_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Beds24 room IDs** (optional): only these room types, separated by commas, at most 50. Empty offers every room type (the first 50).
4. Press **Connect**. The adapter exchanges the code and checks the rooms with Beds24 before it answers.

**How guests book:** On your booking page when you gave one; with `write:bookings`, also as a Beds24 booking with the status Request, which you confirm or cancel in Beds24. Nothing is held or paid before that.

**Good to know**

- A connection that is not used for 30 days ends at Beds24; connect again with a new invite code then.
- A room type with several units is one unit, booked one room at a time.
- The quoted total is Beds24's own offer price for the stay; Beds24's documentation does not say whether it includes cleaning fees or taxes.
- The adapter has not been run against a live Beds24 account yet (Beds24 has no sandbox): no listing is published until it has.

#### Hostaway

Listed: it can be connected in the portal. Code and details: [vacation-rentals/hostaway/](vacation-rentals/hostaway/README.md).

**You need**

- A Hostaway account with API access. Whether any Hostaway plan lacks it has not been checked.
- Active listings with a name and a guest capacity, priced in one currency.
- Your own booking page, on https: it is required, because guests book there.

**In Hostaway**

1. In Hostaway, find your account ID and make an API key. The adapter's README names the place as Settings > Hostaway API; this path has not been checked against a live account.

**In the BizPlug portal**

1. **Hostaway account ID** and **Hostaway API key** (required).
2. **Your booking page** (required): where guests book and pay on your own site. It may use `{unit}` (the Hostaway listing ID), `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Hostaway listing IDs** (optional): only these listings, separated by commas, at most 50. Empty offers your active listings (the first 50).
4. Press **Connect**. The adapter checks the account ID and key and lists the listings with Hostaway before it answers.

**How guests book:** On your booking page only, through a link that works for 24 hours after the quote. The adapter offers no request to the host and no BizPlug checkout.

**Good to know**

- The quoted total is Hostaway's own price for the stay. Hostaway's documentation counts a damage deposit inside it in its example; whatever Hostaway counts there is quoted. That your booking page shows the same total is yours to make sure of.
- Disconnecting does not end Hostaway's access token; it ends by itself, or when you make a new API key in Hostaway.
- The adapter has not been run against a live Hostaway account yet: no listing is published until it has.

#### Cloudbeds

Listed: it can be connected in the portal. Code and details: [hospitality/cloudbeds/](hospitality/cloudbeds/README.md).

**You need**

- A Cloudbeds property and a user with the "API and Integration" permission (Cloudbeds recommends an administrator). Self-service API access may depend on the property's Cloudbeds plan.
- Your own booking page, or the property's Cloudbeds booking engine: a property with neither cannot connect.

**In Cloudbeds**

1. In Cloudbeds, open Account > Apps & Marketplace > API Credentials and press **+ New Credentials** (any name and category; the redirect address may be `https://localhost`).
2. Press **Create** in the API Key column of that row, choose the scopes `read:hotel`, `read:room` and `read:rate`, and log in again to approve them.
3. Copy the key. It starts with `cbat_` and is shown once.

**In the BizPlug portal**

1. **Cloudbeds API key** (required).
2. **Cloudbeds property ID** (optional): needed only when your key opens several properties; the connect answer then lists them.
3. **Your booking page** (optional): where guests book and pay on your own site. It may use `{room_type_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`. Empty uses your Cloudbeds booking engine.
4. **Cloudbeds room type IDs** (optional): only these room types, separated by commas. Empty offers every room type of the property (the first 50).
5. Press **Connect**. The adapter checks the key, the property, the currency and the room types with Cloudbeds before it answers.

**How guests book:** On your booking page with the stay filled in when you gave one; otherwise on your Cloudbeds booking engine, where the guest picks the dates again. No reservation is made in Cloudbeds by the adapter.

**Good to know**

- Only the base rate is read and quoted: no other rate plans and no promo codes. The quoted total is Cloudbeds' own, with its fees and taxes.
- Cloudbeds ends a key that is not used for 30 days. A deleted or regenerated key, or one whose user is no longer active, means connecting again with a new key.
- The adapter has not been run against a live Cloudbeds account yet: no listing is published until it has.

#### Channex

Not listed yet: it cannot be connected in the portal. Code and details: [hospitality/channex/](hospitality/channex/README.md).

**You need**

- A Channex account that can make an API key (Channex gives API keys to accounts with an active subscription), with the property's room types and rate plans set up.
- For each room type to offer, a rate plan of the property's own that is sold per room, all in one currency.
- To quote the total of a stay: your own booking page, and nightly rates in Channex that are the whole price.

**In Channex**

1. In Channex, open your organisation's page, then **API Keys**, and press **Create new API Key**. Give the key access to the property to offer.
2. Copy the key. It is shown once.

**In the BizPlug portal**

1. **Channex API key** (required).
2. **Channex property ID** (optional): needed only when your key opens several properties; the connect answer then names some of them.
3. **Your booking page** (optional): where guests book and pay on your own site. It may use `{room_type_id}`, `{rate_plan_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`. Needed to quote totals.
4. **Quote the total of a stay** (optional): `none`, the default, gives open nights and nightly rates only. `nightly_rates` quotes the sum of your nightly rates in Channex; choose it only when nothing is charged on top of them.
5. **Channex rate plan IDs** (optional): the rate plan to offer for each room type, separated by commas, at most 25. Empty offers each room type that has one rate plan of its own.
6. Press **Connect**. The adapter checks the key, the property, the rate plans and their currency with Channex before it answers.

**How guests book:** On your own booking page with the stay filled in, and only for a stay whose total was quoted. Without a total the plugin offers to ask you. No booking is made in Channex by the adapter.

**Good to know**

- Channex holds a rate for each night, not the total of a stay. No total is quoted unless you chose `nightly_rates`, and even then none is quoted when Channex shows a tax or fee on top of the rate, or a fee for a child in the stay.
- Rate plans sold per person, rate plans a channel made, and dorms are not offered. A room type with several rate plans of its own is left out unless you name one.
- Not listed yet: the adapter is not deployed and has not been run against a live Channex account.

#### OwnerRez

Listed: it can be connected in the portal. Code and details: [vacation-rentals/ownerrez/](vacation-rentals/ownerrez/README.md).

**You need**

- An OwnerRez account with active properties that have a name and a number of guests, priced in one currency.
- A page where guests book: your own booking page, or each property's public website as set in OwnerRez.

**In OwnerRez**

1. In OwnerRez, open **Settings**, **Advanced Tools**, **Developer/API Settings** and create a personal access token. It starts with `pt_`.
2. Copy the token. OwnerRez shows it once.

**In the BizPlug portal**

1. **OwnerRez account email** (required): the email address you sign in to OwnerRez with.
2. **OwnerRez personal access token** (required).
3. **Your booking page** (optional): where guests book and pay on your own site. It may use `{unit}` (the OwnerRez property ID), `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`. Empty sends guests to each property's public website as set in OwnerRez; a property without one is then not offered.
4. **OwnerRez property IDs** (optional): only these properties, separated by commas, at most 50. Empty offers your active properties (the first 50).
5. Press **Connect**. The adapter checks the email and token and lists the properties with OwnerRez before it answers.

**How guests book:** On your booking page, or on the property's public website, through a link that works for 24 hours after the quote. The adapter offers no request to the host and no BizPlug checkout, and makes no booking in OwnerRez.

**Good to know**

- The quoted total is the sum of the charges of OwnerRez's own quote for the stay (rent, fees and taxes); OwnerRez's quote names no total. The adapter asks for a test quote, which OwnerRez prices and does not save. That your booking page shows the same total is yours to make sure of.
- A personal access token is for an account's own use: OwnerRez lets one address use the tokens of two accounts in 24 hours. An adapter that many businesses share needs OwnerRez's own sign-in for apps: it is written (msg2ai/bizplug-plugins#95), not yet run against OwnerRez, and waits for an app of the adapter's operator at OwnerRez.
- Disconnecting does not end the personal access token: delete it in OwnerRez.
- The adapter has not yet been run against a live OwnerRez account: connect it on a test plugin first and check its homes, open nights and prices against OwnerRez.

#### Custom API

Listed: it can be connected in the portal. Code and details: [vacation-rentals/direct-api/](vacation-rentals/direct-api/README.md).

**You need**

- A booking system of your own with an API on an https address, offering four calls: your homes, each home's nightly rates, the total of a stay and an iCalendar feed of its reserved dates. The adapter's README describes each call; its code (`src/client.ts`) names every field and error code.
- An API key for it, and the id of each home to offer.
- Active homes that say how many guests they sleep, priced in one currency.

**In your booking system**

1. Have whoever built your booking system check its four calls against the adapter's README, and make the reserved-dates feed answer for each home: one event per reservation, its end date not included.
2. Ask for the API address BizPlug calls (the part before /listings, /rates, /quote and /ecbo), an API key, and the ids of the homes to offer.

**In the BizPlug portal**

1. **API address** (required) and **API key** (required).
2. **Currency (optional)**: the three-letter code you price in. Empty: USD.
3. **Home ids (optional)**: only these homes, separated by commas, at most 50. Empty offers every active home that has a guest count (the first 50).
4. Press **Connect**. The adapter reads your homes with your booking system before it answers, so a wrong address or key is refused with the reason.

**How guests book:** On your website: the home's page with the dates and guests filled in. The nightly prices shown are a guide; the total quoted is your website's own for the exact dates and guests. Nothing is written to your booking system.

**Good to know**

- Reserved dates come from your feed each time a guest asks: it is read again every two minutes, so you no longer upload them as a file. A reservation your feed marks cancelled frees its nights.
- A feed that cannot be read is refused as a whole. When it or the rates cannot be read, the plugin shows the homes and dates you published instead, and the error shows on the Integrations tab.
- BizPlug waits 8 seconds for a calendar and asks for up to 20 homes at once. A system that answers slowly (several seconds per call) can make a month fail when you offer many homes.
- The adapter was run read-only against one booking system before it was listed, and no booking was completed through the link. Connect it on a test plugin first and check its homes, open nights and prices against your website.

### Orders: `order/1`

For plugins that take orders (restaurants, cafés, shops). Connected under **Ordering and shop systems (POS, e-commerce)**. On test, ask for the menu or a product and a basket, and check the items, the options and the total.

#### Tilby

Listed: it can be connected in the portal. Code and details: [restaurants/tilby/](restaurants/tilby/README.md).

**You need**

- A Tilby shop with its menu on sale: items with a price, and a department with a VAT rate (an item without them is shown but not quoted).
- A static API token for your shop. Tilby issues it per integration; it is not self-serve, and the integration must first be certified by Tilby.

**In Tilby**

1. Get the static token for your shop from Tilby for this integration. The adapter's README does not name a place in Tilby where you make it, and this has not been checked against a live account.
2. Choose which of Tilby's ten price lists online orders use.

**In the BizPlug portal**

1. **Tilby API token** (required).
2. **Price list for online orders** (optional): 1 to 10, default 1.
3. **Pickup hours (optional)**: for example `mon-fri 12:00-14:30 19:00-23:00; sat-sun 19:00-23:30`. Tilby's API has no opening hours, so empty means any time, and you confirm each order.
4. **Minutes to prepare an order (optional)**: default 20. **Time zone (optional)**: default `Europe/Rome`.
5. Press **Connect**. The adapter checks the token with Tilby, which also names the shop.

**How customers order:** The customer orders for pickup from your Tilby menu at a signed price; the order reaches Tilby as an open take-away sale that you confirm, and it is paid at the till.

**Good to know**

- Pickup only: no delivery, and no payment in BizPlug.
- Whether an order shows on the till and in the kitchen, and whether it prints, has not been checked yet.
- The adapter has not been run against a live Tilby shop yet: every test runs against a stand-in built from Tilby's published API.

#### Foodics

Not listed yet: it cannot be connected in the portal. Code and details: [restaurants/foodics/](restaurants/foodics/README.md).

**You need**

- A Foodics branch that receives online (API) orders (Foodics console: Branches, the branch).
- An access token for a Foodics app. Foodics has no self-serve API keys: an app is created by Foodics, and you authorize it in your Foodics console.

**In Foodics**

1. Authorize the app in your Foodics console. Whoever runs the app's sign-in gives you, or BizPlug, the access token. The token does not expire; you can revoke it in your console.
2. Note the reference (such as `B01`) of the branch that takes the orders, if more than one branch receives online orders.

**In the BizPlug portal**

1. **Foodics access token** (required).
2. **Branch reference (optional)**: empty uses your only branch that receives online orders; with several, name one.
3. **Menu group ID (optional)**: only the products of this menu group, such as an online menu. Empty: every active product.
4. **Pickup hours (optional)**: for example `mon-thu 12:00-23:00; fri 13:00-23:30; sat-sun 12:00-23:00`. Empty: any time, and you accept each order. **Minutes to prepare an order (optional)**: default 20. **Time zone (optional)**: empty uses the offset in your Foodics settings.
5. Press **Connect**. The adapter checks the token, your settings, the branch and that the menu has an active product.

**How customers order:** The customer orders for pickup at a total Foodics itself computes, with your VAT and rounding; the order reaches the branch's cashier as a pending order you accept or decline, paid at pickup.

**Good to know**

- Pickup only; no combos, discounts, coupons or loyalty. Products with a modifier that has free options are shown but not quoted.
- One branch per connection, and at most 500 products.
- The adapter has not been run against a live Foodics account yet: every test runs against a stand-in built from Foodics' published API, and it is not connectable yet.

#### Loyverse

Listed: it can be connected in the portal. Code and details: [restaurants/loyverse/](restaurants/loyverse/README.md).

**You need**

- A Loyverse account. Whether access tokens need a paid add-on on some plans is not confirmed: check your Back Office.
- Fixed prices for what you sell online, with taxes included in the price. Items with variable prices, sold by weight, or with an added tax are shown but not quoted.

**In Loyverse**

1. Make a personal access token in the Back Office: **Integrations, Access tokens, Add access token**. It gives full access to your account.
2. Add a payment type for BizPlug orders: **Settings, Payment types**, of type Other, named `BizPlug` (or another name you give at connect), available in the store.

**In the BizPlug portal**

1. **Loyverse access token** (required).
2. **Time zone** (required): for example `Europe/Lisbon`. Loyverse's API does not give it.
3. **Store ID (if you have several stores)** (optional): connect without it to see each store's name and ID.
4. **Payment type for BizPlug orders** (optional): default `BizPlug`. **Pickup hours (optional)**: empty means any time. **Minutes to prepare an order (optional)**: default 20.
5. Press **Connect**. The adapter checks the token, the store and the payment type, and reads the menu once.

**How customers order:** The customer orders for pickup and pays the signed total in BizPlug's checkout; the paid order is then saved in Loyverse as a sales receipt with source BizPlug.

**Good to know**

- Loyverse's API cannot hold an unpaid order, so there is no order for you to confirm: only paid orders reach Loyverse. BizPlug's checkout is not built yet, so until it is nothing is paid or written.
- Whether a receipt made this way reaches the kitchen printer, the Kitchen Display app or the POS is not documented and not checked: watch your receipts.
- A held order reserves nothing in Loyverse. At most 1,000 items are read.
- The adapter has not been run against a live Loyverse account yet: every test runs against a stand-in built from Loyverse's published API.

#### Clover

Listed: it can be connected in the portal. Code and details: [restaurants/clover/](restaurants/clover/README.md).

**You need**

- A Clover merchant account in North America, Europe or Latin America (or a developer sandbox test merchant).
- Items on your menu with a fixed price, and an order type for pickup orders (**Setup, Order Types**): Clover needs one to create an order.

**In Clover**

1. Make an API token in the Clover Dashboard: **Account & Setup, API Tokens, Create new token**, with read access to Merchant, Inventory and Orders and write access to Orders.
2. Find your 13-character merchant ID in the Dashboard (its web address after `/m/`, or under Account & Setup). This place has not been checked against a live account.

**In the BizPlug portal**

1. **Clover merchant ID** and **Clover API token** (required).
2. **Clover region** (optional): `na` (United States and Canada, default), `eu`, `la`, or `sandbox`.
3. **Order type for these orders (optional)**: the name of a Clover order type, such as Take Out. Empty: your take-out or pickup type, else your default one.
4. **Pickup hours (optional)**: for example `mon-fri 07:00-15:00; sat 08:00-14:00`. Empty: any time, and you confirm each order. **Minutes to prepare an order (optional)**: default 20.
5. Press **Connect**. The adapter checks the token with Clover and refuses a currency without two decimals, a merchant with no time zone, no usable order type, or no item.

**How customers order:** The customer orders for pickup at a total Clover itself computes, with its tax; the order appears open and unpaid on your Clover devices and is paid at the till.

**Good to know**

- A basket Clover discounts or adds a service charge to is not quoted. No images, descriptions or allergens: Clover's inventory API has none.
- Whether the order prints to a kitchen printer, and whether it works for European and Latin American merchants, has not been checked.
- The adapter has not been run against a live Clover merchant yet: every test runs against a stand-in built from Clover's published API.

#### Lightspeed Restaurant

Not listed yet: it cannot be connected in the portal. Code and details: [restaurants/lightspeed-restaurant/](restaurants/lightspeed-restaurant/README.md).

**You need**

- A Lightspeed Restaurant K-Series account with online ordering set up for the location: the Order and Pay (Online Ordering) API enabled, a POS device that accepts online orders, and a takeaway order profile.
- A menu whose items have SKUs and prices that include tax.
- A login that can approve the access the adapter asks for (`orders-api`, `financial-api`, `offline_access`).

**In Lightspeed Restaurant**

1. Nothing beforehand: you sign in at Lightspeed when you connect. Lightspeed gives API access by approval, so the adapter's operator needs an API client issued by Lightspeed first, which is one reason it is not listed yet.

**In the BizPlug portal**

1. Press **Connect**, sign in at Lightspeed and approve the access. There is nothing to type in the portal.
2. On the adapter's own settings page, choose the location's **menu** online orders show and the **takeaway order profile** orders are placed under (its prices are the menu's).
3. Optionally give **pickup hours** (for example `mon-fri 12:00-14:30 19:00-23:00; sat-sun 19:00-23:30`; empty: any time) and the **minutes to prepare** an order (default 20).
4. The adapter then sets up a notification endpoint at Lightspeed for the connection and sends you back to BizPlug.

**How customers order:** The customer orders for pickup from your Lightspeed menu at a signed price; the order reaches your POS as an unpaid To Go order, and it is paid at pickup.

**Good to know**

- Not listed yet: nothing is deployed, and the adapter has not been run against a real Lightspeed account: it is built from Lightspeed's public documentation and tested against a stand-in.
- Pickup only: no delivery, combos, table orders, discounts or tips, and no payment in BizPlug. At most 10 locations and 500 items per menu.
- No price is quoted while the location is not ready for online orders, or where tax is added at the till (North American menus, usually).
- An order cannot be withdrawn through the plugin: the customer calls the restaurant. Its state comes only from Lightspeed's notifications; if none comes, it stays requested.

#### Square

Not listed yet: it cannot be connected in the portal. Code and details: [restaurants/square/](restaurants/square/README.md).

**You need**

- A Square account in the United States, Canada, the United Kingdom, Ireland, France, Spain, Australia or Japan that can take card payments.
- Your menu in Square: items with a fixed price that customers pick up.
- Opening hours for the location, in your Square Dashboard. Without them you type your pickup hours when you connect.

**In Square**

1. Nothing beforehand: you sign in at Square when you connect. The adapter's operator needs an application of its own at Square, which is one reason it is not listed yet.

**In the BizPlug portal**

1. Press **Connect**, sign in at Square and press **Allow**. The adapter asks to read your locations, menu and stock, and to make and read orders and their payments.
2. With several locations, choose the one this plugin is for.
3. The page you come to shows your menu and prices as customers will see them. Take the tick off what does not belong there, check the pickup hours and give the minutes an order takes (15, unless you change it). Two boxes are yours to tick: things marked as alcoholic, and tips.
4. Press **Connect** at the end of that page. If you typed pickup hours of your own, it shows them once more the way they were read: press **Connect** again when they are right. You are back in BizPlug.

**How customers order:** The customer gets the exact total Square itself works out, with your taxes and automatic discounts, pays it on Square's own payment page, and follows the order on a page with a four-character code. The order reaches you in Square once it is paid, for pickup, under the customer's name; its note begins with the same code.

**Good to know**

- Not listed yet: nothing is deployed. The adapter has been run from start to finish on Square's own sandbox, with play money, but not with a real shop.
- Customers pay when they order. Square does not support an order that comes in unpaid by its API and is paid at your till.
- Pickup only, during your hours: no delivery, no eating in, no coupons and no loyalty points. Gift cards are not sold.
- An order nobody pays for never reaches you. Its payment page is closed within 25 minutes of the price; for a chosen time, when you would have to start on it, and after a day at the latest.
- Once an order is paid, only you can cancel it and give the money back, in Square.

#### Shopify

Listed: it can be connected in the portal. Code and details: [retail/shopify/](retail/shopify/README.md).

**You need**

- A Shopify store with at least one active product.
- An app made in Shopify's Dev Dashboard by the store's own organization and installed on the store, or a custom app made in the store admin before 2026.

**In Shopify**

1. Sign in to the Dev Dashboard (dev.shopify.com) with the account that owns your store, and check under **Stores** that the store is listed: the app must be in the same organization as the store.
2. **Apps**, **Create app**: give it a name, enter the scopes `read_products,read_inventory,write_draft_orders,read_orders` under **API access**, press **Create app** and then **Release**.
3. In the app's **Settings**, under **Access requests**, open **Protected customer data**, choose **Level 1: Customer data** with a reason (App functionality) and press **Save**. Without it the connection passes, but Shopify refuses every price quote.
4. On the app's **Overview**, under **Installs**, press **Test app**, choose your store and press **Install**.
5. Copy the app's client ID and client secret (Settings, Credentials; press Reveal for the secret). With a custom app made in the store admin before 2026, copy its Admin API access token (`shpat_...`) instead.

**In the BizPlug portal**

1. **Shopify store address** (required): your `your-store.myshopify.com` address.
2. **App client ID** and **App client secret** (optional): the Dev Dashboard app's credentials. Or **Admin API access token (older apps)** (optional) instead, for a custom app made before 2026.
3. **Pickup hours (optional)**, in your shop's time zone, for example `mon-fri 09:00-18:00; sat 10:00-16:00`. Empty: any time, and you confirm each order. **Minutes to prepare an order (optional)**: default 60.
4. **Hours to hold the items (optional)**: how long a draft order holds its items in stock while you confirm it. Default 24; 0 does not hold them.
5. Press **Connect**. The adapter checks the credentials, the app's scopes, the shop and that it has an active product.

**How customers order:** The customer orders for pickup at a quoted total that Shopify itself priced and taxed; the order reaches Shopify as a draft order, which you confirm by completing it (Mark as paid, or Payment due later) and you take payment in store.

**Good to know**

- The adapter has run on one Shopify development store only (11 December 2026), and not yet with a customer in ChatGPT or Claude: connect it on a test plugin first. Its README says what that run showed and what is still to verify.
- Pickup only: no shipping or local delivery, no discount codes or automatic discounts, gift cards or subscriptions.
- Quotes are in the shop's currency only. Stock is the total over all locations, and the pickup address is the shop's address.
- Products with more than 25 variants are not shown in full in the menu, but can still be ordered.

#### WooCommerce

Listed: it can be connected in the portal. Code and details: [retail/woocommerce/](retail/woocommerce/README.md).

**You need**

- A WooCommerce shop at a public `https` address, with at least one published product.
- A WordPress user who manages the shop, to make a REST API key.

**In WooCommerce**

1. In WordPress, go to **WooCommerce > Settings > Advanced > REST API > Add key**, choose that user and permission **Read/Write**.
2. Copy the consumer key (`ck_...`) and consumer secret (`cs_...`). WooCommerce shows them once.

**In the BizPlug portal**

1. **Store address** (required): your shop's https address, for example `https://shop.example`.
2. **REST API consumer key** and **REST API consumer secret** (required).
3. **New orders arrive as** (optional): `on-hold` (default: stock is reduced and you confirm the order) or `pending` (pending payment, stock not reduced).
4. **Pickup hours (optional)**, for example `mon-fri 09:00-18:00; sat 10:00-16:00` (empty: any time, and you confirm each order), **Minutes to prepare an order (optional)** (default 60) and **Time zone (optional)** (default: your WordPress time zone).
5. Press **Connect**. The adapter reads your store's currency, address and tax settings, and needs a published product.

**How customers order:** The customer orders for pickup at a signed total with your VAT or sales tax; the order reaches WooCommerce on hold (or pending, if you chose that), you confirm it there and take payment in store.

**Good to know**

- The adapter has not been run against a real store yet: connect it on a test plugin first. Its README lists what is still to verify on a test store.
- The adapter works out the tax itself from your tax settings; an order whose WooCommerce total differs from the signed total is deleted and refused. Compound tax rates are not priced.
- Pickup only: no shipping or local delivery, coupons, product add-ons, bundles, grouped products or variations with an "any" attribute.
- A store that redirects (for example from `http` to `https`, or to `www.`) is refused.

#### BigCommerce

Listed: it can be connected in the portal. Code and details: [retail/bigcommerce/](retail/bigcommerce/README.md).

**You need**

- A BigCommerce store (any plan; a trial store works for trying it).
- Prices entered with tax (Settings > Tax). A store whose prices exclude tax can connect and show its catalog, but gets no signed quote.
- An active physical inventory location with a postal code: the pickup address.
- Products that are visible and physical.

**In BigCommerce**

1. In the control panel, go to **Settings > Store-level API accounts > Create API account**, type **V2/V3 API token**.
2. Give it the scopes **Products: read-only**, **Orders: modify**, **Information & settings: read-only** and **Store inventory: read-only**, and save.
3. Copy the access token and the API path (`https://api.bigcommerce.com/stores/<store hash>/v3/`). BigCommerce shows them once.

**In the BizPlug portal**

1. **Store hash** (required): from the API path; the whole path is read too.
2. **Access token** (required).
3. **Pickup location ID (optional)**: empty uses your first active physical location.
4. **Pickup hours (optional)**, for example `mon-fri 09:00-18:00; sat 10:00-16:00` (empty: the location's operating hours in BigCommerce, or any time if it has none), and **Minutes to prepare an order (optional)** (default 60).
5. Press **Connect**. The adapter reads your store, the pickup location, that it may read orders, and needs a visible physical product. A missing scope is shown to you; a missing order write scope only shows at the first order.

**How customers order:** The customer orders for pickup at a signed total; the order reaches BigCommerce as Awaiting Payment, you handle it as any other order and take payment at pickup.

**Good to know**

- The adapter has not been run against a real BigCommerce store yet: connect it on a test plugin first. Its README lists what is still to verify against a real account.
- Orders made this way send no order email (BigCommerce documents this). An order whose BigCommerce total differs from the signed total, for example from a price list or customer group price, is archived at once and refused.
- Pickup only: no shipping or delivery, coupons, promotions, bulk pricing, gift wrapping or digital products. A product with a required text, date, file, checkbox or product-list option cannot be ordered.
- Quotes are in the store's default currency. The menu shows up to 100 products without a search, 50 with one. A location's special opening hours (holidays) are not read.

#### Odoo

Listed: it can be connected in the portal. Code and details: [retail/odoo/](retail/odoo/README.md).

**You need**

- Odoo 17, 18 or 19 (or later) with the Sales app, on Odoo Online, odoo.sh or your own server.
- Access to Odoo's external API. On odoo.com that is only on the Custom plan; self-hosted and odoo.sh databases have it.
- A user the adapter acts as, with Sales rights. Orders appear as made by this user; a dedicated user ("BizPlug") makes them easy to find.
- Products marked *Can be sold*, with their sales price and customer taxes set, in that user's company.

**In Odoo**

1. Signed in as that user: avatar > **My Preferences** (or My Profile) > **Account Security** > **New API Key**.
2. Give it a name and a duration, and copy the key. Odoo shows it once.

**In the BizPlug portal**

1. **Odoo address** (required): the https address you open Odoo at, for example `https://mycompany.odoo.com`.
2. **Odoo API key** (required).
3. **Database name (Odoo 17 and 18, or several databases)** and **User login (Odoo 17 and 18)** (optional): needed on Odoo 17 and 18, the database name also when your server hosts several databases.
4. **Pickup hours (optional)**, in the user's time zone, for example `mon-fri 09:00-18:00; sat 10:00-16:00` (empty: any time, and you confirm each order), and **Minutes to prepare an order (optional)** (default 60).
5. Press **Connect**. The adapter signs in, reads the user's company and currency, and checks that it has a product to sell.

**How customers order:** The customer orders for pickup at a signed total taxed as Odoo taxes it; the order reaches Odoo as a quotation under Sales > Quotations, you confirm it there and take payment at pickup.

**Good to know**

- The adapter has not been run against a real Odoo database yet: connect it on a test plugin first. Its README lists what is still to verify against a real account.
- API keys last at most three months: make a new one and connect again before it runs out.
- Only simple percentage taxes are priced; a fixed, group or code tax, or a basket mixing included and added taxes, gets no quote. A quotation whose Odoo total differs from the signed total is deleted and refused.
- Pickup only: no delivery or shipping, pricelists, discounts, optional products, product images or stock counts. Odoo Point of Sale and Odoo 16 or earlier are not served.

### Table reservations: `table/1`

For restaurants that take table reservations (beside their ordering system). Connected under **Table reservation systems**. On test, ask for a table, and check the open times.

#### Tilby (tables)

Listed: it can be connected in the portal. Code and details: [restaurants/tilby/](restaurants/tilby/README.md).

**You need**

- Booking shifts set in Tilby: the open times come from them, every 30 minutes within each shift.
- A static API token for your shop. Tilby issues it per integration; it is not self-serve, and the integration must first be certified by Tilby.

**In Tilby**

1. Get the static token for your shop from Tilby for this integration. The adapter's README does not name a place in Tilby where you make it, and this has not been checked against a live account.
2. Optionally set an online seats limit on your shifts. Without one, every time is offered and you confirm each reservation by hand.

**In the BizPlug portal**

1. **Tilby API token** (required).
2. **Minutes of notice (optional)**: the shortest time from now a table can be asked for. Default 60.
3. **Time zone (optional)**: default `Europe/Rome`. Tilby's shift times are local and its API names no zone.
4. Press **Connect**. The adapter checks the token with Tilby.

**How guests reserve:** The guest picks an open time and party size; the reservation reaches Tilby as a provisional booking that you confirm.

**Good to know**

- A reservation is 90 minutes unless the shift sets its own length.
- Whether an online seats limit of 0 means no limit (as the adapter reads it) or no online bookings has not been checked.
- The adapter has not been run against a live Tilby shop yet: every test runs against a stand-in built from Tilby's published API.

#### resOS

Listed: it can be connected in the portal. Code and details: [restaurants/resos/](restaurants/resos/README.md).

**You need**

- A resOS account with the REST API add-on active on a paid plan. Without it, Connect says so.
- Opening hours set in resOS. A restaurant without any cannot connect.
- Seating areas marked bookable online, if you want guests to choose an area or party sizes checked against your tables.

**In resOS**

1. Copy your API key from resOS under **Settings, API integration**.

**In the BizPlug portal**

1. **resOS API key** (required).
2. **Time zone** (required): your restaurant's zone, for example `Europe/Copenhagen`. resOS's API does not say it.
3. **How reservations arrive** (optional): `request` (default), as requests you confirm in resOS, or `approved`, confirmed at once.
4. **Currency (optional)**: default EUR; no reservation is charged. **Restaurant name (optional)**: empty uses the name resOS gives on your bookings. **Minutes of notice (optional)**: default 60.
5. Press **Connect**. The adapter checks the key with resOS and reads your opening hours.

**How guests reserve:** The guest picks an open time and party size; the reservation reaches resOS as a request you confirm, or confirmed at once if you chose `approved`.

**Good to know**

- Open times are worked out from your opening hours, limits and bookings; resOS checks its tables again when the booking is made and may refuse it.
- No deposit, card guarantee or prepayment, no custom fields, and no waitlist bookings.
- resOS allows 60 calls a minute, shared by every restaurant one deployment serves.
- The adapter has not been run against a live resOS restaurant yet: every test runs against a stand-in built from resOS's published API.

### Appointments: `appt/1`

For plugins booked by the appointment (salons, clinics, studios, consultants). Connected under **Scheduling systems**. On test, ask for an appointment, and check the services, the open slots and the price.

#### Cal.com

Listed: it can be connected in the portal. Code and details: [appointments/calcom/](appointments/calcom/README.md).

**You need**

- A Cal.com account that can create an API key.
- Event types in Cal.com, with your hours and calendars set: Cal.com decides the open times.

**In Cal.com**

1. In Cal.com, go to Settings, Security, API keys and create a key. A live key starts with `cal_live_`, a test-mode key with `cal_`.

**In the BizPlug portal**

1. **Cal.com API key** (required).
2. **Event types to offer (optional)**: their ids or slugs, separated by commas. Empty offers every event type that is not hidden.
3. **Time zone (optional)**: default is the time zone of your Cal.com profile.
4. Press **Connect**. The adapter checks the key with Cal.com and reads your event types before it answers.

**How customers book:** In Cal.com, at once or as a request you confirm, as the event type's confirmation setting says; a paid event type, or one with a required question of your own, is booked (and paid) on your Cal.com page.

**Good to know**

- Seated and recurring event types are shown but not booked through the plugin, and a host cannot be chosen for team or round-robin event types. An event type that is not paid shows no price.
- Cal.com allows 120 API requests a minute per key; each open-times lookup is one request.
- The adapter has not been run against a live Cal.com account yet: it is tested against a stand-in built from Cal.com's API reference.

#### Acuity Scheduling

Listed: it can be connected in the portal. Code and details: [appointments/acuity/](appointments/acuity/README.md).

**You need**

- An Acuity Scheduling account with API access. Which plans include it is not documented and has not been checked.
- Appointment types on calendars (people or rooms).

**In Acuity Scheduling**

1. In Acuity Scheduling, open Integrations, API and scroll to API Credentials.
2. Copy your user ID (a number) and your API key.

**In the BizPlug portal**

1. **Acuity user ID** and **Acuity API key** (required).
2. **Appointment types to offer (optional)**: their ids, separated by commas; a private type is offered too when you name it. Empty offers every appointment type that is not private.
3. **Priced appointment types (optional)**: `page` (default) sends a priced type to your Acuity scheduling page; `visit` books it here, and the customer pays at the visit.
4. Press **Connect**. The adapter checks the user ID and key with Acuity and reads your appointment types before it answers.

**How customers book:** In Acuity at once; a priced type (unless you chose `visit`) or a type with a required intake question is booked on your Acuity scheduling page.

**Good to know**

- Acuity has no step where you confirm a booking, and the customer's note is not passed on: only an admin may set notes.
- Classes and series are shown but not booked through the plugin; add-ons, coupons and packages are not used.
- The adapter has not been run against a live Acuity account yet. Whether Acuity accepts an unpaid booking of a priced type through its API (the `visit` option) is still to verify.

#### Calendly

Listed: it can be connected in the portal. Code and details: [appointments/calendly/](appointments/calendly/README.md).

**You need**

- A Calendly user with at least one active one-on-one event type that does not require payment.
- A plan whose API can make bookings. Calendly's API reference does not say whether the Free plan can; this has not been checked.

**In Calendly**

1. In Calendly, open the Profile menu, Developer, Personal access tokens (or the Integrations page when Developer is not shown) and create a token.
2. Copy it: Calendly shows it once.

**In the BizPlug portal**

1. **Calendly personal access token** (required).
2. **Event types to offer (optional)**: their slugs (the end of the booking link) or uuids, separated by commas; a secret one is offered too when you name it. Empty offers every active event type that is not secret and does not require payment.
3. **Time zone (optional)**: default is the time zone of your Calendly user.
4. Press **Connect**. The adapter checks the token with Calendly and reads your event types before it answers.

**How customers book:** In Calendly at once; an event type with a required question only the customer can answer, or a location only the customer can fill in, is booked on its own Calendly page.

**Good to know**

- Calendly says personal access tokens are for internal applications, so the adapter is to move to signing in with Calendly before it goes live.
- Paid event types are not offered (Calendly's API cannot book them), no prices are shown, and only an event type's default length can be booked. Group events are shown, not booked.
- A booking cannot be moved through the plugin: the customer moves it on Calendly's own reschedule page.
- Calendly allows 50 API requests a minute per user on the Free plan and 500 on paid plans.
- The adapter has not been run against a live Calendly account yet: it is tested against a stand-in built from Calendly's API reference.

#### SimplyBook.me

Listed: it can be connected in the portal. Code and details: [appointments/simplybook/](appointments/simplybook/README.md).

**You need**

- A SimplyBook.me company with the API Custom Feature turned on. Which plans include it has not been confirmed.
- For customers to cancel through the plugin: an API User Key of one of your users.

**In SimplyBook.me**

1. In the SimplyBook.me admin, turn on Custom Features (Plugins), API.
2. On that feature's settings page, copy the API key and the API secret key.
3. Optional: under Settings, API User Keys, create a key for a user (it starts with `api_user_key_`). A user's password is never asked for.

**In the BizPlug portal**

1. **Company login** (required): `yourcompany` in `yourcompany.simplybook.me`.
2. **API key** and **API secret key** (required). The secret key lets the adapter read a booking's state and move it.
3. **User login (optional)** and **API User Key (optional)**: give both to let customers cancel through the plugin. Without them, customers cancel by contacting you.
4. **Time zone (optional)**: default is your SimplyBook.me company's time zone.
5. Press **Connect**. The adapter checks the credentials with SimplyBook.me and reads your company, services and Custom Features. The secret key cannot be checked then: a wrong one shows at the first state read, which asks you to connect again.

**How customers book:** In SimplyBook.me at once, or as a booking you approve when Approve booking is on; a priced service with Accept payments on, or a service with a required additional field, is booked on your SimplyBook.me booking site.

**Good to know**

- Classes, group bookings, recurring series and products are not offered. One location per connection, and a moved booking keeps its performer.
- The customer's note is not passed to SimplyBook.me: its booking call has no free-text field.
- The adapter has not been run against a live SimplyBook.me account yet: it is tested against a stand-in built from SimplyBook.me's API documentation.

#### Zoho Bookings

Listed: it can be connected in the portal. Code and details: [appointments/zoho-bookings/](appointments/zoho-bookings/README.md).

**You need**

- A Zoho Bookings account with at least one one-to-one appointment service that has staff assigned.
- Access to the Zoho API console of your data centre, to make a Self Client.
- Enough API calls a day: Zoho allows 250 on Free, 1,000 on Basic and 3,000 on Premium and Zoho One, and open times cost one call per day and staff member.

**In Zoho Bookings**

1. In the Zoho API console of your data centre (`api-console.zoho.<your domain>`; the address outside the US has not been checked), create a **Self Client** and copy its Client ID and Client Secret.
2. Under **Generate Code**, enter the scope `zohobookings.data.CREATE`, pick a duration and copy the grant code. It is used once, within the minutes you chose.

**In the BizPlug portal**

1. **Zoho data centre** (required): where your Zoho account lives, from the address you sign in at (zoho.com is `us`, zoho.eu `eu`, zoho.in `in`, zoho.sa `sa`, zohocloud.ca `ca`...).
2. **Self Client: Client ID** and **Self Client: Client Secret** (required).
3. **Grant code**, or **Refresh token (instead of a grant code)** if you already have one with scope `zohobookings.data.CREATE`. Both are optional in the form, but one of them is needed.
4. **Workspace id (optional)**: needed only when your Zoho Bookings has several workspaces.
5. **Services to offer (optional)**: their ids, separated by commas. Empty offers every service of the workspace.
6. **Time zone (optional)**: used only when Zoho does not say the time zone of its open times.
7. Press **Connect**. The adapter exchanges the grant code with Zoho for a refresh token and reads your workspaces, services and one day's open times before it answers.

**How customers book:** In Zoho Bookings at once, with the staff member the customer chose or the one who is free at that time.

**Good to know**

- When the day's API calls run out, the adapter gives no open times until Zoho's day resets, and the plugin falls back to your published hours.
- Classes, resources and collective bookings are shown but not booked. One workspace per connection. Custom booking fields are not sent and prepaid services are not detected (both to verify).
- The adapter has not been run against a live Zoho account yet: it is tested against a stand-in built from Zoho's API reference.

#### Mindbody

Not listed yet: it cannot be connected in the portal. Code and details: [wellness/mindbody/](wellness/mindbody/README.md).

**You need**

- A Mindbody site with appointment session types bookable online, and staff who give them.
- A staff login of that site that may book appointments. A login of its own for BizPlug is best: it shows who booked, and it can be switched off on its own.
- Mindbody's approval: Mindbody must approve the adapter's developer account for live access, and the site owner then activates the integration. Until both have happened, Mindbody refuses calls for your site.

**In Mindbody**

1. Activate the integration for your site with the Mindbody activation link the adapter's operator sends you.
2. Create (or choose) a staff login that may book appointments.
3. Note your site id and, when you have several locations, the id of the location customers book at.

**In the BizPlug portal**

1. **Mindbody site id** (required).
2. **Staff username** and **Staff password** (required): the staff login above.
3. **Location id (when you have several)** (optional): empty uses your only location. One location per connection.
4. **Session types to offer (optional)**: their ids, separated by commas. Empty offers every appointment session type that is bookable online.
5. **How appointments are made (optional)**: `instant` (default) books at once; `request` adds appointment requests you accept in Mindbody.
6. **Time zone (optional)**: default is your Mindbody site's time zone.
7. Press **Connect**. The adapter signs in with the staff login, reads your site and its locations and checks your choices before it answers.

**How customers book:** In Mindbody, at once or as a request you accept there, as you chose; the customer is matched to an existing client by email or added as a new one.

**Good to know**

- Not listed yet: nothing is deployed. Plugins connect `appt/1` from 0.100.0, once a listing is published.
- Appointments only: classes, enrollments and courses are not covered. No price is shown and no pass is applied: you settle payment as usual.
- A site that requires more client fields than name, email and phone may refuse new clients (to verify); existing clients book as usual.
- The adapter has not been run against a live Mindbody site yet: it is tested against a stand-in built from Mindbody's Public API v6.

#### HubSpot

Listed: it can be connected in the portal. Code and details: [appointments/hubspot-meetings/](appointments/hubspot-meetings/README.md).

**You need**

- A HubSpot account (any edition, Free included) with scheduling pages (meeting links) whose open times come from a connected Google or Office 365 calendar.
- A super admin, or a user with the Developer tools permission, to make a service key.

**In HubSpot**

1. In HubSpot, go to **Development > Keys > Service keys > Create service key**.
2. Give it the scopes `scheduler.meetings.meeting-link.read`, `crm.objects.contacts.read` and `crm.objects.contacts.write`.
3. Copy the key: it starts with `pat-`. An existing private app's access token works too.

**In the BizPlug portal**

1. **HubSpot service key** (required).
2. **Scheduling pages to offer (optional)**: their ids or slugs, separated by commas. Empty offers every scheduling page of the account (the first 25).
3. **Time zone (optional)**: default is the time zone of your HubSpot account.
4. Press **Connect**. The adapter checks the key with HubSpot and reads your scheduling pages and their booking information before it answers.

**How customers book:** In HubSpot at once (a calendar event, a contact and a CRM meeting), or as a request you confirm when the page is offline; a page with a payment link, a required question of your own or a required consent checkbox is booked on the HubSpot page itself.

**Good to know**

- A meeting cannot be cancelled or moved through the plugin: HubSpot's API does neither, so the customer contacts you. No prices are shown, and group or round-robin members cannot be chosen.
- The customer's note and guests are not passed to HubSpot.
- The adapter has not been run against a live HubSpot account yet: it is tested against a stand-in built from HubSpot's API reference. Among other things, the units of the booking's start time and length are to verify.

#### Zenoti

Listed: it can be connected in the portal. Code and details: [wellness/zenoti/](wellness/zenoti/README.md).

**You need**

- A Zenoti organization with API access (whether every plan includes it is not stated in Zenoti's docs), and an administrator with the **Manage API Keys** and **Manage Apps** permissions.
- Services enabled for the online catalog, and therapists enabled for it with schedules: only what the online catalog offers is offered.
- One center per connection: a chain connects each center separately.

**In Zenoti**

1. In Zenoti, at organization level, go to **Configuration > Integrations > Apps** and add a backend app.
2. Give it read and write access to centers, guests and appointments, then press **Generate API Key** and copy the key. A key is valid for one year and must then be renewed in Zenoti.

**In the BizPlug portal**

1. **Zenoti API key** (required).
2. **Center (id or code)** (optional): the center customers book in. Needed when your organization has more than one center.
3. **Time zone (optional)**: such as `Europe/Amsterdam`. Default: read from the center's time zone in Zenoti; a zone the adapter cannot map must be given here.
4. Press **Connect**. The adapter checks the key by listing your centers; the center must have at least one service customers can book online.

**How customers book:** In Zenoti at once, as a confirmed appointment on an open invoice the center collects at the visit; the customer can also move or cancel it through the plugin.

**Good to know**

- A cancellation inside the center's cancellation-fee window is refused, so no fee is charged through the chat. A price is shown only when it includes tax.
- One customer and one service per appointment: no group bookings, add-ons, packages, classes or memberships, and no payment in the chat.
- Zenoti allows 60 API calls a minute for the whole organization, and open times cost two calls per day shown.
- The adapter has not been run against a live Zenoti account yet: it is tested against a stand-in built from Zenoti's API reference. Among other things, the appointment status numbers are to verify.

#### Boulevard

Listed: it can be connected in the portal. Code and details: [wellness/boulevard/](wellness/boulevard/README.md).

**You need**

- Boulevard's Enterprise tier: Boulevard limits custom apps to it, and provisions a developer account and a sandbox business on request.
- A Boulevard app registered and installed on your business. Apps are private to the business that registers them, so each business (or the agency that runs its Boulevard) registers its own.
- Online booking turned on for the location, and online rescheduling for appointments to be moved.

**In Boulevard**

1. In Boulevard's Developer Portal, open Manage Apps, Create new app, and register a machine-to-machine app (`token_distribution: offline`) with the scopes listed in the adapter's README.
2. Install it from Manage Business, Apps & Integrations, Custom Apps, and approve the consent screen.
3. Copy the app's OAuth client ID and client secret (Manage Apps, OAuth Credentials) and your business ID, as the Developer Portal shows them.

**In the BizPlug portal**

1. **Boulevard business ID**, **App client ID** and **App client secret** (required).
2. **Location ID (optional)**: needed only when the business has several locations; one connection per location.
3. **Currency (optional)**: `USD` or `CAD`, the currency of your Boulevard prices. Empty: prices are not shown.
4. **Your booking page (optional)**: your own online booking page, for services that need a card or answers at booking. Default: Boulevard's custom booking URL.
5. Press **Connect**. The adapter gets a token from Boulevard, reads your business and its locations, picks the location and reads the menu before it answers.

**How customers book:** In Boulevard at once, and Boulevard emails its own confirmation; a service that needs a card or has a required booking question is booked on your booking page.

**Good to know**

- Add-ons, options, group bookings, classes, packages and memberships are not offered. A moved appointment keeps the same person.
- Cancelling through the plugin is assumed not to charge your Boulevard cancellation fee; this is still to verify, as is whether the app's scopes cover every call.
- The adapter has not been run against a live Boulevard business yet: it is built from Boulevard's public developer documentation and tested against a stand-in.

#### Vagaro

Listed: it can be connected in the portal. Code and details: [wellness/vagaro/](wellness/vagaro/README.md).

**You need**

- API access enabled on your Vagaro account: Vagaro turns it on by request (its Enterprise Sales Team). Which plans qualify is not documented.
- Services with at least one person who performs them, and a Vagaro listing page or another booking page of your own.

**In Vagaro**

1. Open Settings, Developers, APIs & Webhooks and copy your client ID and client secret.
2. Note your region: the subdomain of your Vagaro login address, such as `us04`.

**In the BizPlug portal**

1. **Vagaro region**, **Client ID** and **Client secret** (required).
2. **Time zone** (required): your location's zone, for example `America/New_York`. Vagaro's API does not say it.
3. **Business ID (optional)**: needed only when your credentials open several locations; one connection per location.
4. **Your booking page (optional)**: where customers book. Default: your Vagaro listing page.
5. Press **Connect**. The adapter checks the credentials with Vagaro and reads your services.

**How customers book:** The plugin shows your services, staff and real open times; the customer books the chosen time on your own Vagaro page, where Vagaro takes any card or deposit you ask for.

**Good to know**

- Read-only: Vagaro's API cannot make, move or cancel an appointment, so the booking page opens on your business, not on the chosen time.
- A price is shown only when Vagaro shows it online and every person charges the same.
- The adapter has not been run against a live Vagaro business yet: every test runs against a stand-in built from Vagaro's published documentation. Connect it on a test plugin first.

#### NexHealth

Listed: it can be connected in the portal. Code and details: [dental/nexhealth/](dental/nexhealth/README.md).

**You need**

- A NexHealth API key that reaches your practice. NexHealth issues keys to a developer account, and your practice is onboarded to it with a sync of your health record system; whoever holds that account (your practice, its IT provider, or the adapter's operator) gives the key. Production calls spend that account's NexHealth API credits.
- Appointment types marked bookable online in NexHealth, and providers with working hours that take them.
- NexHealth writing appointments into your practice's system for the location. Without it, only your booking page is offered.

**In NexHealth**

1. In the NexHealth Developer Portal, open the API Key page and copy the key (there is one sandbox key and one production key per organization).
2. Note your practice's institution subdomain and the ID of the office (NexHealth location) to book, as the Developer Portal shows them.

**In the BizPlug portal**

1. **NexHealth API key** (required).
2. **NexHealth subdomain** (required): your practice's institution subdomain, in lower case.
3. **NexHealth location ID** (required): the office to book. One location per connection; a group connects each office.
4. **Your online booking page (optional)**: where new patients book (`https` only). Without it, only patients your practice already has can book here.
5. **Appointment types to offer (optional)**: their NexHealth ids, separated by commas. Empty offers every type of this location.
6. Press **Connect**. The adapter signs in to NexHealth and reads the location, its appointment types and providers; it refuses a location that is inactive, has no known time zone, cannot be written to and has no booking page, or offers nothing bookable online.

**How customers book:** A patient your practice already has (one record with the same email and name) requests a time through NexHealth, which writes it into your system for your office to confirm; a new patient books on your online booking page.

**Good to know**

- No prices are shown (NexHealth states none), and appointments cannot be moved through the plugin.
- A cancellation is written back to every system except OrthoTrac and PracticeWorks; on those two it stays in NexHealth and your office does not see it. A booking NexHealth fails to write into your system stays a request until your office acts.
- The adapter has not been run against a live NexHealth account yet: it is tested against a stand-in built from NexHealth's API reference.

#### Open Dental

Not listed yet: it cannot be connected in the portal. Code and details: [dental/opendental/](dental/opendental/README.md).

**You need**

- Open Dental with the API enabled and the eConnector running.
- A customer key for this adapter: the adapter's developer generates one for your practice in Open Dental's API Developer Portal and gives it to you.
- Appointment types with a time pattern, and provider schedules in Open Dental. Without appointment types there is nothing to offer.

**In Open Dental**

1. In Open Dental, open Setup > Advanced Setup > API, add the customer key you were given, accept the licence agreement there and check **Enabled**.
2. Allow time for the key to work: Open Dental says it can take up to 15 minutes.

**In the BizPlug portal**

1. **Open Dental customer key** (required).
2. **Your practice's time zone** (required): such as `America/Chicago`. Open Dental's times carry no time zone.
3. **How appointments are made (optional)**: `request` (default) puts them on your schedule for you to confirm; `instant` counts them as confirmed at once.
4. **Confirmed status (optional)**: the appointment confirmation status you set when you confirm, such as `Appointment Confirmed`. Customers then see a request as confirmed.
5. **Appointment types to offer (optional)**: their numbers (AppointmentTypeNum), separated by commas. Empty offers every visible type with a time pattern.
6. **Providers to offer (optional)**: their numbers (ProvNum), separated by commas. Empty offers every active provider.
7. Press **Connect**. The adapter checks the key with Open Dental and reads your appointment types (and the providers or confirmation statuses you name) before it answers.

**How customers book:** On your Open Dental schedule, as a request you confirm there (the default) or confirmed at once with `instant`; a customer Open Dental does not know by name and email is added as a new patient.

**Good to know**

- Not listed yet: nothing is deployed. Plugins connect `appt/1` from 0.100.0, once a listing is published.
- No prices are shown, and practices with several clinics are not supported. Insurance, birth date and other intake questions are not asked: you ask them when you confirm.
- Open Dental allows one API request a second per customer key; each open-times lookup is one request, and each appointment three or four.
- The adapter has not been run against a live Open Dental database yet: it is tested against a stand-in built from Open Dental's API documentation.

#### Dentally

Listed: it can be connected in the portal. Code and details: [dental/dentally/](dental/dentally/README.md).

**You need**

- Dentally API access, which is not self-service: either your practice subscribes to this integration through Dentally (when the adapter's operator is a Dentally partner), or Dentally issues your practice its own client id and secret under its Practice Integration Program.
- Active appointment reasons in Dentally, and practitioners with free time in the diary.

**In Dentally**

1. With a subscription through Dentally: Dentally's Partnerships team provisions it, and you then need only your practice id.
2. With the Practice Integration Program: get a client id and secret from Dentally with the scopes `site:read`, `practitioner:read`, `practitioner:availability:read`, `appointment:read`, `appointment:write` and `patient:read`.
3. Note your practice id: the UUID Dentally gave as `X-Practice-Id` with your API access.
4. Decide how long each appointment reason booked online takes: Dentally's appointment reasons have no length.

**In the BizPlug portal**

1. **Dentally practice id** (required).
2. **Dentally client id (Practice Integration Program only)** and **Dentally client secret (Practice Integration Program only)** (optional): only when Dentally issued credentials to your practice itself. Leave them empty when your practice subscribed through Dentally.
3. **Appointment reasons booked online, with their length** (required): names or ids with minutes, separated by commas, such as `Examination=20, Scale and polish=30` (5 to 120 minutes each, at most 20). Reasons not named are not offered.
4. **Practitioners (optional)**: names or ids, separated by commas. Empty offers every active practitioner (of the site, when you name one).
5. **Site (optional)**: the site's name or id, when your practice has several. Its address and opening hours are then shown.
6. **Your online booking page (optional)**: where patients new to your practice book. Without it, only patients Dentally already knows by email can request a time here.
7. Press **Connect**. The adapter gets a token from Dentally, reads your practice, appointment reasons, sites and practitioners, and refuses what it cannot match.

**How customers book:** A patient Dentally already knows by email requests a time, which lands in your Dentally diary as `Pending` for you to confirm; a patient new to your practice books on your online booking page.

**Good to know**

- No prices are shown: Dentally prices treatments through fees, not appointment reasons. Rooms, several sites per connection and treatment-plan appointments are not used, and a moved appointment keeps its practitioner.
- The adapter has not been run against a live Dentally practice yet: it is tested against a stand-in built from Dentally's NexGen API description. How Dentally's free times are cut into starts, and that a `Pending` appointment holds its time, are still to verify.

### Estimates and job requests: `quote/1`

For home and field services that send estimates. Connected under **Job and quoting systems (field service)**. On test, ask for an estimate, and check the services and the price.

#### Jobber

Not listed yet: it cannot be connected in the portal. Code and details: [home-services/jobber/](home-services/jobber/README.md).

**You need**

- A Jobber account you can sign in to as an admin.
- Your services in Jobber under **Settings > Products & Services**, visible and priced. Products (materials) and hidden items are left out.

**In Jobber**

1. Nothing to copy: you sign in to Jobber when you connect and approve the app's access there.
2. Optionally follow the adapter's naming conventions in your price list: a description starting "From" or "Starting at" for a starting price, a name ending "per <unit>" for a per-unit price, and an item named "Add-on: <name>" for an add-on. A price of 0 makes the estimate answer "needs a visit".

**In the BizPlug portal**

1. Open the plugin, **Integrations**, the Jobber integration, and press **Connect**. There are no fields to fill in the portal.
2. On the adapter's own page, choose the currency of your Jobber prices (USD, CAD, GBP, AUD, NZD, EUR or ZAR), your time zone and, optionally, the postal codes you serve (`787*` for every code that starts with 787). Estimates for other postal codes answer "outside the service area".
3. Sign in to Jobber as an admin and approve the app's access, then check that your services appear.

**How customers ask:** The customer gets an estimate worked out from your Jobber prices (never binding) and sends a request, which appears in Jobber under **Requests** for you to price and confirm; nothing is paid in the chat.

**Good to know**

- Jobber's API documents no account currency, so you choose it when you connect (to verify).
- A wished visit time is sent with the request for you to confirm; no open assessment times are offered. Only postal codes, not a radius, set the service area.
- Connecting accounts other than the developer's own needs the app to be published in Jobber's App Marketplace, which Jobber reviews.
- The adapter is a DRAFT and has not been run against a real Jobber account yet.

#### ServiceM8

Listed: it can be connected in the portal. Code and details: [home-services/servicem8/](home-services/servicem8/README.md).

**You need**

- A ServiceM8 account (no ServiceM8 developer account is needed for API keys).
- Your services in the **Price List**, each with a price. Stock items and inactive items are left out.

**In ServiceM8**

1. In ServiceM8, go to **Settings > API Keys**, make a key and copy it.
2. Optionally follow the adapter's naming conventions in your price list: a description starting "From" or "Starting at" for a starting price, a name ending "per <unit>" for a per-unit price, and a material named "Add-on: <name>" for an add-on. A price of 0 or an empty price makes the estimate answer "needs a visit".

**In the BizPlug portal**

1. **ServiceM8 API key** (required).
2. **Postal codes you serve** (optional): separated by commas; a beginning may end in `*` (`2000*`, `SW1*`). Empty: estimates for any address.
3. Press **Connect**. The adapter checks the key with ServiceM8 and refuses the connection, with the reason, when the key is not accepted, the account's currency cannot be passed on exactly, it has no valid time zone, or the price list has no service.

**How customers ask:** The customer gets an estimate worked out from your price list (never binding) and sends a request, which becomes a new ServiceM8 job in the **Quote** stage for you to price, quote and confirm; nothing is paid in the chat.

**Good to know**

- Estimates state no tax amount. A wished visit time is written into the job for you to confirm; no schedule entry is made.
- ServiceM8 allows 180 requests a minute and 20,000 a day per account; one request from a customer makes about 6 to 10 calls. Whether creating jobs by API has a cost on your account is not verified.
- The adapter is a DRAFT, written from ServiceM8's API reference, and has not been run against a real ServiceM8 account yet.

### Tours and activities: `activity/1`

For tours, activities and tickets on a date or at a time. Connected under **Tour, ticket and activity booking systems**. On test, ask for an activity on a date, and check the times and the price.

#### Bókun

Listed: it can be connected in the portal. Code and details: [tours-activities/bokun/](tours-activities/bokun/README.md).

**You need**

- A Bókun account that can make API keys (whether a trial account can is not confirmed).
- Experiences with start times and pricing categories, priced in one currency (products in another currency are left out).

**In Bókun**

1. In Bókun, go to Settings, Connectivity, API keys, create a key and turn the OCTO token on.
2. Copy the OCTO token. To offer more than 100 products, add a slash and your vendor id (`token/12345`).

**In the BizPlug portal**

1. **Bókun OCTO token** (required).
2. **Your booking page (optional)**: where customers book and pay on your own site. It may use `{product}`, `{option}`, `{date}`, `{time}` and `{tickets}`. Empty: bookings are made in Bókun from the chat.
3. Press **Connect**. The adapter checks the token with Bókun before it answers.

**How customers book:** On your booking page when you gave one; otherwise the booking is made in Bókun from the chat, confirmed at once for a product with instant confirmation or left for you to confirm, and nothing is paid in the chat.

**Good to know**

- Extras, pickups, promo codes and per-traveller questions are not sent; whether Bókun needs pickups or traveller answers to confirm some experiences is to verify.
- A booking can be cancelled from the chat only while Bókun's free-cancellation cut-off has not passed.
- The adapter is a DRAFT and has not been run against a real Bókun account yet.

#### Rezdy

Listed: it can be connected in the portal. Code and details: [tours-activities/rezdy/](tours-activities/rezdy/README.md).

**You need**

- A Rezdy supplier account on a plan that includes API access.
- Products set up for sessions (booking mode "inventory"), priced per quantity, with no tax or fee added on top of the price.

**In Rezdy**

1. In Rezdy, go to Integrations, then Rezdy API, and request a key. Rezdy says a key can take up to 48 hours to be issued.

**In the BizPlug portal**

1. **Rezdy API key** (required).
2. **Your booking page (optional)**: where customers book and pay on your own site; product, date, time and tickets are added to it. Empty: bookings are made in Rezdy from the chat.
3. Press **Connect**. The adapter reads your products from Rezdy before it answers.

**How customers book:** On your booking page when you gave one; otherwise the booking is made in Rezdy from the chat, confirmed at once or pending for you to confirm (following each product's confirm mode), with no payment sent: you take payment yourself.

**Good to know**

- Left out: gift cards and open-dated or enquiry products, products with a tax or fee not included in the price, group (total) price options, extras, pickups, promo codes and vouchers.
- A booking cannot be cancelled from the chat once the session has started or inside the product's cancellation policy: the customer contacts you.
- The adapter is a DRAFT and has not been run against a real Rezdy account yet.

### Rentals: `rental/1`

For equipment and other rentals by the hour or the day. Connected under **Rental and booking systems**. On test, ask for a rental, and check what is available and the price.

#### Booqable

Listed: it can be connected in the portal. Code and details: [rentals/booqable/](rentals/booqable/README.md).

**You need**

- A Booqable account whose plan reaches the API (Booqable's pricing page lists API access on Grow and Scale; whether a trial does is to verify).
- Rental products shown in your store, and at least one location with pickup enabled.

**In Booqable**

1. In Booqable, open your user's settings (`https://<your address>.booqable.com/employees/current`).
2. Name a new authentication method BizPlug, create it and copy the access token.

**In the BizPlug portal**

1. **Booqable address** (required): the first part of your Booqable address, before `.booqable.com`.
2. **Booqable access token** (required).
3. **What you rent out (optional)**: `equipment` (default), `vehicle`, `desk`, `office`, `meeting_room`, `day_pass`, `venue`, `court` or `other`. A product tagged with one of these in Booqable is that type.
4. **How bookings are confirmed (optional)**: `request` (default), a draft order you reserve in Booqable; `instant`, reserved at once when free; or `both`. **Minutes of notice (optional)**: the shortest time from now a rental can start, default 60.
5. Press **Connect**. The adapter checks the token with Booqable before it answers.

**How customers book:** The customer's booking is sent to Booqable as a draft order you reserve, or reserved at once when you chose `instant` and the products are free; nothing is paid in the chat.

**Good to know**

- A draft order holds no stock in Booqable, so two customers may ask for the same time and you reserve one of them.
- Bundles, variations, delivery, coupons and deposits taken through the chat are not built.
- Booqable calls its API still in Beta. The adapter is a DRAFT and has not been run against a real Booqable account yet.

#### Checkfront

Listed: it can be connected in the portal. Code and details: [rentals/checkfront/](rentals/checkfront/README.md).

**You need**

- A Checkfront account with an active subscription (Checkfront requires one for the API).
- Enabled items rented by the day or by the hour.
- A booking form where staff need fill in nothing beyond name, email, phone and note.

**In Checkfront**

1. In Checkfront, go to **Manage > Developer > New Application**.
2. Open the new application and copy its API key and API secret.

**In the BizPlug portal**

1. **Checkfront address** (required): such as `yourcompany.checkfront.com`, or only `yourcompany`.
2. **Checkfront API key** and **Checkfront API secret** (required).
3. **What you rent out (optional)**: `equipment` (default), `vehicle`, `desk`, `office`, `meeting_room`, `day_pass`, `venue`, `court` or `other`.
4. **Quantity parameter (optional)**: the id of the booking parameter that counts how many are rented (Manage > Settings > Configure), default `qty`. **Minutes of notice (optional)**: the shortest time from now a rental can start, default 60.
5. Press **Connect**. The adapter refuses an account whose currency or time zone it cannot use, that has no day or hour item, or whose booking form makes staff fill in other fields (it names them).

**How customers book:** The customer's booking is made in Checkfront with the status your account gives new bookings, for you to confirm there; nothing is paid in the chat.

**Good to know**

- Day and hour items only, at one location; no extras, packages, discounts, deposits or one-way rentals. Day items are rented in 24-hour periods and hour items in whole hours.
- The adapter uses Checkfront's API 3.0, which is in maintenance mode; API 4 is not covered.
- The adapter is a DRAFT and has not been run against a real Checkfront account yet.

### Members and look-ups: `track/1`

For associations and other plugins that look up members or records and take applications. Connected under **Membership and records systems**. On test, look up a member or a record, and check what it shows.

#### Wild Apricot

Listed: it can be connected in the portal. Code and details: [associations/wildapricot/](associations/wildapricot/README.md).

**You need**

- A Wild Apricot account you are an admin of.
- For a directory: a member group of the members who agreed to be listed, and the contact fields you want shown set to **Public**.
- For requests: an admin-only text field to write them to (by default the account's `Notes` field).

**In Wild Apricot**

1. In Wild Apricot, go to **Settings > Integrations > Authorized applications** and add an application of the server kind.
2. Copy its API key.

**In the BizPlug portal**

1. **Wild Apricot API key** (required).
2. **Directory member group (optional)**: the member group whose members agreed to be listed. Empty: no directory.
3. **Category field (optional)**, **Description field (optional)** and **Website field (optional)**: Public contact fields shown in the directory; the category is also searchable.
4. **Admin notes field (optional)**: an admin-only text field requests are written to. Default: Notes. Without one, no requests are taken.
5. Press **Connect**. The adapter checks that the key opens exactly one account and checks every setting against the account's fields and member groups; a category, description or website field that is not Public is refused.

**How requests arrive:** A membership application or enquiry is added to the contact in Wild Apricot (an application as a pending membership) for you to review and approve there; no dues are taken in the chat, and you invoice on approval.

**Good to know**

- A member look-up needs the member ID and the email on record, and answers only the membership's state, level and renewal date.
- Upcoming public events are shown; event registration is not built.
- The adapter is a DRAFT and has not been run against a real Wild Apricot account yet: among other things, whether a Notes field exists by default and is writable through the API, and whether the contact id is what members know as their member ID, are to verify.

#### Airtable

Listed: it can be connected in the portal. Code and details: [associations/airtable-members/](associations/airtable-members/README.md).

**You need**

- An Airtable account (any plan) and a base laid out as the adapter's README describes: a Members table, and optionally Levels and Requests tables.
- Editor access to that base, at least: creating records needs the Base editor role.
- For a directory: a `List in directory` checkbox and a `Company` field in Members. Without them there is no directory.

**In Airtable**

1. At airtable.com/create/tokens, make a personal access token with the scopes `data.records:read`, `data.records:write` and `schema.bases:read`, and access to this base only.
2. Copy the base id: the part of the base's address after `airtable.com/`, starting with `app`.
3. Add `Received` and `Withdrawn` as options of the Requests table's Status select yourself, to be sure they exist.

**In the BizPlug portal**

1. **Airtable personal access token** (required) and **Base id** (required).
2. **Your table and field names (optional)**: only where yours differ from the README's convention, one `key = Name` a line, such as `members_table = People` or `number = Membership ID`.
3. **Organization name (optional)**: default is the base's name. **Website (optional)**: your organization's https site.
4. **Currency of your dues (optional)**: three letters, such as QAR, EUR or USD. Without it, dues are not shown.
5. Press **Connect**. The adapter checks that the token sees the base, reads its tables and fields, and refuses a field named in your field names that is not in the base, or a missing Members table.

**How requests arrive:** A membership application or enquiry becomes a new row in your Requests table for you to review; you change its Status as you work, and the member can ask where it stands or withdraw it.

**Good to know**

- Plugins can connect `track/1` from 0.100.0 but do not read from it yet. The adapter has not been run against a live account yet: connect it on a test plugin first.
- The directory shows at most 500 opted-in members with an active status. A member look-up needs the member number and the email on record, and answers only status, level and renewal date.
- Without a Levels table there are no membership applications (enquiries still); without a Requests table no requests are taken.
- No events and no payment of dues. Renaming a field in Airtable breaks the connection until you connect again or name it in your field names.
- The adapter is a DRAFT and has not been run against a real Airtable base yet: every test runs against a stand-in built from Airtable's Web API documentation. Whether a missing select option is added for an editor's token is to verify.

#### Google Sheets

Not listed yet: it cannot be connected in the portal. Code and details: [associations/google-sheets-members/](associations/google-sheets-members/README.md).

**You need**

- A Google account that can edit the spreadsheet your members are in, with a member number, an email, and a status or a renewal date for each member. Or no spreadsheet at all: you can have a ready-made one.
- For a directory: a column with the name to show, and a checkbox for the members who agreed to be listed. The checkbox can be added for you.

**In Google**

1. Nothing to copy: you sign in to Google when you connect, and pick the spreadsheet there. BizPlug can open that one file and nothing else in your Drive.

**In the BizPlug portal**

1. Open the plugin, **Integrations**, the Google Sheets integration, and press **Connect**. There are no fields to fill in the portal.
2. On the adapter's own page, press **Pick my spreadsheet**, or have a ready-made one made. Sign in to Google and choose the file.
3. The page shows your columns and who will see what: anyone, only a member who asks, or nobody. It names what to put right, with row numbers, and adds what is missing if you like: a directory checkbox, a Levels, an Events or a Requests tab.
4. Say what your own status words mean, if it asks. Name, website and the currency of your dues are optional.
5. Press **Connect**.

**How requests arrive:** An application, an enquiry or a request for a seat becomes a new row in your Requests tab. You change its Status as you work, and the person can ask where it stands or withdraw it.

**Good to know**

- Go on working in the spreadsheet as you do now: sort it, move columns, rename a tab. Changes show within five minutes.
- A look-up needs the member number and the email on record, and answers only status, level and renewal date. Columns that are not used are never read.
- A spreadsheet in the trash is not used: take it out again and it goes on as before.
- The adapter is a DRAFT. It has run against a real Google account with made-up members; BizPlug does not run it yet.

#### Luma

Not listed yet: it cannot be connected in the portal. Code and details: [startup-ecosystem/luma/](startup-ecosystem/luma/README.md).

**You need**

- A Luma calendar on Luma Plus: Luma's API needs it.
- The events you want shown are managed by that calendar and set to public.

**In Luma**

1. In Luma, open the calendar, then Settings, Developer, API Keys, and make an API key for that calendar. A key made for an organization is refused: the adapter serves one calendar.

**In the BizPlug portal**

1. **Luma calendar API key** (required).
2. Press **Connect**. The adapter checks the key with Luma and takes the calendar's name as its label.

**How requests arrive:** A person asks for a seat at one of the calendar's upcoming public events; they are added in Luma as pending approval, and the host approves or declines there. Paid tickets are bought on Luma.

**Good to know**

- Not listed yet: nothing is deployed, and plugins can connect `track/1` from 0.100.0 but do not read from it yet.
- No member directory. A registration look-up needs the event (its ID or link) and the email the person registered with, and answers only the registration's state.
- Someone already on the guest list is never added again. A seat request cannot be withdrawn through the plugin, and the person's message is not passed on: Luma's API has no field for it.
- The adapter is a DRAFT and has not been run against a real Luma calendar yet: every test runs against a stand-in built from Luma's API reference.

#### Glue Up

Not listed yet: it cannot be connected in the portal. Code and details: [associations/glueup/](associations/glueup/README.md).

**You need**

- A Glue Up organization with APIs enabled on its account, and the public and private key of its API account.
- For enquiries: a subscriber list in Glue Up they are added to. Without one, no requests are taken.

**In Glue Up**

1. Ask Glue Up to enable APIs on your account if they are not, and note the API account's public key and private key.
2. Note your organization's number in Glue Up, and the server it is on: glueup.com, glueup.cn or glueup.ru.
3. For enquiries, create or pick a subscriber list and note its number.

**In the BizPlug portal**

1. **Glue Up API public key**, **Glue Up API private key**, **Glue Up organization number** and **Organization name** (required).
2. **Glue Up server (optional)**: `global` (default), `cn` or `ru`. **Enquiry list number (optional)**.
3. Press **Connect**. The adapter reads your company directory once, which checks the keys, the organization and the server together.

**How requests arrive:** An enquiry is added to your enquiry list in Glue Up with the person's message as a note, for your team to follow up. Membership applications stay on your own Glue Up forms.

**Good to know**

- Not listed yet: nothing is deployed, and plugins can connect `track/1` from 0.100.0 but do not read from it yet.
- The directory shows active company memberships by name only. A member look-up needs the member ID and the email on record, and answers only that the membership is active and its type.
- An enquiry's state always reads received, and it cannot be withdrawn through the plugin: Glue Up's API cannot read or undo it.
- The adapter is a DRAFT and has not been run against a real Glue Up account yet: every test runs against a stand-in built from Glue Up's open API v2 document.
