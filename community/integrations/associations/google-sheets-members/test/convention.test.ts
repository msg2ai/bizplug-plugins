/** Which column is which, and what a cell means: headings, dates, status words. No Google here. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { column, dateOf, headingKey, momentOf, serialNow, textOf, websiteOf } from "../src/cells.ts";
import { FIELDS, KEYS, fieldOf, membershipState, pack, requestState, resolve, unknownWord, unpack, type Tab } from "../src/convention.ts";
import { at, day, serial } from "./google.ts";

const tab = (id: number, title: string, ...headings: string[]): Tab => ({ id, title, headings });
const MEMBERS = tab(1, "Members", "Company", "Member number", "Email", "Status", "Level", "Renewal due", "List in directory", "Category", "About", "Website", "Public email", "Public phone", "Home address");

test("headings are compared without regard to case, spaces and punctuation, in any script", () => {
  assert.equal(headingKey("  Member   Number: "), headingKey("member number"));
  assert.equal(headingKey("E-mail*"), "e mail");
  assert.equal(headingKey("رقم العضوية"), "رقم العضوية");
  assert.notEqual(headingKey("Public email"), headingKey("Email"));
});

test("columns are named as a spreadsheet names them", () => {
  assert.deepEqual([0, 25, 26, 51, 52, 701, 702].map(column), ["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]);
});

test("resolve: the convention's own headings, wherever they stand", () => {
  const r = resolve([MEMBERS], {});
  assert.deepEqual(r.map.tabs, { members: 1 });
  assert.equal(r.map.heads.number, "Member number");
  assert.equal(r.map.heads.public_email, "Public email");
  assert.equal(r.map.heads.level_name, undefined, "no Levels tab");
  assert.deepEqual(r.problems, []);
});

test("resolve: usual names for the private columns are recognised; a column that would be published never is", () => {
  const r = resolve([tab(4, "Membership list", "Membership no.", "E-mail address", "Membership status", "Expiry date", "Opted in", "Business name", "Phone")], {});
  assert.deepEqual(r.map.tabs, { members: 4 });
  assert.equal(r.map.heads.number, "Membership no.");
  assert.equal(r.map.heads.email, "E-mail address");
  assert.equal(r.map.heads.status, "Membership status");
  assert.equal(r.map.heads.renewal_due, "Expiry date");
  // "Phone" may be a private number and "Opted in" may be about a newsletter: the organization says so itself.
  for (const key of ["listed", "company", "public_phone"] as const) assert.equal(r.map.heads[key], undefined, key);
  // Every published column is of that kind: none has another name it is recognised by.
  for (const { key } of FIELDS) if (fieldOf(key).published) assert.equal(fieldOf(key).also, undefined, key);
});

test("resolve: a list kept in Arabic, its private columns under their usual names", () => {
  const r = resolve([tab(4, "الأعضاء", "رقم العضوية", "البريد الإلكتروني", "حالة العضوية", "تاريخ الانتهاء", "الاسم", "الهاتف")], {});
  assert.deepEqual(r.problems, []);
  assert.deepEqual([r.map.heads.number, r.map.heads.email, r.map.heads.status, r.map.heads.renewal_due], ["رقم العضوية", "البريد الإلكتروني", "حالة العضوية", "تاريخ الانتهاء"]);
  assert.equal(r.map.heads.company, undefined, "a name is published: the organization says which column it is");
  assert.equal(membershipState("ساري", {}), "active");
  assert.equal(membershipState("منتهية", {}), "lapsed");
  assert.equal(unknownWord("معلق", {}), true, "suspended or waiting: the organization says which");
});

test("resolve: a spreadsheet with one tab has its members there, whatever the tab and its columns are called", () => {
  const one = resolve([tab(9, "Blad1", "Nr", "Mail")], {});
  assert.equal(one.map.tabs.members, 9);
  assert.match(one.problems[0], /"Blad1" tab needs columns for Member number, Email/);
  const two = resolve([tab(9, "Blad1", "Nr", "Mail"), tab(10, "Blad2", "Nr", "Mail")], {});
  assert.equal(two.map.tabs.members, undefined);
  assert.match(two.problems[0], /Pick the tab your members are in/);
  assert.equal(two.off.directory, "Needs the tab your members are in.");
  assert.equal(resolve([tab(9, "Events", "Name", "Starts", "Public")], {}).map.tabs.members, undefined, "a tab that is something else is not the members");
});

test("resolve: the organization's own choices win, and a choice that is not there is a problem", () => {
  const own = tab(4, "Leden", "Nr", "Mail", "Status", "Tonen", "Bedrijf");
  const r = resolve([own], { tabs: { members: 4 }, heads: { number: "Nr", email: "Mail", listed: "Tonen", company: "Bedrijf" } });
  assert.deepEqual(r.problems, []);
  assert.equal(r.map.heads.company, "Bedrijf");
  assert.equal(r.map.heads.status, "Status");
  assert.match(resolve([own], { tabs: { members: 4 }, heads: { number: "Lidnummer" } }).problems[0], /Lidnummer/);
  // "-" is a column the organization does not want used, though its heading is the convention's.
  assert.equal(resolve([MEMBERS], { heads: { website: "-" } }).map.heads.website, undefined);
});

test("resolve: the email a look-up is checked with can never be the one that is published", () => {
  const r = resolve([MEMBERS], { heads: { public_email: "Email" } });
  assert.equal(r.map.heads.public_email, undefined);
  assert.match(r.problems.join(" "), /never shown/);
  assert.match(resolve([MEMBERS], { heads: { about: "Member number" } }).problems.join(" "), /never shown/);
});

test("resolve: what is missing is said once, by name; two columns with one heading are not guessed between", () => {
  assert.match(resolve([tab(1, "Members", "Email", "Status")], {}).problems.join(" "), /Member number/);
  assert.match(resolve([tab(2, "Budget", "Item", "Cost"), tab(3, "Ideas", "Idea")], {}).problems.join(" "), /Members/);
  const twice = resolve([tab(1, "Members", "Member number", "Email", "Email", "Status")], {});
  assert.match(twice.problems.join(" "), /two columns .*Email/i);
  // A status, or the date a membership runs until: one of the two is needed.
  assert.match(resolve([tab(1, "Members", "Member number", "Email")], {}).problems.join(" "), /Status/);
  assert.deepEqual(resolve([tab(1, "Members", "Member number", "Email", "Renewal due")], {}).problems, []);
});

test("resolve: a directory needs the opt-in and a name, requests every column a request needs, events their opt-in", () => {
  const no = resolve([tab(1, "Members", "Member number", "Email", "Status", "Company", "Website")], {});
  assert.equal(no.map.heads.company, undefined, "without the opt-in nothing of the directory is kept");
  assert.equal(no.map.heads.website, undefined);
  const requests = tab(3, "Requests", "Request ID", "Kind", "Status", "Name", "Email");
  assert.equal(resolve([MEMBERS, requests], {}).map.tabs.requests, undefined, "no Message column");
  const full = tab(3, "Requests", "Request ID", "Kind", "Status", "Name", "Email", "Message");
  assert.equal(resolve([MEMBERS, full], {}).map.tabs.requests, 3);
  assert.equal(resolve([MEMBERS, tab(5, "Events", "Name", "Starts")], {}).map.tabs.events, undefined, "no Public column");
  assert.equal(resolve([MEMBERS, tab(5, "Events", "Name", "Starts", "Public")], {}).map.tabs.events, 5);
});

test("the mapping packs small enough for a token, and unpacks as it was", () => {
  const { map } = resolve([MEMBERS, tab(5, "Events", "Name", "Starts", "Public")], { heads: { about: "Category" } });
  const packed = pack(map);
  assert.deepEqual(unpack(packed), map);
  assert.ok(JSON.stringify(packed).length < 160, JSON.stringify(packed));
  // The order of the fields is what a token relies on: new ones go at the end.
  assert.deepEqual(KEYS.slice(0, 5), ["number", "email", "status", "level", "renewal_due"]);
});

test("a date cell is a serial number: read as a date, or as a time in the spreadsheet's zone", () => {
  assert.equal(dateOf(serial("2027-06-30")), "2027-06-30");
  assert.equal(dateOf(serial("2027-06-30", "18:00")), "2027-06-30");
  assert.equal(dateOf("2027-06-30"), "2027-06-30");
  // Written as text: only the one form that cannot be read two ways.
  for (const v of ["30/06/2027", "06/07/2027", "June 2027", "2027-13-40", "", 1200, 1e9, true, null]) assert.equal(dateOf(v), undefined, String(v));
  assert.equal(momentOf(serial("2027-03-10", "07:30"), "Asia/Qatar"), "2027-03-10T07:30:00+03:00");
  assert.equal(momentOf(serial("2027-03-10"), "Asia/Qatar"), "2027-03-10");
  assert.equal(momentOf("2027-03-10 07:30", "Europe/London"), "2027-03-10T07:30:00+00:00");
  assert.equal(momentOf(serial("2027-07-10", "19:00"), "America/New_York"), "2027-07-10T19:00:00-04:00");
  assert.equal(momentOf("next Friday", "Asia/Qatar"), undefined);
  assert.equal(momentOf(serial("2027-03-10", "07:30"), "Not/AZone"), "2027-03-10", "without a zone the time would be a guess; the date is not");
  // And back: the moment a request arrives, as the serial number the sheet will show as a date.
  assert.equal(dateOf(serialNow(Date.parse("2027-03-01T22:30:00Z"), "Asia/Qatar")), "2027-03-02");
  assert.equal((day("2027-06-30") as { shown: string }).shown, "30/06/2027");
  assert.equal((at("2027-06-30", "18:00") as { v: number }).v % 1, 0.75);
});

test("a cell as text: numbers as they are, an error or a tick as nothing", () => {
  assert.equal(textOf("  Acme   <b>Trading</b> ", 40), "Acme Trading");
  assert.equal(textOf(97444002200, 40), "97444002200");
  for (const v of ["#N/A", "#REF!", "#ERROR!", true, null, undefined]) assert.equal(textOf(v, 40), "");
  assert.equal(websiteOf("acme.example"), "https://acme.example/");
  assert.equal(websiteOf("javascript:alert(1)"), "");
  assert.equal(websiteOf("https://user:pw@acme.example"), "");
});

test("status words: the usual ones, the organization's own, and a word nobody explained", () => {
  assert.equal(membershipState("Current", {}), "active");
  assert.equal(membershipState("EXPIRED", {}), "lapsed");
  assert.equal(membershipState("Pending renewal", {}), "pending_renewal");
  assert.equal(membershipState("معلق", { "معلق": "active" }), "active");
  assert.equal(membershipState("Paid up", { "paid up": "active" }), "active");
  // Not explained: its own word when the contract can carry it, else none. Never active.
  assert.equal(membershipState("Life member", {}), "life_member");
  assert.equal(membershipState("معلق", {}), "none");
  assert.equal(membershipState("", {}), "none");
  assert.deepEqual(["", "New", "In review", "Approved", "Rejected", "Withdrawn", "Done"].map(requestState), ["received", "received", "under_review", "approved", "declined", "withdrawn", "closed"]);
});
