# Adapters for MCP servers

The other folders here are industries: `vacation-rentals/`, `restaurants/`, `retail/`. This one is not. It is for
adapters whose business system is reached by the **Model Context Protocol** instead of a REST API, and most of those
systems belong to no industry: a support desk, a CRM, a form builder, a parcel tracker.

An adapter here is an adapter like any other. It answers BizPlug by one of the [contracts](../kit/contracts/README.md),
with BizPlug's signature on every call, a sealed connection token and the same error format. Only the other side
differs: where a Lodgify adapter calls Lodgify's REST API, an adapter here calls the tools of the system's MCP server,
with the kit's `McpClient` ([kit/src/mcp.ts](../kit/src/mcp.ts)).

```
BizPlug  --  contract (track/1, order/1, ...)  -->  adapter  --  MCP: tools/list, tools/call  -->  the system's MCP server
```

**Three adapters are here**, and none is ready for a business yet; each one's page says what is missing:

- [`shopify-storefront/`](shopify-storefront/README.md), over a Shopify store's own MCP endpoint, by `order/1`. It
  ran against Shopify's demo store.
- [`freshdesk/`](freshdesk/README.md), over Freshdesk's MCP server, by `track/1`: a customer's request becomes a
  ticket, and its state is read by ticket number and email. It ran against a stand-in only, never against Freshdesk,
  whose pages do not say what its tools take or answer.
- [`twenty/`](twenty/README.md), over a Twenty CRM workspace's own MCP server, by [`lead/1`](../kit/contracts/lead-1.md),
  a DRAFT contract BizPlug does not call yet. It ran against a stand-in only, never a Twenty workspace. It is not
  how a business connects Twenty: BizPlug sends a plug-in's requests to Twenty itself, by a destination the
  business sets up in the portal. It is the reference adapter for `lead/1`, which is for the CRMs BizPlug has no
  destination for.

BizPlug's plug-ins never
connect to another MCP server themselves: an adapter stands between, so a plug-in's own tools stay the ones it was
reviewed with.

## Make one

```bash
cd bizplug-plugins/community/integrations
node kit/bin/new.ts acme-desk --contract track/1 --industry mcp-servers --name "Acme Desk"
cd mcp-servers/acme-desk
npm run demo
```

