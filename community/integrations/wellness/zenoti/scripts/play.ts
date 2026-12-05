// BizPlug's part against the Zenoti adapter running on your machine (`npm run dev`, which talks to the real Zenoti at
// https://api.zenoti.com, or ZENOTI_API_BASE). Every request is signed with the development key, as BizPlug signs.
//   npm run play -- api_key=... [center=<id or code>]           connect, location, services, staff, a week of times, a quote
//   npm run play -- api_key=... service=<id> --book attendee=you@example.com   also books the first time, then cancels it
//   npm run play -- token=<a connection token> ...               uses a connection made earlier
// ADAPTER_URL (default http://127.0.0.1:8787) is where the adapter answers. --book makes a real appointment and a
// guest in Zenoti, and cancelling it may apply the center's cancellation rules: use a test center and your own address.
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, type Answer } from "../../../kit/src/index.ts";

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.includes("=")).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]));
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--")));
const base = (process.env.ADAPTER_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const bizplug = createCaller({ baseUrl: base, listing: "zenoti", key: loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });

function show(name: string, r: Answer, say: (j: any) => string) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const ok = r.status >= 200 && r.status < 300;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say(r.json) : `${r.status} ${r.text.slice(0, 300)}`}`);
  if (!ok) process.exit(1);
  return r.json;
}

let token = args.token;
if (!token) {
  const fields = Object.fromEntries(["api_key", "center", "time_zone"].filter((k) => args[k]).map((k) => [k, args[k]]));
  token = show("connect", await bizplug.call("POST", "/v1/connect", { body: { fields } }), (j) => `"${j.label}"`).connection_token;
}
const loc = show("location", await bizplug.call("GET", "/v1/location", { token }), (j) => `${j.name}, ${j.timezone}, ${j.currency ?? "no currency"}`);
const services = show("services", await bizplug.call("GET", "/v1/services", { token }), (j) => j.services.map((s: { id: string; name: string; bookable_online: boolean }) => `${s.id} ${s.name}${s.bookable_online ? "" : " (not online)"}`).join("; ")).services;
show("staff", await bizplug.call("GET", "/v1/staff", { token }), (j) => j.staff.map((s: { id: string; name: string }) => `${s.id} ${s.name}`).join("; "));
const service = args.service ?? services.find((s: { bookable_online: boolean }) => s.bookable_online)?.id;
const from = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const slots = show(`availability ${service}`, await bizplug.call("GET", `/v1/availability?service=${service}&from=${from}&to=${to}`, { token }), (j) => `${j.slots.length} open times ${from} to ${to}${j.slots[0] ? `, first ${j.slots[0].date} ${j.slots[0].local_time} (${j.timezone})` : ""}`).slots;
if (!slots.length) process.exit(0);
const q = show("quote", await bizplug.call("POST", "/v1/quote", { token, body: { service, start: slots[0].start } }), (j) => `${j.state}${j.offer ? `, valid until ${j.offer.offer.valid_until}` : ""}`);
if (flags.has("--book") && q.offer) {
  const attendee = args.attendee ?? "";
  if (!attendee) {
    console.log("  --book needs attendee=<your own email>: Zenoti makes a guest with it and writes to it.");
    process.exit(1);
  }
  const made = show("appointment (instant)", await bizplug.call("POST", "/v1/appointment", { token, body: { method: "instant", offer: q.offer.signature.jws, ...q.offer.offer.request, customer: { name: "BizPlug Test", email: attendee, timezone: loc.timezone } } }), (j) => j.state);
  show("state", await bizplug.call("GET", `/v1/appointment/${made.id}`, { token }), (j) => `${j.state} ${j.date} ${j.local_time}`);
  if (!flags.has("--keep")) show("cancel", await bizplug.call("DELETE", `/v1/appointment/${made.id}`, { token }), (j) => j.state);
}
console.log(`\nConnection token (for token=...):\n${token}`);
