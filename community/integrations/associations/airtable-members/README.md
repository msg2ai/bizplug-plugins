# Airtable adapter (DRAFT reference for `track/1`)

**Status: DRAFT reference, deployed and listed.** BizPlug's listing check knows [`track/1`](../../kit/contracts/track-1.md), and a business can connect a `track/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), but the plug-in does not read it yet when answering customers: it
keeps using what the organization published. This adapter is deployed and listed, but nothing here has run against a real Airtable base: every test runs against
a stand-in built from Airtable's published Web API documentation. See [Verify against a real
account](#verify-against-a-real-account).

[Airtable](https://www.airtable.com) is a spreadsheet-database many small organizations already use as their member
list. This adapter lets a chamber of commerce, an association, a nonprofit or a startup directory that keeps its
members, membership levels and incoming applications in an Airtable base serve them to its BizPlug plug-in:

- a **member directory** (`find_members`): members who ticked an opt-in box, showing only the directory fields;
- **membership look-ups**: a member's number plus the email on record answers the membership's status, level and
  renewal date, nothing else;
- **requests**: a membership application or an enquiry becomes a new row in the base's Requests table, for the
  organization to review; the person can ask where it stands and withdraw it.

Airtable has no idea of "members": a base is whatever its owner built. So this adapter works by a **field-mapping
convention** (below): default table and field names, any of which the organization can rename at connect. It is the
universal fallback PLATFORMS.md asks for (row "Airtable + Google Sheets", and "Contract gaps: track").

**Industry folder.** `associations/`, next to [Wild Apricot](../wildapricot/), because it serves the same
`track/1` look-up and directory plug-ins (chambers, associations, nonprofits, startup directories). A separate
`directories/` folder would split adapters of one contract and one kind of user for no gain.

| Listing (draft) | Contract | Answers at | What an organization gets |
| --- | --- | --- | --- |
| [`listing/airtable-members.json`](listing/airtable-members.json) | `track/1` | `<ADAPTER_BASE_URL>/airtable-members` | Its opted-in members in the plug-in's directory, membership look-ups, applications and enquiries added to its own base |

Its id is `airtable-members`, not `airtable`: that id is BizPlug's own Airtable tile. BizPlug runs this adapter at
`https://adapters.bizplug.ai/airtable-members`. Its listing is published as `community/integrations/airtable-members.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It
passes the listing check as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/associations/airtable-members
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Airtable, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Airtable, on your machine (needs a token and a base)
```

## What an organization needs

- An Airtable account (any plan: every call used here is listed for all plans) and a base laid out as below.
- A **personal access token** (https://airtable.com/create/tokens) with the scopes `data.records:read`,
  `data.records:write` and `schema.bases:read`, and access to **this base only**. Its owner needs at least editor
  access to the base (Create records needs the "Base editor" role).

## Connecting (`connect.kind: "fields"`)

| Field | | |
| --- | --- | --- |
| `token` | required | The personal access token. Sent only to Airtable, as `Authorization: Bearer`; kept only inside the sealed connection token. |
| `base_id` | required | The base's id, `app` and 14 letters and digits (in the base's address: `airtable.com/appXXXXXXXXXXXXXX/...`). |
| `field_names` | optional | Your own table and field names where they differ from the convention: `key = Name`, one a line (or `;` between them). The tables are `members_table` (name or id, default `Members`), `levels_table` (default `Levels`; not in the base: no levels, so no membership applications, enquiries still) and `requests_table` (default `Requests`; not in the base: no requests are taken, `409`); the fields are the keys below. |
| `organization_name` | optional | Default: the base's name. |
| `website` | optional | The organization's https site, for `/v1/organization`. |
| `currency` | optional | The three-letter currency of the Dues column. Without it no dues are shown: Airtable's currency field has only a symbol, which the adapter does not guess from. |

At connect the adapter calls `GET /v0/meta/bases` (the token must see the base) and `GET
/v0/meta/bases/{baseId}/tables` (the schema), finds every table and field of the convention (names compared without
regard to case), and seals the token, the table ids and the field names it found. Nothing is stored. A field named in
`field_names` that is not in the base is an error (a members table that is not there too); a default field, or a levels or
requests table, that is not there is simply not used.

## The base: the field-mapping convention

**Members** (required). One row per member.

| Key | Default field | Type | Used for |
| --- | --- | --- | --- |
| `number` | `Member number` | text, number, autonumber or formula | The look-up's reference. Required. Never shown. |
| `email` | `Email` | email or text | The look-up's verifier. Required. Never shown. |
| `status` | `Status` | single select or text | Required. `Active`/`Current`, `Lapsed`/`Expired`, `Pending`, `Pending renewal`, `Pending upgrade`, `Suspended`; any other word is answered in snake case. |
| `level` | `Level` | text, single select or a lookup of the level's name | The look-up's level. A linked-record field (it holds record ids) is refused: add a lookup field. |
| `renewal_due` | `Renewal due` | date | The look-up's renewal date. |
| `listed` | `List in directory` | **checkbox** | The member's agreement to be listed. Without this field there is no directory at all. |
| `company` | `Company` | text | The listing's name. Without it, no directory. |
| `category` | `Category` | single or multiple select, text | Shown, searchable, and the directory's categories. |
| `about` | `About` | long text | The listing's description (at most 500 characters, plain text). |
| `website` | `Website` | URL or text | Shown as a link (http or https, a bare host gets https). |
| `public_email` | `Public email` | email | The contact address the member chose to publish. Never the `Email` above. |
| `public_phone` | `Public phone` | phone or text | Shown. |

**Levels** (optional). One row per membership level; its record id is the level's id.

| Key | Default field | Type | Used for |
| --- | --- | --- | --- |
| `level_name` | `Name` | text | Required for the table to be used. |
| `level_description` | `Description` | long text | Shown, plain text. |
| `level_dues` | `Dues` | number or currency | In minor units of the `currency` given at connect, only when exact (never rounded); otherwise `null`. |
| `level_period` | `Period` | text or single select | Shown with the dues, as written (`Yearly`). |
| `level_open` | `Open to applications` | checkbox | Only ticked levels can be applied for. |

**Requests** (optional). The adapter adds one row per application or enquiry, and reads it back for its state.

| Key | Default field | Type | Written |
| --- | --- | --- | --- |
| `request_id` | `Request ID` | text | A mark of BizPlug's request id (22 characters), so a retried request finds its row instead of adding one. Required. |
| `request_kind` | `Kind` | single select or text | `Membership application` or `Enquiry`. Required. |
| `request_status` | `Status` | single select or text | `Received` at first, `Withdrawn` when the person withdraws. Required. The organization changes it as it works. |
| `request_name` | `Name` | text | The person's name. Required. |
| `request_email` | `Email` | email | The person's email. Required. |
| `request_message` | `Message` | long text | What they wrote. Required. |
| `request_topic` | `Topic` | text | |
| `request_phone` | `Phone` | phone | When given. |
| `request_level` | `Level` | text or single select | The level's name, for an application. |
| `request_reference` | `Reference` | text | What the request is about, when given. |

The request's state is read from its `Status`: empty or `Received`/`New` is `received`; `Approved`/`Accepted` is
`approved`; `Declined`/`Rejected` is `declined`; `Withdrawn` is `withdrawn`; `Closed`/`Done`/`Answered` is
`closed`; any other word (`In review`, `In progress`...) is `under_review`. A row the organization deleted is
`closed`. Writes use `typecast: true`, so a select option that is missing is made by Airtable (whether a token may
create one is to verify: add `Received` and `Withdrawn` to the select yourself to be sure).

**Example `field_names`** for a base whose tables and fields are called otherwise:

```
members_table = People
number = Membership ID
email = Billing email
listed = Show on website
company = Business name
request_message = Details
```

Keys: the tables `members_table`, `levels_table`, `requests_table`; the fields `number`, `email`, `status`, `level`, `renewal_due`, `listed`, `company`, `category`, `about`, `website`,
`public_email`, `public_phone`, `level_name`, `level_description`, `level_dues`, `level_period`, `level_open`,
`request_id`, `request_kind`, `request_status`, `request_level`, `request_name`, `request_email`, `request_phone`,
`request_topic`, `request_message`, `request_reference`.

## Privacy (track/1 §2)

- **Directory: opted-in members, directory fields only.** The list call asks Airtable only for `List in directory`,
  `Status`, `Company`, `Category`, `About`, `Website`, `Public email` and `Public phone` (the `fields` parameter), of
  members whose checkbox is ticked and whose Status is Active, Current, Pending renewal or Pending upgrade (a
  `filterByFormula`, checked again by the adapter). A member's email, number, notes, address or anything else in the
  base never leaves Airtable for the directory. A listing's id is a keyed hash of the record id, never the member
  number.
- **Look-up: status-level only.** State, level and renewal date. An unknown number, a wrong email, two members with
  the same number and too many tries (the kit's limits, counted before Airtable is asked) all answer the same
  `{ "found": false, ... }`. The email is compared in constant time.
- **Requests say nothing about the record.** A request is a new row in Requests; the Members table is not read nor
  written for it, so its answer and its status are the same whether or not the person is a member.
- **Formulas.** A value put in a `filterByFormula` (a member number, a request mark) is refused when it holds a quote,
  a backslash or a control character, never escaped: Airtable documents no escape rule for formula strings. track/1's
  reference rule already excludes them. Field names with `{` or `}` are refused at connect.

## How Airtable maps to the contract

| track/1 | Airtable Web API |
| --- | --- |
| `POST /v1/connect` | `GET /v0/meta/bases` (the base among those the token sees, and its name), `GET /v0/meta/bases/{baseId}/tables` (the convention resolved) |
| `GET /v1/status` | the Levels table read (or one Members row), so a revoked token shows as `401` |
| `GET /v1/organization` | `POST /v0/{baseId}/{levelsTable}/listRecords`; name, website and currency as connected; `timezone` `null`; `events: false` |
| `GET /v1/directory` | `POST /v0/{baseId}/{membersTable}/listRecords` with `filterByFormula`, `fields`, `pageSize: 100`, `offset`; at most 5 pages (500 listed members); 10 minutes in memory |
| `POST /v1/lookup` | `listRecords` with `filterByFormula: TRIM(({Member number}&""))="<reference>"`, `maxRecords: 2`, the look-up fields only |
| `POST /v1/request` | `listRecords` on Requests by `{Request ID}` (a lost answer found), else `POST /v0/{baseId}/{requestsTable}` with `{ fields, typecast: true }` |
| `GET /v1/request/{id}` | `GET /v0/{baseId}/{requestsTable}/{recordId}`; the row must carry this request's mark (Airtable falls back to a base-wide search for an id not in the table) |
| `DELETE /v1/request/{id}` | `PATCH /v0/{baseId}/{requestsTable}/{recordId}` with `Status: Withdrawn`, while the request is received or under review; decided: `409` |

The list call uses the documented `POST .../listRecords` form, with its parameters in the body, so no formula or
field list has to fit in a URL. Errors: `401` is `unauthorized` (connect again); `429` (5 requests a second per base,
then 30 seconds) is `503` with `Retry-After: 30`; another `4xx` (`{ "error": { "type", "message" } }`) is `503` on a
read and `400` on a write Airtable refused (`422`); `5xx` and timeouts `503`.

## What is verified, and what is not

**Read in Airtable's official docs** (December 2026): personal access tokens as `Authorization: Bearer`; List bases
(`GET /v0/meta/bases`, `bases[]` with `id`, `name`, `permissionLevel`, `offset`), Get base schema (`tables[]` with
`id`, `name`, `primaryFieldId`, `fields[]` with `id`, `name`, `type`, `options`; scope `schema.bases:read`); List
records (`pageSize` at most 100, `maxRecords`, `offset`, `filterByFormula`, `fields`, the `POST .../listRecords` form,
empty cells left out of `fields`); Get record (and its fallback to a base-wide search); Create records (single
`fields` form, `typecast`); Update record (`PATCH` changes only the fields sent); the error shape and types
(`INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND`, `NOT_FOUND`, `RATE_LIMIT_REACHED`...); rate limits (5 a second per base, 50
per token, 30 seconds after a 429); the field model (select read as the option's name, checkbox `true`, date
`YYYY-MM-DD`, lookups as arrays, currency a number with a symbol and a precision).

**Not documented, assumed and marked:**

- The escape rule for strings in formulas (community answers only): the adapter refuses risky values instead.
- The exact `401` body (`AUTHENTICATION_REQUIRED` in the stand-in) and the answer for a base the token was not given
  (`403 INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND` in the stand-in) or a table that does not exist.
- The `404` body for an unknown record (the docs show one 404 with `error` as a plain string).
- Whether `typecast: true` creates a missing select option for a token whose owner is an editor, not a creator.
- The `422` type for an unknown field name (`UNKNOWN_FIELD_NAME` in the stand-in).

**Built and tested here against a stand-in only** (`test/helpers.ts`): it answers in the documented shapes,
evaluates the few formula functions the adapter writes (`AND`, `OR`, `LOWER`, `TRIM`, `&`, `=`), and refuses what
Airtable refuses; it is not Airtable.

## Verify against a real account

1. Make a free Airtable account, a base with the three tables of the convention (a few members, one ticked opt-in,
   two levels, one open), and a personal access token with the three scopes and only that base.
2. `npm run dev`, then connect with `node ../../kit/bin/play.ts` (or `conform.ts --field token=... --field
   base_id=...`); check the label and that a wrong token, a wrong base and a missing `Member number` field are refused.
3. `GET /v1/directory`: only ticked, active members, only the directory fields. In the network log (or Airtable's
   API usage), check that `fields` limited the answer.
4. `POST /v1/lookup` with a number stored as text, as a number and as an autonumber: the `&""` comparison must match
   each; a wrong email answers the same not-found as an unknown number.
5. `POST /v1/request` twice with the same `request_id`: one row. Then delete the adapter's memory (restart without a
   shared store) and send it again: still one row (found by `Request ID`).
6. Change the row's Status to `In review`, `Approved`: `GET /v1/request/{id}` follows; `DELETE` on an approved one is
   `409`.
7. A Status select without a `Withdrawn` option: does `typecast` add it for an editor's token?
8. The `401`, `403`, `404` and `422` bodies, and a burst of more than 5 calls a second (the `429`).
9. A member with a `{` in a field name, a member number with a quote: refused, nothing sent.

## Limits

- At most 500 listed members in the directory (5 pages of 100, within BizPlug's 8 seconds and Airtable's 5 calls a
  second per base). More are not shown.
- No events (`events: false`), no time zone, no payment of dues.
- Field names live in the connection: renaming a field in Airtable breaks the formulas until the organization
  connects again (or names it in `field_names`).
- One currency for dues, given at connect.
- No webhooks: the organization's decision reaches the person when BizPlug reads the request's state.
- A token that can read other tables of the base could read them; the adapter asks only for the convention's fields,
  but scope the token to this base, and keep private data the adapter does not need out of it if you can.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `AIRTABLE_API_BASE` | default `https://api.airtable.com` | Airtable's Web API. Every organization's token is sent here: https only. |

`node src/server.ts` runs it; in the folder's shared server it would answer under `<ADAPTER_BASE_URL>/airtable-members`.
