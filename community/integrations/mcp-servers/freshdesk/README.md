# BizPlug adapter for Freshdesk, over Freshdesk's own MCP server

An open-source adapter that puts a business's Freshdesk support desk behind its BizPlug plug-in: a customer's request
becomes a ticket in the desk, and the customer can later ask how it stands, with the ticket's number and the email it
was sent from. It follows BizPlug's [`track/1` contract](../../kit/contracts/track-1.md) (**DRAFT**) and is built on
the [adapter kit](../../kit/README.md): no database, no dependencies, nothing to build. It reaches Freshdesk through
the MCP server Freshdesk runs for each account, `https://<account>.freshdesk.com/mcp`, with the kit's
[`McpClient`](../../kit/src/mcp.ts).

**Stand-in only: this adapter has never run against Freshdesk.** No Freshdesk account was used to build it. Every
test and the demo run against a stand-in written from Freshdesk's pages, and those pages do not say what the tools
take or answer. **Not ready for a business. Four things stand in the way:**

- **Freshdesk publishes no schema for its MCP tools.** The adapter sends each tool the fields of the REST call it
  stands for and reads the answer as that REST call's JSON. That is a guess, kept in one marked block of
  [`src/system.ts`](src/system.ts) (`FIELD MAPPING`). At connect the adapter reads the server's own list of tools and
  refuses a server whose tools take other fields, so a wrong guess stops a connection and not a customer's ticket.
- **BizPlug connects `track/1` only for its look-up industries** (chambers of commerce, associations, nonprofits,
  utilities, government, property management and the others on the track engine). A restaurant, a shop or a hotel
  cannot connect a support desk to its plug-in yet: BizPlug's side of a support desk beside another contract is not
  built.
- **Freshdesk's yearly allowance is small** (below). For most desks a look-up through this adapter is something to
  ration.
- **It is deployed nowhere.** `listing/freshdesk.json` is a draft with a placeholder address.

## What it costs in Freshdesk's actions, and whether to use this at all

