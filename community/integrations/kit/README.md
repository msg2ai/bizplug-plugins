# BizPlug adapter kit

Everything a [`stay/1`](../../../integrations/stay-1.md) adapter needs that is not about its booking system: BizPlug's request signature, connection tokens, signed offers, booking links, the routes, the error format and a server. The adapters in this folder ([Guesty](../guesty/), [Hospitable](../hospitable/), [Lodgify](../lodgify/)) are built on it, and yours can be too.

- **No database.** A connection is not stored anywhere: it travels, sealed, inside its own connection token. So do a quote and a booking link. What little must be remembered fits a key-value store, and one store serves every adapter.
- **No dependencies and nothing to build.** Node 22.18 or later runs the TypeScript as it is. Clone, then run: there is no `npm install` before the first try.
- **No account needed to develop.** Not with BizPlug, not with a host, not with a database. Development mode makes its own keys, and a script plays BizPlug's part with real signatures.
- **Secure without choosing to be.** BizPlug's signature is required on every call, a token alone opens nothing, and every secret an adapter touches is sealed with a key derived for that one use.

![An adapter between BizPlug and a business's system: BizPlug calls the adapter by one contract with a connection token and a signature; the adapter, which is the kit and three files of your own, reaches the business's system by its own API or by its MCP server with the business's own credentials, and answers; a price is a signed offer. A connection lives in its token, a price in its offer, a booking in its id.](architecture.svg)

**Restaurants (DRAFT).** Two contracts are drafted beside `stay/1` and served by this kit (BizPlug's order plug-ins call `order/1` from plug-in version 0.99.0, and a restaurant connects `table/1` beside it from 0.102.0): [`order/1`](contracts/order-1.md) (location, menu, a signed price for a basket, an order, its state, cancel) and [`table/1`](contracts/table-1.md) (open times, a signed slot, a reservation request, its state, cancel), each with its OpenAPI file in [contracts/](contracts/). `createOrderApp` and `createTableApp` take the place of `createStayApp`; `contractOffers` signs their offers and `placeOnce` makes one offer place one order. The reference adapters are [Tilby](../restaurants/tilby/) (both), and [Shopify](../retail/shopify/) and [WooCommerce](../retail/woocommerce/) for shops.

**Priced jobs (DRAFT).** [`quote/1`](contracts/quote-1.md) is drafted for businesses that price jobs (cleaning, plumbing, HVAC, landscaping, moving, solar, catering...): location and service area, services and how each is priced (fixed, from, per unit, on request, add-ons), a signed estimate for a described job or "needs a visit", a request the business prices and confirms, its state, withdraw. `createQuoteApp` serves it, `priceEstimate` works out an estimate from a catalog, `quoteOffers` signs it (all in `src/quote.ts`). The reference adapter is [Jobber](../home-services/jobber/).

**Appointments (DRAFT).** [`appt/1`](contracts/appt-1.md) is drafted for BizPlug's appointment engine (dental, beauty, fitness, legal, tutoring, demos and the rest): location and hours, services (duration, price or none, online or not), optional staff, open times for a service over 1 to 14 days in any time zone, a signed offer for one time, an appointment (`instant`, `host_confirms` or `partner_link`), its state, cancel and reschedule. `createApptApp` serves it; `zone.ts` gives every adapter the same local-time arithmetic across clock changes. The reference adapter is [Cal.com](../appointments/calcom/). BizPlug's appointment plug-ins call it from plug-in version 0.100.0.

**Tickets, rentals and records (DRAFT).** [`activity/1`](contracts/activity-1.md) sells a product for a date, often at a start time, per ticket category with limited places (tours, attractions, shows; `createActivityApp`, reference [Bókun](../tours-activities/bokun/)). [`rental/1`](contracts/rental-1.md) rents something for a range of time, by the hour, day or week (`createRentalApp`, reference [Booqable](../rentals/booqable/)). [`track/1`](contracts/track-1.md) serves an organization's own records: a directory, a verified look-up, a request and its state, with no price and no offer (`createTrackApp`, reference [Wild Apricot](../associations/wildapricot/)). A business can connect these three, and `quote/1`, in the BizPlug portal from plug-in version 0.100.0; for now the plug-in does not read from them when it answers customers.

**Payments (DRAFT).** [`payment/1`](contracts/payment-1.md) puts a business's own payment system behind one set of calls: a payment page for one order, a signed receipt that is paid only for the amount, currency and mode asked, and a refund. `createPaymentApp` serves it; [`example/payment.ts`](example/payment.ts) is a whole adapter around a stand-in payment system. BizPlug does not call it yet. How to use it and `identity/1`: [HOWTO-payment-identity.md](HOWTO-payment-identity.md).

**Agent identity (DRAFT).** [`identity/1`](contracts/identity-1.md) checks what an agent brings for the person it acts for: a credential from an issuer the business trusts, the person's delegation to the agent (which tools, at which plug-in, until when, up to what amount) and a presentation signed for one challenge. `createIdentityApp` serves it and does the checking; [`example/identity.ts`](example/identity.ts) is a whole adapter. BizPlug does not call it yet, and a withdrawn credential or delegation is not detected before it expires. Try it: `node example/identity-demo.ts`.

**A person's sign-in (DRAFT).** The same contract, draft 0.2.0, has a sign-in page for a person in a chat: `POST /v1/session` answers a page behind the adapter, the person signs in at their own identity provider, and `POST /v1/session/token` exchanges a one-time code for a signed result with the profile fields that were asked, from a fixed list (name, email, phone, address, locale; never a birth date, a document number or a photo). An adapter gives the page and who signed in on it (`session` in `createIdentityApp`, `identitySessions`, `cleanProfile`); [`example/identity-signin.ts`](example/identity-signin.ts) is a whole adapter around a stand-in, and the [OpenID Connect adapter](../identity/oidc/) is one for any provider that speaks OpenID Connect, tested against a stand-in provider only. BizPlug does not call it yet.

**Leads (DRAFT).** [`lead/1`](contracts/lead-1.md) hands a person who asked a business for something to the business's own system (a CRM, a help desk) as their record with one message: once per lead id, a person who is already there matched by email and never changed, and nothing read back. `createLeadApp` serves it; [`example/lead.ts`](example/lead.ts) is a whole adapter around a stand-in system, and [Twenty](../mcp-servers/twenty/) one over Twenty's own MCP server, run against a stand-in only. BizPlug does not call it yet.

**A system that is an MCP server.** Where the business's system is reached by the Model Context Protocol instead of a REST API (a support desk, a CRM, a parcel tracker), `McpClient` ([src/mcp.ts](src/mcp.ts)) lists and calls its tools over Streamable HTTP, with and without the handshake, and the adapter answers BizPlug by a contract as any other does. Those adapters have a folder of their own, [mcp-servers/](../mcp-servers/README.md), which is not an industry.

**Building an adapter for another booking system?** `node bin/new.ts <id> --contract <contract>` makes one that already passes its tests (in the contract's industry folder; `--industry` picks another), `node bin/conform.ts <base_url> --contract <contract>` checks a running one as BizPlug would, and the [implementation guide](GUIDE.md#build-an-adapter-in-an-afternoon) walks through making it yours. Every contract, what it is for and its reference adapters: [contracts/README.md](contracts/README.md).

## Try it

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/kit

npm run example                                   # the example adapter on http://127.0.0.1:8787
npm run play -- key=demo-key --book bizplug_checkout   # in another terminal: BizPlug's part
```

`play` connects, asks for the units, a calendar and a signed quote, checks the quote's signature against the adapter's key set, makes a hold and releases it. It also shows what the adapter refuses: a call without BizPlug's signature, the same signature twice, a changed token.

```
  ok    a connect without BizPlug's signature is refused (401)
  ok    connect: "Harbour: Casa Azul". The token is 104 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    the same signature a second time is refused (401)
  ok    a changed token is refused (401)
  ok    quote villa, 2027-01-15 to 2027-01-17: 588.00 EUR, signed and verified; pay by bizplug_checkout or host_confirms
  ok    book (bizplug_checkout): held, id SDEwMDAfNTg4MDAfRVVS6sRrN33uyJgojTavOhaybg
  ok    the same quote booked again answers the same booking: one quote, one booking
  ok    the hold was released again
```

Each real adapter has the same in one command, with a stand-in for its booking system, so nothing leaves your machine: `cd ../vacation-rentals/lodgify && npm run demo`.

BizPlug's own conformance test runs against development mode too. `play` prints a connection token at the end:

```bash
npx @bizplug/cli integration test http://127.0.0.1:8787 --insecure-local --token <the token>
```

An adapter that answers under a path, as each does when several run in one process (`http://127.0.0.1:8787/lodgify`), is tested at that address. `@bizplug/cli` 0.5.3 and later find its key set there; give an earlier one `--jwks http://127.0.0.1:8787/lodgify/.well-known/jwks.json`.

## Write your own adapter

```bash
node bin/new.ts acme --name "Acme PMS"     # in this folder: makes ../vacation-rentals/acme
cd ../vacation-rentals/acme
npm run demo                               # the new adapter, with BizPlug's part played against it
npm test                                   # its 19 tests
```

The command copies a [starter](starters/) under your booking system's name (`--contract` picks the contract, `stay/1` by default): a complete adapter with its tests, a demo, a draft listing and a README. It answers from a stand-in until you give it the real API, so you start from something that passes. It installs nothing and fetches nothing. The [implementation guide](GUIDE.md) takes it from there: the three files to make yours, what the contract asks of each call, BizPlug's conformance test, deploying and listing.

The shape of every adapter, in short. [`example/adapter.ts`](example/adapter.ts) is a whole one in a single file, for reading; this kit's own tests run against it.

```ts
import { createKit, createStayApp, json, loadKitConfig, main, type AdapterModule } from "../../../kit/src/index.ts";

type Connection = { apiKey: string };        // what a business gives when it connects

export const acme: AdapterModule = {
  id: "acme",                                // your listing's id
  create(env, deps) {
    const cfg = loadKitConfig(env, { id: "acme", tokenPrefix: "acm" });
    const kit = createKit<Connection>(cfg, deps);
    const handle = createStayApp<Connection>(kit, {
      async connect(body) {                  // check the key with your API, then seal it into the token
        const apiKey = String((body.fields as { api_key?: string })?.api_key ?? "");
        return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), apiKey }), label: "Acme" });
      },
      async status(conn) { /* conn.apiKey is back, opened from the token */ },
      async units(conn) { /* ... */ },
      async calendar(conn, url) { /* kit.read.calendar(url); a price with toMinor */ },
      async quote(conn, body) { /* kit.offers.sign({ ...kit.offers.draft(conn, kit.read.stay(body)), availability, price, booking }) */ },
      async book(conn, body) { /* kit.offers.read(conn, body.offer); kit.store.add, so one quote makes one booking */ },
    });
    return { handle, cfg };
  },
};

await main([acme]);                          // node src/server.ts --dev
```

What the kit does, so you do not have to:

| You write | The kit does |
|---|---|
| One function per `stay/1` call, talking to your booking system | The routes, the path under `base_url`, body limits and the error format |
| What a connection holds | Sealing it into the token, opening it on each call, ending it on disconnect |
| The offer's content | The part the contract fixes (`kit.offers.draft`), signing it, serving your key set, reading it back at `/v1/book` and checking it is this connection's and says "available" |
| What a stay costs, as your booking system says it | Money in the contract's minor units, or no amount at all where one cannot be passed on exactly (`toMinor`, `asMinor`, `priceable`) |
| Where a booking link leads | `/go` links only you can make, which end with the quote and with the connection |
| | BizPlug's signature on every call: issuer, audience, method, address, body, age, and each one used once |
| | Reading what BizPlug asks: a stay, a calendar range and a guest, checked as the contract defines them (`kit.read`) |
| | Answering before BizPlug stops waiting (7.5 s for reads, 18 s for connect and book) |
| | Development mode, the demo, the server, several adapters in one process |

A thrown `AdapterError` becomes the contract's error answer. Anything else becomes a 503 without the error's text, which may carry your booking system's own words or a guest's details.

## Why there is no database

An adapter usually stores three things per business: its booking-system credentials, its recent quotes, and its bookings. Here each of them travels with the request instead.

| What | Where it lives | How |
|---|---|---|
| A connection (credentials, chosen units, booking page) | In the connection token BizPlug holds | `kit.tokens.issue` seals it (AES-256-GCM). BizPlug cannot read it, the adapter keeps no copy, and a token from another adapter or deployment does not open. |
| A quote | In the offer BizPlug sends back at `/v1/book` | The offer is signed, and its `offer_id` carries, sealed, the connection it was made for and whatever you need again (`kit.offers.id(conn, keep)`). |
| A booking link | In the link itself | `kit.links.mint` seals the target, the end time and the connection into `<base_url>/go/...`. Nobody else can make one, so it is not an open redirect. |
| A booking id | In the id | `kit.refs.mint` writes your booking system's own id with a tag only this adapter can make for this connection. Another connection's token does not open it. |

So any instance with the same two keys serves any request: there is no session to share, nothing to migrate and nothing to back up. The example's token above is 104 characters; the contract allows 2,048, and `issue` refuses a connection that would not fit.

## The store

A few things must happen only once, or be remembered for a while. They go to `kit.store`, a key-value store with four operations (`get`, `set`, `add`, `delete`) and a lifetime per key:

| Key | Kept for | Why |
|---|---|---|
| `jti:<hash>` | about 3 minutes | A signature of BizPlug's is accepted once. |
| `revoked:<connection id>` | for good | A disconnected token never works again. |
| what your adapter adds | as you say | "This quote already became a booking" (`add` is true for exactly one caller, on any number of machines), or a booking system's access token that may only be asked for a few times a day (`kit.secrets`, sealed; `kit.secrets.name(clientId, clientSecret)` names its entry for the credentials it belongs to, so every connection of one account shares it, and the name shows neither). |

With nothing configured the store is memory: right for one process, and gone at a restart. Set `STORE_URL` for another:

| `STORE_URL` | Survives a restart | Several instances | Needs |
|---|---|---|---|
| not set | no | no | nothing |
| `file:./data/adapters.db` | yes | on one machine | nothing: Node's built-in SQLite (Node 22 prints one line saying it is experimental) |
| `redis://...` or `rediss://...` | yes | yes | a Redis, or anything that speaks its protocol; no package |
| `mongodb://...` or `mongodb+srv://...` | yes | yes | `npm install mongodb`, the only package the kit can ever ask for |

One store, and one user of it, serves every adapter you run: each writes under its own id (`bizplug:lodgify:...`). In Redis the kit sends `GET`, `SET`, `DEL` and `PING`, with `AUTH` and `SELECT` once per connection when the address carries a password or a database number, and nothing else; over `rediss://` the server's certificate and name are checked. In MongoDB it uses one collection, `adapter_kv`. `STORE_PREFIX` changes `bizplug:`; `STORE_DB` names the MongoDB database when the address does not.

When do you need one?

- **An adapter that keeps nothing between calls** (Lodgify, or Hospitable with a personal access token) runs without. On memory, a restart forgets which signatures were used in the last minutes and which tokens were disconnected. A signature is still refused once its 60 seconds are over, and a disconnected token is of use only to someone who can also sign as BizPlug.
- **Several instances** should share a store, so that "once" holds across them. An instance asks the store about a connection at most once a minute, so a token disconnected on one instance can still be answered by another for up to a minute, and only to a caller that signs as BizPlug. For the rare step that must not happen for a connection that ended a moment ago (spending one of a booking system's few access tokens, writing back tokens a disconnection just removed), `kit.revoked(id, { fresh: true })` asks the store now.
- **An adapter that must remember a renewed token** (Guesty's access token, Hospitable's sign-in) needs a store that survives a restart, and refuses to start on a server without one.

While a store cannot be reached the adapter answers 503: it never falls back to answering without the check.

## Security

**BizPlug's signature, on every call.** `stay/1` demands it on connect and book. The kit requires it on the read calls as well, so a connection token alone opens nothing, whoever holds it. Checked: the signature against BizPlug's published keys, the issuer, the audience (your `base_url`), your listing's id, the method, the full address, the body's hash, that it is not older than its 60 seconds, and that it was not used before. `REQUIRE_SIGNED_READS=off` frees the read calls only.

**One secret key, never used directly.** `CONNECTION_SECRET_KEY` seals nothing itself. A key is derived from it for each adapter and each use (HKDF-SHA256): a connection token does not open as a booking link, and two adapters in one process cannot open each other's tokens.

**Smaller only where that is safe.** A long connection is deflated before it is sealed, so more unit ids fit in the token's 2,048 characters: everything in it comes from the business whose secret it carries. Nothing else is, because where someone else's text is sealed next to a secret, the length of a deflated value says something about the secret. Offers, links, booking ids and what `kit.secrets` keeps are as long as their text, and a deflated value is refused for each of them.

**Two parties, each with half.** BizPlug holds the tokens and cannot open them. The adapter holds the key and has no tokens. A copy of either side alone gives no booking-system credential. Where one operator runs both, as BizPlug does for the adapters it hosts itself, they are still two systems with separate secrets, and a leak of one of them is still not enough.

**One quote, one booking.** `kit.store.add` is true for exactly one caller. The example claims a quote before it books, keeps the claim longer than the quote is valid, and gives it back only when the booking system certainly made nothing. An adapter that stops halfway leaves a claim behind, never a second booking.

**Money comes from what the adapter signed.** At `/v1/book` the example reads the total from its own signed offer, and at confirm from the booking id it tagged. A payment that says another amount confirms nothing. An offer that signs "not available" carries no price, and `kit.offers.read` refuses to book it.

**No amount is rounded.** `toMinor` answers no amount rather than round one. It answers none for a currency whose minor unit is not the same in every runtime either (HUF, COP, IDR, PKR, RSD and others), so an adapter and BizPlug can never read one signed total a hundred times apart. With no amount, the starter leaves a day without a price and answers a quote with `unknown`, as the contract asks.

**Nothing leaks in an error or a log.** Messages name variables, never their values. A store's address, which carries a password, is never printed. An unexpected error is logged by its type only.

**Development mode stays on your machine.** It is refused when `NODE_ENV` is `production` and when the address is not localhost, and the test signature it accepts (`BizPlug-Signature: test`) is refused everywhere else.

What the kit does not do: it does not rate-limit, and it does not protect a host that leaks its environment. Whoever reads `CONNECTION_SECRET_KEY` and also sees a token can read what that token carries.

## Deploy

```bash
npm run keys        # prints ADAPTER_SIGNING_KEY and CONNECTION_SECRET_KEY; put them in your host's secret settings
```

| Variable | | |
|---|---|---|
| `ADAPTER_BASE_URL` | required | The public https address, the same as your listing's `base_url`. |
| `ADAPTER_SIGNING_KEY` | required | Signs your offers (Ed25519). Its public half is served at `<base_url>/.well-known/jwks.json`. |
| `CONNECTION_SECRET_KEY` | required | 32 bytes, base64. Seals the connection tokens. |
| `STORE_URL` | see [The store](#the-store) | |
| `CONNECTION_SECRET_KEY_PREVIOUS` | | Older secret keys that still open what they sealed, separated by commas. |
| `PORT`, `HOST` | | Default port 8787. |
| `LISTING_ID` | | When your listing's id is not the adapter's own (`hospitable-self-hosted`). |
| `ADAPTERS` | | With several adapters in one process: the ones to run, separated by commas. Without it every adapter runs, except one that needs settings of its own that are missing (Jobber: `JOBBER_CLIENT_ID`, `JOBBER_CLIENT_SECRET`, a durable `STORE_URL`): that one is skipped with a log line, never stopping the others. Named here, a missing setting stops the start. |
| `REQUIRE_SIGNED_READS` | | `off` lets the read calls in with the token alone. |
| `STORE_PREFIX`, `STORE_DB` | | See [The store](#the-store). |

Each adapter's README lists its own variables on top of these.

**One adapter:** `node src/server.ts` in its folder. It answers at `ADAPTER_BASE_URL`.

**All of them in one process:** `node server.mts` in `community/integrations` (the adapters sit in industry folders, `<industry>/<id>`), or the [`Dockerfile`](../Dockerfile) there. One port, one pair of keys and one store; each adapter answers under its id, `<ADAPTER_BASE_URL>/lodgify`. One process costs less to run. Separate processes keep one adapter's fault away from the others. Both are the same code.

Then check the deployment: `<base_url>/` names the adapter and its key set, and `<base_url>/v1/status` answers 401, because nobody signed the request.

**BizPlug's conformance test on a deployment.** The CLI cannot sign as BizPlug, and a deployed adapter lets nobody else in. So run it before a business connects, on a deployment nobody uses yet (a staging one, or the real one before its listing is merged), with test mode forced on for the length of the test:

```bash
# on that deployment: ADAPTER_TEST_MODE=on and ADAPTER_TEST_MODE_FORCE=on
curl -s -X POST <base_url>/v1/connect -H 'BizPlug-Signature: test' -H 'content-type: application/json' \
  -d '{"fields":{"<a connect field>":"<its value>"}}'          # answers a connection token
npx @bizplug/cli integration test <base_url> --token <that token> --listing <your listing file> --book
```

`--book` makes a real hold or request in the booking system (a hold is released again); leave it out to make nothing. While test mode is on, anyone who sends `BizPlug-Signature: test` is let in, and the start of the log says `TEST SIGNATURES ACCEPTED`. Remove both variables and deploy again before the listing is merged; `/v1/status` then answers 401 again.

Once businesses use a deployment, leave it closed and test the same code on your own machine instead: `npm run dev` talks to the real booking system, and `npm run play` and the CLI (`--insecure-local`) run against it.

## Development mode

`npm run dev` (or `--dev`) fills in everything a try-out needs: the address `http://127.0.0.1:<port>`, a signing key, a secret key, and a development key that stands in for BizPlug's. They are made on the first run and kept in `.dev/keys.json`, which ignores itself in git. `npm run play` signs with that development key, so the adapter checks its requests exactly as it will check BizPlug's.

| | |
|---|---|
| `npm run dev` | The adapter against the real booking system, on your machine. |
| `npm run play -- <field>=<value> ...` | BizPlug's part: give the listing's connect fields. `--book <method>` also books; `--token <token>` uses a connection made earlier. |
| `npm run demo` | Both at once, with a stand-in for the booking system. `-- --keep` keeps it serving. |
| `npm test` | The adapter's tests. They need no network and no store. |

## Changing the secret key

Put the new key in `CONNECTION_SECRET_KEY` and the old one in `CONNECTION_SECRET_KEY_PREVIOUS`. New tokens are sealed with the new key, and tokens sealed with the old one still open. A token is not sealed again by itself: a business moves to the new key when it connects again. Remove the old key only when you mean to end every connection made with it.

With several instances, change it in two deployments. First add the new key to every instance as a previous one, so that each can open what it seals; then make it the first. An instance that has not heard of a key cannot open what another sealed with it. What an adapter keeps sealed in the store (a booking system's renewed access token) is sealed with the first key at its next write, so going back to the old key alone would end those connections.

Changing `ADAPTER_SIGNING_KEY` ends the quotes that are out, which last minutes, and nothing else.

## Versions

The kit has a version: `KIT_VERSION`, `package.json` and the first entry of [CHANGELOG.md](CHANGELOG.md) say the same one, and a test keeps them together. The kit is copied, not installed, so the changelog is how you bring a copy up to date: each entry ends with **For your adapter**, which says what an adapter built on the version before has to change, or that it has nothing to do. Until 1.0.0 a new minor version may change what an adapter imports; a patch version never does. Contracts are versioned on their own (`stay/1`, `order/1`).

The kit's version and a plug-in's version are two different things, and they meet only at a contract: [COMPATIBILITY.md](COMPATIBILITY.md) says which plug-in version calls which contract, and so which plug-ins an adapter built on each kit version works with.

A change to the kit adds to the newest entry or starts a new one, and moves the three together, in the same pull request.

## Tests

```bash
npm test            # the vault, the signature checks, the routes, money, the stores, the server, the generator
npm run typecheck   # after npm install, which brings TypeScript and Node's types and nothing else
```

The store tests run against memory and a SQLite file always, against a real Redis when `redis-server` is installed (over TCP, and over TLS with a certificate made for the run when `openssl` is there too), and against a real MongoDB when `TEST_MONGODB_URI` names one and the `mongodb` package is installed. Every store passes the same suite, including "exactly one of many callers at the same moment". The generator's test makes an adapter in a temporary folder, runs that adapter's own tests and its demo, and removes it again.
