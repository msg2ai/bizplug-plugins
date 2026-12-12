# bizplug-direct-api

An adapter that serves a host's homes, open nights and prices from the host's **own booking system** to their
[BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks BizPlug's
[`stay/1`](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) contract on one side and, on
the other, a booking system that offers the four calls below on an address the host gives when connecting.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept, and nothing is written to the
host's system.

## The booking system's side

| Call | Used for |
| --- | --- |
| `GET {api_base}/listings?apikey=` | The homes: id (`sourceId`), name, guests it sleeps, bedrooms, bathrooms, summary, photos, the home's page (`directBookingUrl`), minimum stay, pets |
| `GET {api_base}/rates?apikey=&propertyid=&mindate=&maxdate=` | Each night's base price and minimum stay |
| `GET {api_base}/quote?apikey=&propertyid=&check_in=&check_out=` | The total the website charges for a stay, with its discount, cleaning fee and taxes |
| `GET {api_base}/ecbo/{propertyId}` | The reserved stays, as iCalendar (end date not included) |

The exact fields and error codes are in `src/client.ts`.

## What it answers BizPlug

| Call | Answered from |
| --- | --- |
| `GET /v1/units` | The listings call, read again every 10 minutes |
| `GET /v1/calendar` | The rates for each night's price and minimum stay; the reserved-dates feed for which nights are taken |
| `POST /v1/quote` | The quote call's total, signed as it is. Its parts go into the offer only when rent and parts make the total exactly |
| `POST /v1/book` | `partner_link` only: the guest books and pays on the host's website, on the home's page with the dates and guests filled in (WP Booking System parameters `wpbs-selection-start`, `wpbs-selection-end`, and `guests`) |

A stay is signed **unavailable** when the group is larger than the home sleeps (`too_many_guests`), a night is in
the reserved-dates feed (`dates_unavailable`), or the quote call refuses it under the booking rules
(`below_minimum_stay`, else `booking_rules`). It is **unknown** when the quote call does not accept the dates for
another reason, answers for another stay or currency, or gives a total that cannot be passed on exactly.

At most eight calls reach a booking system at once from one process, and a read that failed quickly (a 5xx, a
dropped connection) is asked once more while BizPlug is still waiting.

## Connecting

The host fills in, in BizPlug's portal: the API address (`api_base`, https), the API key, optionally the currency
(default USD) and the ids of the homes to offer (BizPlug offers at most 50; empty: every active home with a guest
count). All of it is sealed in the connection token BizPlug holds and kept nowhere else.

## Try it

Node 22.18 or later. Everything below runs on made-up homes and prices:

```bash
npm run demo     # connects, lists the homes, reads a calendar, quotes, books
npm test
```

## Settings

Only the kit's variables (its README: Deploy). Nothing about a host is configured here.
