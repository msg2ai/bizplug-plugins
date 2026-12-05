// BizPlug's part against the Dentally adapter running on your machine (`npm run dev`, which talks to a real Dentally:
// the UK API, or the sandbox with DENTALLY_API_BASE=https://api.sandbox.dentally.co/v2). Every request is signed with
// the development key, as BizPlug signs.
//   npm run play -- practice_id=<uuid> client_id=... client_secret=... services="Examination=20"
//                                                             connect, location, services, staff, a week of times, a quote
//   npm run play -- ... --book email=<a test patient's email> name="<their name>"
//                                                             also requests the first open time, then cancels it again
//   npm run play -- ... --book --keep                         requests it and leaves it in Dentally
//   npm run play -- token=<a connection token> ...            uses a connection made earlier
// ADAPTER_URL (default http://127.0.0.1:8787) is where the adapter answers. --book makes a real appointment in the
// practice's diary: use the sandbox, or a test patient of your own.
import { join } from "node:path";
import { createCaller, devKeys, loadPrivateKey, type Answer } from "../../../kit/src/index.ts";

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.includes("=")).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]));
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith("--")));
const base = (process.env.ADAPTER_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const bizplug = createCaller({ baseUrl: base, listing: "dentally", key: loadPrivateKey(devKeys(join(process.cwd())).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev" });

function show(name: string, r: Answer, say: (j: any) => string) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const ok = r.status >= 200 && r.status < 300;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say(r.json) : `${r.status} ${r.text.slice(0, 300)}`}`);
  if (!ok) process.exit(1);
  return r.json;
}

let token = args.token;
if (!token) {
  const fields = Object.fromEntries(["practice_id", "client_id", "client_secret", "services", "practitioners", "site", "booking_url"].filter((k) => args[k]).map((k) => [k, args[k]]));
  token = show("connect", await bizplug.call("POST", "/v1/connect", { body: { fields } }), (j) => `"${j.label}"`).connection_token;
}
const loc = show("location", await bizplug.call("GET", "/v1/location", { token }), (j) => `${j.name}, ${j.timezone}, methods ${j.methods.join(", ")}`);
const services = show("services", await bizplug.call("GET", "/v1/services", { token }), (j) => j.services.map((s: { id: string; name: string; duration_minutes: number }) => `${s.name} ${s.duration_minutes} min (${s.id})`).join("; ")).services;
show("staff", await bizplug.call("GET", "/v1/staff", { token }), (j) => j.staff.map((s: { name: string }) => s.name).join(", "));
const service = args.service ?? services.find((s: { bookable_online: boolean }) => s.bookable_online)?.id;
const from = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const to = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const slots = show(`availability ${service}`, await bizplug.call("GET", `/v1/availability?service=${service}&from=${from}&to=${to}`, { token }), (j) => `${j.slots.length} open times ${from} to ${to}${j.slots[0] ? `, first ${j.slots[0].date} ${j.slots[0].local_time} (${j.timezone})` : ""}`).slots;
if (!slots.length) process.exit(0);
const q = show("quote", await bizplug.call("POST", "/v1/quote", { token, body: { service, start: slots[0].start } }), (j) => `${j.state}${j.offer ? ` with ${j.offer.offer.appointment.staff.name}, valid until ${j.offer.offer.valid_until}` : ""}`);
if (flags.has("--book") && q.offer) {
  if (!args.email || !args.name) {
    console.log("  --book needs email=<a patient's email> name=\"<their name>\": the patient must exist in Dentally.");
    process.exit(1);
  }
  const made = show("appointment (host_confirms)", await bizplug.call("POST", "/v1/appointment", { token, body: { method: "host_confirms", offer: q.offer.signature.jws, ...q.offer.offer.request, customer: { name: args.name, email: args.email, timezone: loc.timezone } } }), (j) => j.state);
  show("state", await bizplug.call("GET", `/v1/appointment/${made.id}`, { token }), (j) => `${j.state} ${j.date} ${j.local_time}`);
  if (!flags.has("--keep")) show("cancel", await bizplug.call("DELETE", `/v1/appointment/${made.id}`, { token }), (j) => j.state);
}
console.log(`\nConnection token (for token=...):\n${token}`);
