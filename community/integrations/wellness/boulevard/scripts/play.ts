// BizPlug's part against the Boulevard adapter running on your machine (`npm run dev`, which talks to a real
// Boulevard: dashboard.boulevard.io, or a sandbox business with BOULEVARD_HOST=https://sandbox.joinblvd.com). Every
// request is signed with the development key, as BizPlug signs.
//   npm run play -- business_id=... client_id=... client_secret=... [location_id=...] [currency=USD] [booking_url=...]
//                                           connect, location, services, staff, a week of open times, a quote
//   npm run play -- ... service=<id> --book attendee=<your email>   also books the first open time, then cancels it
//   npm run play -- ... --book --keep       books and leaves the appointment in Boulevard
//   npm run play -- token=<a connection token> ...                  uses a connection made earlier
// ADAPTER_URL (default http://127.0.0.1:8787) is where the adapter answers. --book makes a real appointment, and
// Boulevard emails the client: use a sandbox business, and your own address.
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, type Answer } from "../../../kit/src/index.ts";

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.includes("=")).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]));
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--")));
const base = (process.env.ADAPTER_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const bizplug = createCaller({ baseUrl: base, listing: "boulevard", key: loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });

function show(name: string, r: Answer, say: (j: any) => string) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const ok = r.status >= 200 && r.status < 300;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say(r.json) : `${r.status} ${r.text.slice(0, 300)}`}`);
  if (!ok) process.exit(1);
  return r.json;
}

let token = args.token;
if (!token) {
  const fields = Object.fromEntries(["business_id", "client_id", "client_secret", "location_id", "currency", "booking_url"].filter((k) => args[k]).map((k) => [k, args[k]]));
  token = show("connect", await bizplug.call("POST", "/v1/connect", { body: { fields } }), (j) => `"${j.label}"`).connection_token;
}
const loc = show("location", await bizplug.call("GET", "/v1/location", { token }), (j) => `${j.name}, ${j.timezone}, methods ${j.methods.join(", ")}`);
const services = show("services", await bizplug.call("GET", "/v1/services", { token }), (j) => j.services.map((s: { id: string; name: string; methods?: string[] }) => `${s.id} ${s.name} (${s.methods?.join("/") ?? "not online"})`).join("; ")).services;
show("staff", await bizplug.call("GET", "/v1/staff", { token }), (j) => j.staff.map((s: { id: string; name: string }) => `${s.id} ${s.name}`).join("; "));
const service = args.service ?? services.find((s: { bookable_online: boolean }) => s.bookable_online)?.id;
const from = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const staff = args.staff ? `&staff=${encodeURIComponent(args.staff)}` : "";
const slots = show(`availability ${service}`, await bizplug.call("GET", `/v1/availability?service=${encodeURIComponent(service)}&from=${from}&to=${to}${staff}`, { token }), (j) => `${j.slots.length} open times ${from} to ${to}${j.more ? " (more)" : ""}${j.slots[0] ? `, first ${j.slots[0].date} ${j.slots[0].local_time} (${j.timezone})` : ""}`).slots;
if (!slots.length) process.exit(0);
const q = show("quote", await bizplug.call("POST", "/v1/quote", { token, body: { service, start: slots[0].start, ...(args.staff ? { staff: args.staff } : {}) } }), (j) => `${j.state}${j.offer ? `, booked by ${j.offer.offer.booking.methods.join("/")}, price ${JSON.stringify(j.offer.offer.price)}, valid until ${j.offer.offer.valid_until}` : ""}`);
if (flags.has("--book") && q.offer) {
  const method = q.offer.offer.booking.methods[0];
  const attendee = args.attendee ?? "";
  if (method !== "partner_link" && !attendee) {
    console.log("  --book needs attendee=<your own email>: Boulevard writes to the client.");
    process.exit(1);
  }
  const made = show(`appointment (${method})`, await bizplug.call("POST", "/v1/appointment", { token, body: { method, offer: q.offer.signature.jws, ...q.offer.offer.request, ...(method === "partner_link" ? {} : { customer: { name: "BizPlug Test", email: attendee, timezone: loc.timezone } }) } }), (j) => `${j.state}${j.url ? ` ${j.url}` : ""}`);
  if (made.id) {
    show("state", await bizplug.call("GET", `/v1/appointment/${made.id}`, { token }), (j) => `${j.state} ${j.date} ${j.local_time}`);
    if (!flags.has("--keep")) show("cancel", await bizplug.call("DELETE", `/v1/appointment/${made.id}`, { token }), (j) => j.state);
  }
}
console.log(`\nConnection token (for token=...):\n${token}`);