Freshdesk counts every successful tool call on its MCP server as one **action**, and a plan includes this many
(Freshdesk's "MCP integration" page, read on 11 December 2026):

| Plan | Actions a minute | Actions included, per account | That is about |
| --- | --- | --- | --- |
| Growth | 25 | 1,200 a year | 3 a day |
| Pro | 50 | 6,000 a year | 16 a day |
| Enterprise | 100 | 12,000 a year | 32 a day |

The allowance is the whole account's: an agent who uses an AI assistant with the same server draws on it too. More
can be bought as an add-on. The server is on the Growth, Pro and Enterprise plans, since 10 September 2026. Freshdesk's security page for the server says
"monthly usage quotas" where the page above says yearly; the yearly table is the one with numbers.

What this adapter spends:

| BizPlug's call | Actions | The tool |
| --- | --- | --- |
| Connect | 1 | The server's list of tools (not a tool call), then `fetchSolutionCategories`, a small read that holds nobody's data, to prove the key |
| Status (the Test button) | 0 | The server's list of tools only |
| Organization | 0 | None: what the business typed |
| A customer's request | 1 | `createTicket`. The same request sent again: 0 |
| A request's state | 1 | `fetchTicket` |
| A look-up | 1, or 2 | `fetchTicket` with the requester embedded. Where the server's `fetchTicket` lists no `include`, `fetchContact` as well |

It never lists, searches or polls. A look-up that finds nothing, or is given the wrong email, costs the same as one
that answers: the ticket has to be read to know. Reads are held to a number of actions a day the business sets
(`actions_per_day`, 3 when left empty); once they are used, look-ups and states answer 503 until the next day (UTC)
without asking Freshdesk, and a customer's request is still taken. The adapter counts every attempt, where Freshdesk
counts only the successful ones.

**Plainly: the REST API is the better way to do this.** Freshdesk's REST API has the same tickets, 100 calls a minute
on Growth, no yearly allowance named on its API page, and its fields and answers are documented. An adapter over it would
cost a business nothing per look-up and would not rest on a guess. This adapter exists because this folder is for
systems reached by MCP, and to show what such a server's limits mean for a contract. Nobody has written the REST one
here yet. Use this one only where the plan's actions are not needed for anything else, and after the mapping has been
checked on a real account.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo        # the whole flow against the stand-in, with what each step cost in actions
npm test            # what the adapter promises BizPlug, against the stand-in
npm run dev         # the adapter alone on http://127.0.0.1:8787
```

The demo has no switch for a real account on purpose: a request would open a real ticket, and every call would spend
the account's actions.

## What a business enters

| Field | What it is |
| --- | --- |
| `subdomain` | The account's own name: `acme` for `acme.freshdesk.com`. Only that one label is taken, and only `https://<it>.freshdesk.com/mcp` is ever called. A custom domain is refused: Freshdesk's MCP server does not answer on one. |
| `api_key` | The API key of the agent tickets are opened and read as (Freshdesk: profile settings, or Admin, Apps & Integrations, MCP). Sealed inside the connection token; never logged, never answered. |
| `organization_name` | The name the plug-in shows. |
| `request_kinds` (optional) | Up to 5 labels separated by commas, such as `Support request, Returns`. Empty: `Support request`. The label opens the ticket's text; no Freshdesk ticket type is set. |
| `actions_per_day` (optional) | The most actions a day spent on look-ups and states, 1 to 1,000. Empty: 3. |

The key acts with everything its agent may do in Freshdesk: Freshdesk has no narrower key and no OAuth for this
server. Use an agent whose role is as small as the desk allows. Where the account restricts access by IP address, the
adapter's host has to be allowed.

## What a customer gets

| | |
| --- | --- |
| Request | One ticket, with the customer's name and email as its requester, the topic as its subject and the message as its text (escaped: nothing a person types is HTML). A phone number and a reference go into the text. One BizPlug request id makes one ticket. The answer is always `received`. |
| Its state | The ticket's status: Open is `received`, Pending and any status the account made itself `under_review`, Resolved and Closed `closed`. A deleted ticket is `closed`. |
| Look-up | By ticket number and email. Answered only when the email is the ticket's requester's, and then with `open`, `pending`, `resolved`, `closed` or `in_progress` (a status the account made itself) and when the ticket last changed. Nothing else. |
| Withdrawing | Not here: `409 unavailable`. Closing a ticket is the desk's decision. |

**Never shown:** a ticket's subject or text, a note, a conversation, an agent's or a requester's name, an email
address. The adapter does not call the tools that read conversations at all. A ticket number that does not exist,
another email, a deleted or spam ticket, anything Freshdesk says about that one ticket, and too many tries (5 for one
number in 15 minutes) all answer the same not-found, byte for byte. Only what is about the whole desk answers
otherwise: a key that stopped working (401), Freshdesk's own limit and the day's allowance (503).

How the customer learns the ticket's number is Freshdesk's part: the desk's own email to the requester carries it,
where the business has that notification on. `track/1` answers BizPlug an id of this adapter's, not the number.

## What is kept, and where

| What | Where |
| --- | --- |
| The account's name, the API key and what the business typed | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A ticket | In Freshdesk. A request's id is the ticket's number, tagged for its connection. |
| "This request id already made its ticket" | The store, for 24 hours, under a name made from the id. Nothing of the customer. |
| How often a ticket number was looked up, and the actions spent today | The store, for 15 minutes and for two days, under names that hold no email. |
| What Freshdesk's server answered to the handshake | The store, for an hour: its protocol version and a session, never the key. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says when
to give it a file, Redis or MongoDB.

## From Freshdesk's tools to `track/1`

Freshdesk's server lists 37 tools. This adapter calls four, named in its code, and no other whatever a result says:

| `track/1` | The tool | Sent (REST's fields, unverified) |
| --- | --- | --- |
| `POST /v1/connect` | `fetchSolutionCategories` | nothing |
| `POST /v1/request` | `createTicket` | `name`, `email`, `subject`, `description` (HTML), `status: 2`, `priority: 1` |
| `GET /v1/request/{id}` | `fetchTicket` | `id` |
| `POST /v1/lookup` | `fetchTicket`, then `fetchContact` if needed | `id`, `include: "requester"`; `id` |
| `GET /v1/directory`, `GET /v1/events` | None | 404: a support desk publishes neither |

Read from the answers: a ticket's `id`, `status`, `requester_id`, `requester.email`, `updated_at`, `deleted` and
`spam`; a contact's `email`. An answer is taken as structured content, or as one JSON object in its text.

Sources, read on 11 December 2026: Freshdesk's
[MCP integration](https://support.freshdesk.com/support/solutions/articles/50000012670),
[MCP security](https://support.freshdesk.com/support/solutions/articles/50000014411) and
[MCP FAQ](https://support.freshdesk.com/support/solutions/articles/50000014407) pages, and its
[REST API reference](https://developers.freshdesk.com/api/) (Create a Ticket, View a Ticket, rate limits).
They were read through a tool that fetches a page and answers questions about it, not line by line in a browser, and
the REST reference only in its first part: confirm each figure on the page before relying on it.

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../kit/README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). Nothing of
Freshdesk's is set on the server: each business's account and key travel in its own token.

```bash
npm start
```

## Verified, and not

**Verified against the stand-in only** (`test/helpers.ts`), on 11 December 2026: the tests here, the demo, and the
kit's conformance check for `track/1` with `--write` (18 checks passed; it notes that a request cannot be withdrawn).

**Read on Freshdesk's own pages, not tried:** the server's address, that a custom domain is not served, the API key
as the whole `Authorization` header with no "Bearer", the tools' names, the plans, the limits and what an action is.

**Never verified, because no page says it and no account was used:**

- **What `createTicket`, `fetchTicket` and `fetchContact` take and answer.** REST's fields are assumed, flat. If
  Freshdesk's tools nest them or name them otherwise, connecting is refused with that reason; if a tool lists no
  fields at all, nothing can be checked and the first request shows it.
- **Whether `fetchTicket` can embed the requester.** If not, every look-up costs 2 actions.
- **How the server says a ticket does not exist,** a key is wrong, or the allowance is used up. The stand-in answers
  a tool's error, a 401 and a 429 with `Retry-After`. The adapter treats every failure about one ticket as not-found,
  so an unknown number and a wrong email stay the same answer whichever form the server uses. A used-up allowance
  that Freshdesk reports as a tool's error would also read as not-found, where 503 would be the truthful answer.
- **Whether the server checks the key before a tool is called.** If it lists its tools for any key, the Test button
  cannot show a key that stopped working; the next request or look-up does (401).
- **Whether listing the tools is free,** as "a successful tool invocation" suggests.
- **Which version of the protocol the server speaks.** The kit's client speaks the 2026-07-28 shape and the handshake
  of 2025-03-26 to 2025-11-25; the stand-in takes the handshake.
- **A refused ticket.** Whether a tool's error always means no ticket was made is not documented, so a failed request
  holds its request id for two minutes before it may be tried again. If Freshdesk made the ticket and its answer was
  lost, a retry after that makes a second one: a name made from the request's id is written in the ticket's text, so
  such a pair can be found.
- **Timing.** Where a look-up needs two calls, a number that does not exist answers after one. BizPlug's signature
  is required on every call, so only BizPlug can measure it.
- **With a BizPlug plug-in.** No plug-in was connected to this adapter.

## Licence

MIT. See `LICENSE`.
