# BizPlug adapter for Twenty CRM's own MCP server

An open-source adapter that hands a **lead** from a BizPlug plug-in (a person who asked the business for something
in a chat, and agreed to be contacted) to the business's [Twenty](https://twenty.com) workspace: the person, found by
email or made, and the lead as a note on them. It follows BizPlug's [`lead/1` contract](../../kit/contracts/lead-1.md)
(**DRAFT**) and is built on the [adapter kit](../../kit/README.md): no database, no dependencies, nothing to build.

It calls the workspace's own MCP server, `https://{workspace}/mcp`, with the kit's
[`McpClient`](../../kit/src/mcp.ts) and two of its tools, `find_records` and `create_records`.

**Not ready for a business, and not how a business connects Twenty today:**

- **BizPlug already sends to Twenty itself.** A business sets Twenty up as a destination in the portal (its
  workspace's address and an API key; HubSpot, Notion, Trello and Airtable the same way), and every request of its
  plug-in goes there. That is the way to connect Twenty. This adapter is the reference adapter for `lead/1`, a
  contract meant for the CRMs and help desks BizPlug has no destination for.
- **BizPlug does not call `lead/1` yet.** No plug-in sends a lead to this adapter, and the listing check does not
  accept the contract, so there is no `listing/` file here.
- **It was never run against a Twenty workspace.** Every test and the demo run on a stand-in written from Twenty's
  pages and its source. See [Verified, and not](#verified-and-not) before you rely on any of it.
- **It is deployed nowhere.**

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo        # the adapter, BizPlug's part and a stand-in workspace: nothing leaves your machine
npm test            # what the adapter promises, against the stand-in
npm run dev         # the adapter alone on http://127.0.0.1:8787
```

The demo has no switch for a real workspace, on purpose. To see what a real one answers, run Twenty yourself from
its open-source project, with no real person's data in it, and connect `http://localhost:<port>` to `npm run dev`
(a localhost address is taken in development mode only). Do not point this adapter at a workspace that holds a
business's contacts until the list under [Verified, and not](#verified-and-not) is shorter.

## What a business enters

| Field | What it is |
| --- | --- |
| `workspace` | The workspace's address: `your-company.twenty.com`, or a self-hosted `https://crm.your-company.com`. Https, a public host name, no port. |
| `api_key` | An API key made in Twenty under Settings → Developers → API. |
| `name` (optional) | The name shown for the connection. Empty: the address. |

**Give the key a role that can do only this.** In Twenty a key carries a role's permissions (Settings → Members →
Roles). Make a role that may **read and create people and create notes**, and nothing else: no updating, no
deleting, no other object, no settings. The adapter needs no more, and a key that can do no more cannot be made to.
The adapter refuses a key for which the workspace does not list `find_records` and `create_records`. Whether a
role can be made that narrow in every Twenty plan was not checked.

The key is sealed inside the connection token, which BizPlug holds; the adapter keeps no copy, writes it to no log
and answers it to nobody.

## What happens to a lead

| | |
| --- | --- |
| Find | The person whose **primary email** is the lead's, whatever the case of its letters. The oldest, when the workspace has several. A person in Twenty's bin is not found. |
| Make | Only when there is none: first and last name (the first word, and the rest), the email, and the phone number when it is in international form (`+` and 8 to 15 digits). Twenty refuses a number it cannot read, so any other phone is left to the note; and if Twenty refuses the international one too, the person is made without it. |
| Never change | A person who was there keeps every field. The adapter calls no tool that updates, merges, deletes or upserts, whatever the workspace lists. |
| Note | One note on the person, with everything the lead said: where it came from, name, email, phone, company, the message, what the person agreed to and when, and BizPlug's lead id. The person's words are written so that Markdown shows them as typed: no link, picture, heading or list is made of them. |
| Answer | The person's id in Twenty and `created` or `matched`. Nothing else of the workspace is ever answered. |
| Once | One lead id makes one note, for 24 hours, on any instance. Two leads for one new person at the same moment: the second waits (`409`, try again), so one person is made. |

The lead's `company` goes in the note only. Finding or making a company would mean reading and writing a second
kind of record, for a guess at which company is meant.

If the person is made and the note then fails, the lead is answered `503`, not `received`. Sent again (after about
two minutes), the person is found and gets the note, and the answer says `matched` although this lead made them.
If the workspace made the note but its answer was lost, a retry writes the note a second time: the adapter does not
read notes to check.

## What is kept, and where

| What | Where |
| --- | --- |
| The workspace's address, the name and the API key | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A lead | Nowhere here: it goes to the workspace. |
| "This lead id was answered" | The store, for 24 hours, under a name made from the lead id with the adapter's key: the person's id, `created` or `matched`, and a hash that tells a repeat from another lead. No name, email or message. |
| "A lead for this person is on its way" | The store, for 30 seconds at most, under a name made from the email with the adapter's key. |
| What the workspace's server answered about the protocol | The store, for an hour, by connection: a version and perhaps a session id, never the key. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## What the adapter will not do

- Call an address that is not public https, or a host name that stands for an address inside a network (checked on
  every request, before the call), or follow a redirect: the key never travels to another address. Between that
  check and the call the name is looked up once more by `fetch`; an address that changes in between is not caught.
  Run the adapter where it cannot reach a private network.
- Call a tool it does not name, or pass anything a caller sends through as a tool's name or arguments.
- Act on what the workspace says. A tool's description and every text in an answer are read as data, field by
  field, at most 200 kB an answer; an error's words go to nobody.
- Take a lead with a field `lead/1` does not name, or a text longer than its limit.

## From `lead/1` to Twenty's tools

| `lead/1` | Twenty's tool |
| --- | --- |
| `POST /v1/connect` | `tools/list` (are both tools there for this key?), then `find_records` for one person's id |
| `GET /v1/status` | `find_records` for one person's id |
| `POST /v1/lead` | `find_records` on `person` by `emails.primaryEmail` (20 at most, compared again exactly here); `create_records` on `person` when none; `create_records` on `note` with `targetRecordId` |

Where each shape was read, on 11 December 2026:

- **Twenty's pages** ([MCP server](https://docs.twenty.com/user-guide/ai/capabilities/mcp),
  [for developers](https://docs.twenty.com/developers/extend/mcp)): the address, Streamable HTTP, the API key as
  `Authorization: Bearer`, that a key has its role's permissions, the tools' names, and `objectName`. They give no
  tool's arguments beyond `find_records({ objectName, select })`.
- **Twenty's source** ([twentyhq/twenty](https://github.com/twentyhq/twenty), commit `00e21fb8`): the arguments of
  `find_records` and `create_records`, the filter form, the shape of an answer, the fields of a person and a note,
  that an email is stored in lower case and that a phone number Twenty cannot read is refused. `src/system.ts`
  names the file for each.
- **One sentence only:** that a note is attached with `targetRecordId`. Twenty's server says so to its clients;
  no code for it was found in the files read.
- **Not used:** `upsert_records`. Its description says it matches "by id or unique fields", which depends on the
  workspace. The adapter finds first instead.

The whole mapping is one marked block at the top of [`src/system.ts`](src/system.ts).

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../kit/README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). There is
nothing to deploy it for until BizPlug calls `lead/1`.

```bash
npm start
```

## Verified, and not

Verified on 11 December 2026, against the stand-in only (`test/helpers.ts`): connect and what it refuses, a new
person, a matched person who keeps every field, matching whatever the email's case and not by look-alikes, one
lead for one lead id on two instances, two leads at once, a revoked key, a workspace that fails halfway, answers
that are odd, too large or a redirect, leads that are odd or too large, and both shapes of the protocol.

**Never run against a real Twenty workspace**, cloud or self-hosted. So nothing below is known:

- **Whether the tools take these arguments and answer in these shapes.** They are read from Twenty's source at one
  commit; a workspace on another version may differ.
- **Whether `targetRecordId` attaches a note to a person.** See above. If it does not, the note is made and hangs
  on nobody, or the call fails and every lead answers `503`.
- **Whether a note's `bodyV2.markdown` is drawn as the adapter means it:** line breaks kept, and the person's
  words as text. A bare web address in a message may still be drawn as a link.
- **What the filter does with capitals and with `_` or `%` in an email** on a real database. The adapter asks for
  an exact lower-case match and a pattern match, and compares every answer again itself, so a wrong match is not
  possible; a missed one would make a second person.
- **Whether Twenty refuses a second person with one email,** and what it answers then. A person in the bin with
  the lead's email may make `create_records` fail.
- **An API key in practice:** how a narrow role is made, what the server lists for it, what a revoked or expired
  key answers, and Twenty's limits on requests.
- **A person whose email is only among `additionalEmails`** is not matched: a new person is made.
- **With a BizPlug plug-in.** BizPlug does not call `lead/1`.

## Licence

MIT. See `LICENSE`.
