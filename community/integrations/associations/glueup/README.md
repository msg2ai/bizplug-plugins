# Glue Up adapter (`track/1`, DRAFT)

**Status: DRAFT, not deployed or listed.** Built against the [`track/1`](../../kit/contracts/track-1.md) DRAFT
contract and the [kit](../../kit/README.md). Every test runs against a stand-in built from Glue Up's open API v2
document; nothing here has run against a real Glue Up organization yet. See [To verify](#to-verify-with-a-glue-up-api-account).

[Glue Up](https://www.glueup.com) is membership, event and CRM software for chambers of commerce and associations
in 70+ countries, including many chambers in the Gulf and Asia. Its open API v2 is documented at
https://glueup.apidog.io (also linked from Glue Up's help centre: "Glue Up open API v2"). APIs must be enabled on
the organization's Glue Up account.

| Listing | Contract | Answers at | What an organization gets |
| --- | --- | --- | --- |
| [`listing/glueup.json`](listing/glueup.json) | `track/1` | `<ADAPTER_BASE_URL>/glueup` | Its membership directory (active companies, by name), member look-ups by member ID and email, published public events, and enquiries added to a Glue Up list it chooses |

## Try it

```bash
cd community/integrations/associations/glueup
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Glue Up, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Glue Up, on your machine (needs API keys)
```

## Connecting an organization

| Field | | |
| --- | --- | --- |
| `public_key` | required | The Glue Up API account's public key (`k`). |
| `private_key` | required | Its private key. Every call is signed with it (`a` header: HMAC-SHA256 of method + public key + `1.0` + timestamp, hex). It never leaves the sealed connection token. |
| `organization_id` | required | The organization's number, sent as `requestOrganizationId`. |
| `organization_name` | required | The name the plug-in shows: Glue Up's API has no call that answers it. |
| `region` | optional | `global` (default, `api-services.glueup.com`), `cn` (`api-services.glueup.cn`) or `ru` (`api.glueup.ru`). |
| `enquiry_list_id` | optional | A Glue Up subscriber list enquiries are added to. Empty: the plug-in takes no requests. |

Connect reads the company directory once, which proves the keys, the organization and the server together.

## What each call does

| track/1 | Glue Up | Notes |
| --- | --- | --- |
| `GET /v1/organization` | | No levels: Glue Up's API gives no membership types with dues. `enquiry` only when a list is set. |
| `GET /v1/directory` | `POST /membershipDirectory/corporateMemberships/basic` | Active company memberships, names only, ids opaque. No categories: the basic list has none. At most 500. |
| `GET /v1/events` | `POST /event/list` (`published` and `openToPublic` true) | Not yet ended, soonest first, at most 10. Location: venue name and city. |
| `POST /v1/lookup` | `GET /membershipDirectory/member/{memberId}` | Member ID and the email on record. Answers `active` and the membership type's title. Every miss is the kit's `NOT_FOUND`. |
| `POST /v1/request` | `PUT /subscription/subscribeList` | The person is added to the enquiry list with topic and message as a note. One request id makes one. |
| `GET /v1/request/{id}` | | Always `received`: Glue Up's API cannot read the follow-up. |
| `DELETE /v1/request/{id}` | | `409 unavailable`: the person writes to the organization. |

Membership applications are made on the organization's own Glue Up forms: the API reads application forms but
takes no application.

## Conformance

`kit/bin/conform.ts --contract track/1 --write` against `npm run demo -- --keep` passes all 19 checks, with one
warning: withdrawing answers `409 unavailable` (allowed by §6.2).

## To verify with a Glue Up API account

1. That the directory list holds only what the organization's membership directory settings show.
2. What the by-ID call answers for a member who is not in the directory, or whose membership lapsed (taken as a
   404 or 400, and `active` when found).
3. The format of `startDateTime` (taken as epoch milliseconds or an ISO string) and whether a published public
   event can be closed to registration (`registration_open` is `true` for all).
4. Whether subscribing an email that is already a contact changes that contact's name or phone. If it does, the
   adapter must stop sending them for known contacts (track/1 §2.5: a request never overwrites).
5. That the `a` signature is accepted with the timestamp in milliseconds, as the document's sample does.
