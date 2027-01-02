# Google Sheets adapter (DRAFT, `track/1`)

**Status: DRAFT, not deployed and not listed.** It has run against the real Google, with one personal account and
made-up members (27 December 2026): see [What is verified](#what-is-verified-and-what-is-not), which also says what is
left to try. The tests run against a stand-in.

Most small organizations keep their members in a spreadsheet, and they will go on doing so. This adapter serves that
spreadsheet to the organization's BizPlug plug-in, as it is:

- a **member directory**: members whose box is ticked, showing only the columns meant for it;
- **membership look-ups**: a member number plus the email on record answers the status, the level and the renewal date;
- **events** ticked as public;
- **requests**: an application, an enquiry or a request for a seat becomes a new row for the organization to work
  through; the person can ask where it stands and withdraw it.

| Listing (draft) | Contract | Answers at | What an organization gets |
| --- | --- | --- | --- |
| [`listing/google-sheets-members.json`](listing/google-sheets-members.json) | [`track/1`](../../kit/contracts/track-1.md) | `<ADAPTER_BASE_URL>/google-sheets-members` | The four parts above, from its own spreadsheet |

Its id is `google-sheets-members`, not `google-sheets`: that id is BizPlug's own Google Sheets tile. It sits next to
[Airtable](../airtable-members/) and uses the same tabs and headings, so a list can move from one to the other.

## Try it

Node 22.18 or later. No install, no Google account, nothing leaves your machine:

```bash
cd community/integrations/associations/google-sheets-members
npm run try         # click through it: a pretend Google sign-in, a spreadsheet you can edit, and BizPlug's side
npm run demo        # the same in the terminal, checked step by step
npm test            # the adapter's tests
npm run dev         # the adapter against the real Google (needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET: Deploy)
```

In `npm run try` there are three spreadsheets to connect: a tidy one, an old list with everything an old list picks
up, and an Arabic one that runs from right to left. Under every answer stands what was read in Google to give it.

## What makes it different

**No keys, no ids, no field names to copy.** The organization presses a button, signs in with Google and picks the
spreadsheet in Google's own file picker. The permission asked for is `drive.file`: that one file, and nothing else in
the Drive.

**The owner sees who will see what, before anything is connected.** The check page draws the spreadsheet's own columns,
each in a colour: anyone can see it, only used to answer a member, never read. Below that: how many members can ask,
who is in the directory, and what to put right, with row numbers ("The same member number more than once: 1001 is in
rows 2 and 4").

**It does not need a tidy spreadsheet.** Usual headings are recognized in English and Arabic, and any other can be
picked on the page. "Paid up" or "Honorary" can be given a meaning there too. A missing part (the directory's box, an
Events or a Requests tab) is added with one press, never over anything that is there. An organization with no list yet
gets a ready-made spreadsheet in its own Drive, with a note on every column.

**People go on editing.** They sort, drag columns, insert rows and rename tabs, also while a question is being
answered. A tab is known by its id and a column by its heading, and every reading of cells brings the headings of the
same moment with it. When something moved in between, that reading is thrown away and made again. A column that is gone
is named in the error; none is ever replaced by a guess.

## The spreadsheet

Headings are in row 1, one row per member below it. The order does not matter, nor do capitals, spaces and
punctuation. Columns that are not listed here are never read.

**Members** (required; any name when it is the only tab, or the only one with a member number and an email)

| Heading | Holds | Used for |
| --- | --- | --- |
| `Member number` | text or number | The look-up's reference. Required. Never shown. |
| `Email` | one email address | The look-up's verifier. Required. Never shown. |
| `Status` | a word | `Active`/`Current`, `Lapsed`/`Expired`, `Pending`, `Pending renewal`, `Pending upgrade`, `Suspended`, or your own words, explained at connect. Without this column a membership is active until its renewal date. |
| `Level` | text | Told in a look-up. |
| `Renewal due` | date | Told in a look-up. Required when there is no Status. |
| `List in directory` | **checkbox** | The member's agreement to be listed. Only a ticked box lists anyone: the word "yes" does not. |
| `Company` | text | The listing's name. Without it, or without the box, there is no directory. |
| `Category`, `About`, `Website`, `Public email`, `Public phone` | text | Shown in the directory. |

**Levels** (optional): `Name`, `Description`, `Dues` (a plain number), `Period`, `Open to applications` (checkbox).
**Events** (optional): `Name`, `Starts`, `Ends`, `Location`, `Public` (checkbox), `Registration open` (checkbox).
**Requests** (optional; the only tab BizPlug writes to): `Request ID`, `Status`, `Kind`, `Received`, `Name`, `Email`,
`Phone`, `Level`, `Topic`, `Message`, `Reference`. What has no column of its own is added to the message.

Other usual headings ("Membership no.", "Expiry date", "رقم العضوية") are recognized for the first five columns only.
A column that would be shown to anyone is used under its own heading, or when the owner picked it, and never by
resemblance: a column called "Phone" may be a private number.

The `Status` of a request is the organization's to change: `Received`, `Approved`, `Declined`, `Closed` and
`Withdrawn` are told as they are, and any other word (`In review`) as "under review". A deleted row is a closed request.

## Privacy (track/1 §2)

- **One file.** `drive.file` opens the spreadsheet that was picked. The adapter cannot list or open anything else.
- **Directory.** Only the box, the status or renewal date, and the published columns are read for it. The member
  number, the email and every other column are not even asked for. A listing's id is a keyed hash, not the member number.
- **Look-up.** A wrong email, an unknown number, a number that is there twice and too many tries (five for one number
  in the kit's time window) give the same answer, byte for byte. Except for the last, Google is asked the same
  questions either way, so how long it takes says nothing either. Emails are compared in constant time.
- **Requests** say nothing about the record: the Members tab is not read for them.
- **Text stays text.** What a person typed is written as a literal string, so `=IMPORTXML(...)` is never a formula.
- **Little is kept.** What was read stays at most five minutes in memory. The sign-in is sealed inside the connection
  token BizPlug holds; Google's hourly access token is sealed in the store. The check page has no script, loads
  nothing from elsewhere, and shows no private cell.

## How Google Sheets maps to the contract

| track/1 | Google |
| --- | --- |
| connect (redirect) | OAuth 2.0 with PKCE, `trigger_onepick=true` (the file picker inside the sign-in), then the check page |
| `GET /v1/status` | the tabs and their headings, always read anew, and whether the file is in the trash (Drive API, `files.get`) |
| `GET /v1/organization`, `/events` | `values:batchGet` of the Levels and Events columns; five minutes in memory |
| `GET /v1/directory` | `values:batchGet` of the published columns, the box and the status; five minutes in memory; at most 1,000 listings (50 pages of 20) |
| `POST /v1/lookup` | the Member number column, then the headings and five cells of one row; never kept |
| `POST /v1/request` | the Request ID column (was it written already?), then one `appendCells` |
| `GET /v1/request/{id}` | the Request ID and Status columns |
| `DELETE /v1/request/{id}` | one `updateCells` of that row's Status, and in the same call whose row it was |

Errors: a sign-in that was withdrawn is `401` (connect again); Google's `429` is `503` with `Retry-After`; a missing
column or tab is `503` and names it; a tab the person may not edit is said so. A spreadsheet in the trash is `503` and
says so: Google goes on reading and writing it for up to 30 days, so look-ups would still be answered and requests would
land where nobody looks.

## What is verified, and what is not

**Read in Google's official documentation** (December 2026): the web-server OAuth flow with PKCE, `iss` in the callback
and `invalid_grant`; the picker inside the sign-in (`trigger_onepick`, `mimetypes`, `picked_file_ids`); the `drive.file`
scope ("Recommended, Non-sensitive"); `spreadsheets.get`, `values:batchGet` (`UNFORMATTED_VALUE`, `SERIAL_NUMBER`, the
order of ranges), `batchUpdate` (applied as a whole or not at all, `appendCells`, `updateCells`, `insertDimension`,
`addSheet`, `includeSpreadsheetInResponse`); field masks; the limits (300 requests a minute per project, 60 per user).

**Run against the real Google** (27 December 2026; a personal account, an app in "Testing", made-up members):

- The picker inside the sign-in works for a web client too, though it is described for desktop and mobile apps. The
  picked file opens at once. Closing the picker comes back as `access_denied`, and nothing is connected.
- An old list with other headings and a running "No." column: the right columns found, the running number not taken for
  the member number. "Add it for me" for every part, and the ready-made spreadsheet with its notes, boxes, lists and
  colours.
- `00042` keeps its zeros, dates come out right however the owner typed them (`30 June 2027`), and event times carry the
  spreadsheet's time zone.
- 20 look-ups in a row while five columns were dragged, the rows sorted and the tab renamed: 20 right answers, five of
  them after reading again.
- The same `request_id` again, and again after a restart: one row. `=1+1` and `=IMPORTXML(...)` stayed text. A request
  withdrawn. An application with its level and a seat with its event.
- After 64 readings in a few seconds Google answered `429`, and the adapter `503`; the directory went on from memory.
- An API that is not enabled answers `403` with `SERVICE_DISABLED`, as documented.
- A spreadsheet in the trash is answered by the Sheets API as if nothing had happened. That was found here, and is why
  the Drive API is asked too.
- One reading took Google 0.3 to 1 second, a look-up 0.6 to 2 seconds in all.

**Not tried on the real one yet:** a spreadsheet the person may only view, a protected Requests tab (its owner may always
write), a spreadsheet deleted for good, the app removed in the Google account, a shared drive, and what a Google
Workspace admin's app rules answer.

**Tested against a stand-in** (`test/google.ts`). It answers in the documented shapes, applies field masks,
knows only the files that were picked and refuses what Google refuses. It is not Google. One of the tests asks hundreds
of questions while the spreadsheet is dragged, sorted and renamed between any two calls (`test/storm.test.ts`).

## Verify against a real account

1. A Google Cloud project as in [Deploy](#deploy), with `http://localhost:8787/oauth/callback` as a redirect URI, and
   your own address as a test user. Then `npm run dev` with `ADAPTER_BASE_URL=http://localhost:8787`.
2. Connect a copy of a real member list. Is only that file asked for? Does the check page say what the list says?
3. "Add it for me" for every part, and the ready-made spreadsheet: checkboxes, notes, drop-down lists, colours.
4. A member number typed as `00042`, as a number and as text; a date typed in the owner's own format.
5. Sort the list and drag a column while asking for the directory again and again.
6. The same `request_id` twice, with a restart in between: one row. A message that starts with `=`: text.
7. A view-only spreadsheet, a protected Requests tab (signed in as somebody who is not the owner), a spreadsheet in the
   trash and one deleted for good, access removed in the Google account.
8. More than 60 calls a minute: `503` with a time to wait.

## Limits

- A spreadsheet that was changed shows the change within five minutes. While a column is missing, it is looked at again
  every 15 seconds.
- Every look-up reads the whole Member number column. Lists of some tens of thousands of rows are fine for Google; how
  long they take is to be measured.
- 60 calls a minute for the Google account that connected: a very busy plug-in will be told to wait.
- If somebody drags the Status column at the very moment a person withdraws, the mark can land in the wrong column of
  that request's row. When the rows were sorted at that moment, the other row gets its Status back; only a row
  somebody typed in by hand, without a Request ID, would have to be given its Status again.
- One currency for all dues. Nothing is paid through BizPlug.
- No sign when the organization decides: the person hears it when they ask.

**To end it:** press Disconnect in BizPlug, which forgets the sign-in. To withdraw the permission at Google too, remove the
app at https://myaccount.google.com/connections. The spreadsheet stays as it is.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | required | An OAuth client of the type Web application. In the shared server the adapter is skipped, with a log line, when they are missing. |
| `GOOGLE_AUTHORIZE_URL`, `GOOGLE_TOKEN_URL`, `GOOGLE_SHEETS_API`, `GOOGLE_DRIVE_API` | optional | Google's own addresses by default. For a stand-in; https only outside this machine. |

In a [Google Cloud project](https://console.cloud.google.com/):

1. Enable the **Google Sheets API**, the **Google Picker API** and the **Google Drive API** (it only tells whether the
   spreadsheet is in the trash). A new one takes up to a few minutes to answer.
2. In the OAuth consent screen, add the scope `https://www.googleapis.com/auth/drive.file` and no other.
3. Make an OAuth client, type **Web application**, with `<ADAPTER_BASE_URL>/google-sheets-members/oauth/callback` as its
   redirect URI (without the id when the adapter runs alone on its own address).
4. **Publish the app** ("In production") before any organization uses it. Google asks for the Branding page to
   be filled in first. While the app is in "Testing", Google ends every sign-in after 7 days, and only the test users
   you name can connect.

Google also ends a sign-in that was not used for six months. With more than one instance, give them the same `STORE_URL`:
the few minutes between the sign-in and the connection are kept there.
