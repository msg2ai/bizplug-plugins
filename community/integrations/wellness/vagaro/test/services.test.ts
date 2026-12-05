/** location, services and staff: what Vagaro states, as appt/1 lists it, and nothing it does not. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTHONY, GABRIELLE, MENS, ZONE, makeApp } from "./helpers.ts";
import { idOf } from "../src/app.ts";

test("location: the business as Vagaro states it, the time zone it gave, booked on its own Vagaro page", async () => {
  const app = makeApp();
  const token = await app.connect();
  const loc = (await app.bizplug.call("GET", "/v1/location", { token })).json;
  assert.deepEqual(loc, {
    id: idOf("U2FsdGVkX18zRbwyUxRZaHNTYGwjKCpDdAkKP4eUDsE="),
    name: "Vagaro Salon & Spa",
    timezone: ZONE,
    currency: "USD",
    address: { line1: "498 Edgecombe Avenue Manhattan", city: "New York", postal_code: "10030", country: "US" },
    phone: "1234567890",
    website: "https://www.vsalonspa.com/",
    booking_url: "https://www.vagaro.com/vsalonspa",
    methods: ["partner_link"],
  });
  assert.match(loc.id, /^h\.[A-Za-z0-9_-]{24}$/, "Vagaro's id is not an appt/1 id: hashed");
});

test("services: services someone performs, not add-ons; a price only when Vagaro shows one exact price", async () => {
  const app = makeApp();
  const token = await app.connect();
  const services = (await app.bizplug.call("GET", "/v1/services", { token })).json.services;
  assert.deepEqual(services, [
    { id: idOf(MENS), name: "Mens Haircut", category: "Haircuts and Other", duration_minutes: 30, price: 2199, currency: "USD", bookable_online: true, methods: ["partner_link"], staff_ids: [idOf(ANTHONY), idOf(GABRIELLE)] },
    { id: "womens-cut", name: "Womens Haircut", category: "Haircuts and Other", duration_minutes: 45, price: null, bookable_online: true, methods: ["partner_link"], staff_ids: [idOf(ANTHONY), idOf(GABRIELLE)] },
    { id: "color", name: "Color", duration_minutes: 90, price: null, bookable_online: true, methods: ["partner_link"], staff_ids: [idOf(GABRIELLE), "pat-inactive"] },
  ]);
  for (const s of services) assert.match(s.id, /^[A-Za-z0-9._:-]{1,64}$/);
});

test("staff: active people booked online, by name only; nothing else Vagaro says about a person", async () => {
  const app = makeApp();
  const token = await app.connect();
  const r = await app.bizplug.call("GET", "/v1/staff", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, {
    staff: [
      { id: idOf(ANTHONY), name: "Anthony Smith", service_ids: [idOf(MENS), "womens-cut"] },
      { id: idOf(GABRIELLE), name: "Gabrielle Smith", service_ids: [idOf(MENS), "womens-cut", "color"] },
    ],
  });
  assert.ok(!r.text.includes("@") && !r.text.includes("1112223334") && !r.text.includes("1990"), "no email, phone or birthday");
  const asked = app.system.calls.filter((c) => c.path.endsWith("/employees")).length;
  await app.bizplug.call("GET", "/v1/staff", { token });
  assert.equal(app.system.calls.filter((c) => c.path.endsWith("/employees")).length, asked, "read again only after ten minutes");
});
