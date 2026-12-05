// BizPlug's part against the Zoho Bookings adapter running on your machine (`npm run dev`, which talks to the real
// Zoho in the data centre you name). Every request is signed with the development key, as BizPlug signs.
//   npm run play -- data_centre=eu client_id=1000... client_secret=... refresh_token=1000...   connect, location,
//                                                       services, staff, a week of open times, a quote
//   npm run play -- ... grant_code=1000...              connect with a Self Client grant code in place of the refresh token
//   npm run play -- ... service=<id> --book customer=<your email>   also books the first open time, then cancels it
//   npm run play -- ... --book --keep customer=...      books and leaves the appointment in Zoho Bookings
//   npm run play -- token=<a connection token> ...      uses a connection made earlier
// ADAPTER_URL (default http://127.0.0.1:8787) is where the adapter answers. --book makes a real appointment: Zoho
// emails the customer, so book with your own address. Every open-times call counts against Zoho's daily API limit
// (250 a user on the Free plan).
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, type Answer } from "../../../kit/src/index.ts";

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.includes("=")).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]));
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--")));
const base = (process.env.ADAPTER_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const bizplug = createCaller({ baseUrl: base, listing: "zoho-bookings", key: loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });

function show(name: string, r: Answer, say: (j: any) => string) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const ok = r.status >= 200 && r.status < 300;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say(r.json) : `${r.status} ${r.text.slice(0, 300)}`}`);
  if (!ok) process.exit(1);
  return r.json;
}

let token = args.token;
if (!token) {
  const fields = Object.fromEntries(["data_centre", "client_id", "client_secret", "refresh_token", "grant_code", "workspace", "services", "time_zone"].filter((k) => args[k]).map((k) => [k, args[k]]));
  token = show("connect", await bizplug.call("POST", "/v1/connect", { body: { fields } }), (j) => `"${j.label}"`).connection_token;
}
const loc = show("location", await bizplug.call("GET", "/v1/location", { token }), (j) => `${j.name}, ${j.timezone}, methods ${j.methods.join(", ")}`);
const services = show("services", await bizplug.call("GET", "/v1/services", { token }), (j) => j.services.map((s: { id: string; name: string; methods?: string[] }) => `${s.id} ${s.name} (${s.methods?.join("/") ?? "not online"})`).join("; ")).services;
show("staff", await bizplug.call("GET", "/v1/staff", { token }), (j) => j.staff.map((p: { id: string; name: string }) => `${p.id} ${p.name}`).join("; "));
const service = args.service ?? services.find((s: { bookable_online: boolean }) => s.bookable_online)?.id;
const from = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const staffQ = args.staff ? `&staff=${encodeURIComponent(args.staff)}` : "";
const slots = show(`availability ${service}`, await bizplug.call("GET", `/v1/availability?service=${service}&from=${from}&to=${to}${staffQ}`, { token }), (j) => `${j.slots.length} open times ${from} to ${to}${j.slots[0] ? `, first ${j.slots[0].date} ${j.slots[0].local_time} (${j.timezone})` : ""}${j.more ? ", more" : ""}`).slots;
if (!slots.length) process.exit(0);
const q = show("quote", await bizplug.call("POST", "/v1/quote", { token, body: { service, start: slots[0].start, ...(args.staff ? { staff: args.staff } : {}) } }), (j) => `${j.state}${j.offer ? `, valid until ${j.offer.offer.valid_until}` : ""}`);
if (flags.has("--book") && q.offer) {
  if (!args.customer) {
    console.log("  --book needs customer=<your own email>: Zoho writes to the customer.");
    process.exit(1);
  }
  const made = show("appointment", await bizplug.call("POST", "/v1/appointment", { token, body: { method: "instant", offer: q.offer.signature.jws, ...q.offer.offer.request, customer: { name: "BizPlug test", email: args.customer, timezone: loc.timezone } } }), (j) => `${j.state} ${j.start}`);
  show("state", await bizplug.call("GET", `/v1/appointment/${made.id}`, { token }), (j) => `${j.state} ${j.date} ${j.local_time}`);
  if (!flags.has("--keep")) show("cancel", await bizplug.call("DELETE", `/v1/appointment/${made.id}`, { token }), (j) => j.state);
}
console.log(`\nConnection token (for token=...):\n${token}`);