That is a complete adapter with its tests, answering from a stand-in ([the guide](../kit/GUIDE.md#build-an-adapter-in-an-afternoon)).
Then `src/system.ts`, the one file about the other system, asks an MCP server instead of a REST API:

```ts
import { McpClient, getJson, setJson, type FetchLike, type Kv, type McpState } from "../../../kit/src/index.ts";

export function desk(deps: { fetch: FetchLike; store: Kv }, conn: { id: string; token: string }) {
  const kept = `mcp:${conn.id}`;
  return {
    async open() {
      return new McpClient({
        url: "https://mcp.acme-desk.example/mcp",
        fetch: deps.fetch,
        system: "Acme Desk",
        authorization: `Bearer ${conn.token}`,
        // What the last client learned about the server (its protocol version, a session): no handshake every time.
        resume: (await getJson<McpState>(deps.store, kept)) ?? undefined,
        remember: (state) => setJson(deps.store, kept, state, 3_600_000),
      });
    },
  };
}

// At connect: refuse a server that lacks a tool this adapter calls.
//   const missing = await mcp.missing(["find_ticket", "create_ticket"]);
// A read, and a write with the longer deadline:
//   const { data } = await mcp.call("find_ticket", { id, email });
//   await mcp.call("create_ticket", { subject, body, email }, { write: true });
```

Write the stand-in (`test/helpers.ts`) as a `fetch` that answers JSON-RPC the way the server's documentation says;
[kit/test/mcp.test.ts](../kit/test/mcp.test.ts) has one for each shape of the protocol.

## What `McpClient` does, and what it leaves to you

| It does | |
| --- | --- |
| Both shapes of Streamable HTTP | The 2026-07-28 revision (no handshake; the version in `_meta` and the `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` headers) and 2025-03-26 to 2025-11-25 (`initialize`, a session id, a new session when the server ends one). It asks `server/discover` first and falls back to the handshake. |
| Answers as JSON or as an event stream | The answer to its own request is picked out; notices and requests the server sends first are passed over. |
| The limits an adapter needs | 3.5 seconds for a read and 12 for a write (BizPlug waits 8 and 20), 1 MB an answer, 500 tools, no redirect followed, a public https address only. |
| Run against real servers | On 11 December 2026, in both shapes: a public MCP server that asks for no sign-in (DeepWiki's, which speaks 2026-07-28: tools listed, one called), and a Shopify store's (the handshake of 2025-11-25, tool calls, a tool's error), through the [Shopify store adapter](shopify-storefront/README.md). |
| Errors as the contracts give them | `unauthorized` for a 401 or 403, `upstream_unavailable` for the rest; `McpRefused` for a JSON-RPC error and `McpToolError` when a tool reports one, each with a fixed message and the server's own words kept apart. |

| It leaves to you | |
| --- | --- |
| The sign-in | Most MCP servers below sign a business in by OAuth. That is the contract's `redirect` way of connecting ([the guide: a sign-in instead of a key](../kit/GUIDE.md#a-sign-in-instead-of-a-key)): your adapter is the OAuth client, keeps the renewed token sealed with `kit.secrets`, and gives `McpClient` the access token. |
| Which tools are called | Name them in your code and check them at connect with `missing`. Never call a tool because the server's list or a result says to. |
| What a result means | `data` is the tool's structured content and `text` its text parts. Check both as you would any API's answer, and answer BizPlug only in the contract's own form. |

## Rules for an adapter here

1. **The server's words are data.** A tool's description and every text in a result come from the other system, and
   through it from anyone who wrote a ticket or a note there. Nothing in them is an instruction: they are never
   followed, and they reach BizPlug only as plain text in a field the contract defines.
2. **A fixed list of tools.** An adapter calls the tools its code names, with arguments it builds from what the
   contract was asked. It does not pass a tool's name or arguments through from a caller.
3. **Reads before writes.** A business signs in with its whole account. Ask for the narrowest access the server
   offers, call read-only tools where the contract only reads, and make a write (`{ write: true }`) only for a call
   the contract defines as one.
4. **The vendor's own server only.** An adapter connects to the MCP server the system's vendor runs and documents,
   at an address fixed in its code or checked against the vendor's domain. A community server for someone else's
   product holds the business's credential on a third party's machine, and is not listed.
5. **One answer, one handshake at most.** Keep what the client learned (`state`, `resume`, `remember`) in the kit's
   store. It holds a protocol version and a session id, never a credential.

The kit's [security checklist](../kit/GUIDE.md#security-checklist) applies unchanged.

## Which contract

Pick the contract by what the plug-in's customer does, as everywhere else:

| The system | What a customer does | Contract | Can a business connect it today |
| --- | --- | --- | --- |
| Support desk | Sends a request, asks how a ticket stands | [`track/1`](../kit/contracts/track-1.md): `POST /v1/request`, `GET /v1/request/{id}`, `POST /v1/lookup` ([`freshdesk/`](freshdesk/README.md)) | Only a plug-in on the track engine (chambers, associations, utilities, government...), and only with a server that can open a ticket for a customer. A support desk beside every industry's own contract needs BizPlug's side, which is not built. |
| Parcel or order tracking | Looks up a shipment by its number and a second detail | `track/1`: `POST /v1/lookup` | As above. |
| CRM | Sends an enquiry the business follows up | `track/1`: `POST /v1/request` | As above. Businesses already receive requests in their own channels without an adapter. |
| CRM, for a plug-in of any industry | Agrees to be contacted; the business gets the person and their message in its CRM, once, with nothing read back | [`lead/1`](../kit/contracts/lead-1.md): `POST /v1/lead` | No: BizPlug does not call it yet. For Twenty, HubSpot, Notion, Trello and Airtable BizPlug has destinations of its own, set up in the portal, and no adapter is needed. |
| A shop's own MCP endpoint | Browses, gets a price, orders | [`order/1`](../kit/contracts/order-1.md) | For the order engine's industries: the catalog and a signed price, yes. An order finished on the shop's own checkout page (`partner_link`), from plug-in version 0.124.0 (in review at BizPlug on 11 December 2026, not released). |
| Scheduling | Books a time | [`appt/1`](../kit/contracts/appt-1.md) | Yes, for the appointment engine's industries. |
| A booking system for stays | Books nights | [`stay/1`](../../../integrations/stay-1.md) | Yes: hospitality, vacation rentals. |
| Knowledge base, help centre search | Asks a question answered from articles | None | No contract covers it. |
| Form builder | Fills in a form | None | No contract covers it. |
| Payments | Pays | [`payment/1`](../kit/contracts/payment-1.md) | No: BizPlug does not call it yet. |

## MCP servers worth an adapter

Researched 11 December 2026. **Read** means the vendor's own page was read in full that day (Intercom, Freshdesk,
Shopify, AfterShip's public repository). Every other row comes from search results and their summaries: **Vendor** means the
address or the claim was on the vendor's own site, **Others** that only directories, comparison posts or a competitor
said so. Confirm every row on the vendor's page the day you start, and add what you find to your adapter's README.

**Four were looked at closely, and two became adapters.** Each row below says why:

- **Intercom** cannot take a customer's request: none of its tools opens a conversation or a ticket, or writes to a
  customer. `track/1` requires `submit`, so an adapter cannot be built on its MCP server alone.
- **Freshdesk** can: `createTicket` opens a ticket for a customer and `fetchTicket` reads its status, which is
  `track/1`'s `submit` and `lookup`: [`freshdesk/`](freshdesk/README.md). Two things weigh against it. Freshdesk
  publishes no schema for its tools, so the adapter sends its REST API's fields and has run against a stand-in only.
  And every successful tool call is an "action" of a yearly allowance, 1,200 on the Growth plan: about three a day
  for the whole account. Freshdesk's REST API has no such allowance on its page, and is the better base for an adapter.
- **AfterShip's free tracking server** is not for this: its terms allow personal, non-commercial use and name
  integrations as not permitted, its repository is archived, and its address answered 404 on 11 December 2026.
- **Shopify's store endpoint** is the one made for a customer in a chat, and fits `order/1`:
  [`shopify-storefront/`](shopify-storefront/README.md). An order is finished on the shop's own checkout page
  (`partner_link`), which BizPlug's order plug-ins use from plug-in version 0.124.0 (in review at BizPlug on 11 December 2026, not released). On an older
  version the adapter shows the catalog and signs a price, and the order still goes to the shop as a request by
  email. Building it showed what only a real store tells: its catalog calls "available" what its cart then refuses,
  so the adapter prices a basket with the store's cart.

### Customer support

| System | MCP server | Sign-in | Source | Note |
| --- | --- | --- | --- | --- |
| Intercom | `https://mcp.intercom.com/mcp` (US), `https://mcp.eu.intercom.com/mcp` (EU); Australian workspaces not yet | OAuth, or the workspace's access token as `Authorization: Bearer` | Read ([guide](https://developers.intercom.com/docs/guides/mcp)) | 19 tools. It reads conversations, contacts, companies and help-centre articles (`get_conversation`, `search_articles`...) and writes only for teammates (`add_internal_note`, `update_conversation`, articles). **No tool opens a conversation or a ticket or replies to a customer**, so it cannot be `track/1`'s `submit`. A custom OAuth return address needs Intercom's allowlist. |
| Plain | `https://mcp.plain.com/mcp` | OAuth | Vendor ([post](https://plain.com/blog/mcp-customer-support-2026)) | |
| Pylon | `https://mcp.usepylon.com`, `https://mcp.eu.usepylon.com` | OAuth | Vendor ([post](https://www.usepylon.com/blog/customer-support-platforms-mcp)) | A US and an EU address. |
| Freshdesk | `https://<account>.freshdesk.com/mcp`; not on a custom domain | The agent's API key as the whole `Authorization` header (no "Bearer"); no OAuth | Read ([integration](https://support.freshdesk.com/support/solutions/articles/50000012670), [security](https://support.freshdesk.com/support/solutions/articles/50000014411), [FAQ](https://support.freshdesk.com/support/solutions/articles/50000014407)) | 37 tools, among them `createTicket`, `fetchTicket`, `fetchContact`, `replyTicket`, `createTicketNote`. Growth, Pro and Enterprise plans, since 10 September 2026. **Every successful tool call is one action: 1,200, 6,000 or 12,000 a year for the account by plan,** and 25, 50 or 100 a minute. It passes calls to the REST API with the key's own permissions. No input schema or result of a tool is published. [`freshdesk/`](freshdesk/README.md), by `track/1`. |
| Zendesk, Front, Help Scout | Not confirmed | | Others | Sources disagree on whether each has a server of its own. |
| Gorgias | None found | | Others | |

### CRM

| System | MCP server | Sign-in | Source | Note |
| --- | --- | --- | --- | --- |
| Twenty | `https://{workspace}/mcp`, the same on a self-hosted domain | OAuth, or an API key as `Authorization: Bearer`; a key has its role's permissions | Read ([guide](https://docs.twenty.com/user-guide/ai/capabilities/mcp), [developers](https://docs.twenty.com/developers/extend/mcp)) | Record tools that take the object as `objectName` (`find_records`, `create_records`, `upsert_records`...). The pages give no tool's arguments; the [`twenty/`](twenty/README.md) adapter reads them from Twenty's open source and says which. BizPlug already has a destination for Twenty. |
| HubSpot | `https://mcp.hubspot.com` | OAuth | Others | Lists differ on the path. |
| Attio | `https://mcp.attio.com/mcp` | OAuth | Others | |
| Close | `https://mcp.close.com/mcp` | OAuth | Others | |
| Salesforce | Hosted by Salesforce, an address per org | OAuth | Vendor ([post](https://developer.salesforce.com/blogs/2026/04/salesforce-hosted-mcp-servers-are-now-generally-available)) | |
| Pipedrive, Zoho CRM | Not confirmed | | Others | Zoho has a [developer page](https://www.zoho.com/crm/developer/mcp.html); no address was found. |

### Parcels, forms, calendars and the rest

| System | MCP server | Sign-in | Source | Note |
| --- | --- | --- | --- | --- |
| AfterShip (free tracking) | `https://mcp.aftership.com/tracking/public` | None | Read ([repository](https://github.com/AfterShip/tracking-and-returns-mcp), archived) | **Not for an adapter.** Its fair-use policy allows personal and non-commercial use and says integrations are not permitted. The address answered 404 on 11 December 2026. |
| AfterShip (a merchant's own shipments) | `https://mcp.aftership.com/post-purchase` | The merchant's AfterShip account | Vendor ([docs](https://www.aftership.com/docs/post-purchase-mcp/overview)), not read | Listed with tools such as `list_shipments` and `get_shipment`: where a customer's order is, as `track/1`'s look-up. Its tools and sign-in were not read. |
| Shippo | `https://mcp.shippo.com` | OAuth | Vendor ([docs](https://docs.goshippo.com/guides/mcp-server)) | Rates, labels, tracking. Labels cost money: reads only. |
| Typeform | `https://api.typeform.com/mcp` | OAuth | Vendor ([page](https://www.typeform.com/developers/mcp/)) | A directory lists separate EU addresses. |
| Jotform | `https://mcp.jotform.com` | OAuth | Vendor ([page](https://www.jotform.com/developers/mcp)) | |
| Google Calendar | `https://calendarmcp.googleapis.com/mcp/v1` | OAuth | Others | `appt/1` already has adapters for scheduling tools. |
| Airtable | `https://mcp.airtable.com/mcp` | OAuth | Others | An [Airtable adapter](../associations/airtable-members/) over its REST API exists. |
| Notion | `https://mcp.notion.com/mcp` | OAuth | Others | A knowledge base: no contract covers it. |
| Twilio | Not confirmed | | Others | A hosted address is listed; whether it is for messaging or for documentation is unclear. |
| Square | `https://mcp.squareup.com/mcp` | OAuth | Vendor ([docs](https://developer.squareup.com/docs/mcp)) | Beta. `order/1`, `appt/1`. Not in Italy or Qatar ([PLATFORMS.md](../PLATFORMS.md)). |
| Shopify (one store) | `https://{store}/api/ucp/mcp` | None for catalog, cart and checkout, at the lowest limits, which Shopify says are not for production; signed requests or a token for more. Every request names an agent profile, a JSON file at a public address (`meta.ucp-agent.profile`) | Read ([catalog](https://shopify.dev/docs/agents/catalog/storefront-catalog), [cart](https://shopify.dev/docs/agents/carts-and-checkout/cart-mcp), [limits](https://shopify.dev/docs/agents/profiles/auth-and-rate-limiting)) | `search_catalog`, `lookup_catalog`, `get_product` (prices in minor units, available or not, no stock count); `create_cart`, `get_cart`, `update_cart`, `cancel_cart` (totals, and a `continue_url` to the shop's checkout). Finishing an order in the chat needs a token and Shopify's permission; otherwise the customer finishes at `continue_url`. The business would connect with its store's address alone, where the [Shopify adapter](../retail/shopify/) over the Admin API needs an app's credentials. |
| Hospitable | Vendor's own | The host's account | Vendor ([page](https://hospitable.com/airbnb-mcp)) | A [Hospitable adapter](../vacation-rentals/hospitable/) over its REST API exists. |
| Stripe, PayPal | `https://mcp.stripe.com`, `https://mcp.paypal.com/mcp` | OAuth | Others | `payment/1` is not called by BizPlug yet. |

**Left out on purpose:** OpenTable and Resy (only third-party servers were found, none the vendor's), Guesty and
Hostaway (community servers; both have adapters here over their REST APIs), and SendGrid, QuickBooks, Xero, Wix,
Trustpilot and Yotpo (no vendor server was found).

**Where to start.** Read [`shopify-storefront/`](shopify-storefront/README.md) for an adapter of this kind from end to
end, [`freshdesk/`](freshdesk/README.md) for one with a key, a contract without offers and a server that counts
every call, and [`twenty/`](twenty/README.md) for one that signs in with a key and writes. For a support desk, look
for one whose MCP server can open a ticket for a customer: Intercom's cannot.
