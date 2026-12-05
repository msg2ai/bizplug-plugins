// The whole adapter on your machine in one command, with the tests' stand-in for Lightspeed Restaurant K-Series: no
// Lightspeed account, no BizPlug account, no database, no keys to make. It runs the adapter in development mode on
// 127.0.0.1 and plays both BizPlug and the restaurant's browser against it over HTTP: the sign-in at Lightspeed, the
// settings page, the code exchanged for a connection token (every BizPlug request signed with the development key);
// then the menu, a signed quote, an order, the same order again, Lightspeed's notification and the order's state.
//   npm run demo                plays and exits (0 when everything BizPlug needs answered)
//   npm run demo -- --keep      then keeps serving on 127.0.0.1, and prints a connection token for conform.ts
import { createServer } from "node:net";
import { createCaller, devKeys, loadPrivateKey, payloadOf, run, type Answer } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { BL, CLIENT, CODE, CUSTOMER, MENU, fakeLightspeed } from "../test/helpers.ts";

// The stand-in answers at Lightspeed's own addresses: what this shell sets for the real one is left out of this run.
for (const name of Object.keys(process.env)) if (name.startsWith("LIGHTSPEED_RESTAURANT_")) delete process.env[name];
process.env.LIGHTSPEED_RESTAURANT_CLIENT_ID = CLIENT.id;
process.env.LIGHTSPEED_RESTAURANT_CLIENT_SECRET = CLIENT.secret;

const keep = process.argv.includes("--keep");
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
const port = Number(process.env.PORT) || (await freePort());
const root = `http://127.0.0.1:${port}`;
const lightspeed = fakeLightspeed({ now: Date.now, redirectUri: `${root}/oauth/callback` });
const running = await run([adapter], { argv: ["--dev"], port, fetch: lightspeed.fetch, quiet: true });
const bizplug = createCaller({ baseUrl: root, listing: adapter.id, key: loadPrivateKey(devKeys(process.cwd()).BIZPLUG_DEV_SIGNING_KEY), kid: "bizplug-dev", contract: "order/1" });
console.log(`${adapter.id} on ${root} (order/1, DRAFT), with a stand-in for Lightspeed Restaurant. Nothing here calls the real one.\n`);

let failed = 0;
function step(name: string, ok: boolean, say: () => string, r?: { status: number; text: string }) {
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${ok ? say() : r ? `${r.status} ${r.text.slice(0, 300)}` : "no"}`);
}
const eur = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;
const browse = async (url: string, cookie = "") => {
  const res = await fetch(url, { redirect: "manual", headers: cookie ? { cookie } : {} });
  return { status: res.status, text: await res.text(), location: res.headers.get("location") ?? "", cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
};

// ---------- connecting: the restaurant signs in at Lightspeed ----------
const RETURN = "https://www.bizplug.ai/portal/integrations/return";
const state = bizplug.state(RETURN);
const start = await browse(`${root}/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`);
step("sign-in", start.status === 302 && start.location.startsWith("https://auth.lsk-prod.app/"), () => "on to Lightspeed's sign-in with the adapter's API client", start);
const attempt = new URL(start.location || "http://x").searchParams.get("state") ?? "";
const settings = await browse(`${root}/oauth/callback?code=${CODE}&state=${attempt}`, start.cookie);
step("settings page", settings.status === 200 && settings.text.includes("Takeaway"), () => "the code exchanged; the restaurant picks its menu and takeaway order profile", settings);
const done = await browse(`${root}/connect/finish?${new URLSearchParams({ attempt, menu: `${BL}.${MENU}`, profile: `${BL}.takeaway`, pickup_hours: "mon-sun 00:00-24:00", lead_minutes: "20" })}`, start.cookie);
const code = new URL(done.location || "http://x").searchParams.get("code") ?? "";
step("back to BizPlug", done.status === 302 && Boolean(code), () => "with a one-time code; a webhook endpoint was made for the connection", done);
const c = await bizplug.call("POST", "/v1/connect/token", { body: { code, state } });
step("connect/token", c.status === 200, () => `"${c.json.label}"; the token is the connection itself, sealed`, c);
const token = c.json?.connection_token as string;

// ---------- order/1 ----------
const status = await bizplug.call("GET", "/v1/status", { token });
step("status", status.json?.ok === true, () => status.json.label, status);
const menu = await bizplug.call("GET", "/v1/menu", { token });
const burger = menu.json?.items?.find((i: { id: string }) => i.id === "BRG-1");
step("menu", menu.status === 200 && Boolean(burger), () => `${menu.json.items.length} items in ${menu.json.categories.length} screens; ${burger.name} ${eur(burger.price)}, ${burger.option_groups.map((g: { name: string }) => g.name).join(" and ")}`, menu);
const basket = { items: [{ item: "BRG-1", options: ["p0.MOD-CHS", "i.236025632784494"], quantity: 2 }, { item: "COLA", quantity: 1 }], fulfilment: { type: "pickup", when: "asap" } };
const q = await bizplug.call("POST", "/v1/quote", { token, body: basket });
const signed = q.json?.offer && JSON.stringify(payloadOf(q.json.offer.signature.jws)) === JSON.stringify(q.json.offer.offer);
step("quote", q.json?.state === "quoteable" && Boolean(signed), () => `2 burgers with cheese, medium, and a cola: ${eur(q.json.offer.offer.price.total)}, tax included, signed`, q);
const body = { method: "host_confirms", offer: q.json?.offer?.signature?.jws, ...basket, customer: CUSTOMER };
const placed = await bizplug.call("POST", "/v1/order", { token, body });
step("order host_confirms", placed.json?.state === "requested", () => `a To Go order sent to Lightspeed, unpaid; id ${String(placed.json.id).slice(0, 16)}...`, placed);
const again = await bizplug.call("POST", "/v1/order", { token, body });
step("the same quote ordered again", again.json?.id === placed.json?.id && lightspeed.state.orders.length === 1, () => "the same order: one quote, one order", again);
const order = lightspeed.state.orders[0];
const hook = order ? lightspeed.state.webhooks.get(order.endpointId) : undefined;
const notified = hook
  ? await fetch(hook.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${hook.username}:${hook.password}`).toString("base64")}` }, body: JSON.stringify({ thirdPartyReference: order.thirdPartyReference, businessLocationId: BL, status: "SUCCESS", type: "order" }) })
  : null;
step("Lightspeed's notification", notified?.status === 200, () => "SUCCESS posted to the connection's webhook");
const st = await bizplug.call("GET", `/v1/order/${placed.json?.id}`, { token });
step("order state", st.json?.state === "accepted", () => `${st.json.state}: the POS has it`, st);

console.log(failed ? `\n${failed} step(s) failed.` : "\nEverything BizPlug needs answered.");
if (keep && !failed) {
  // A second connection for conform.ts, so its orders are not mixed with the demo's.
  lightspeed.state.codes.add(CODE);
  const s2 = bizplug.state(RETURN);
  const b1 = await browse(`${root}/connect?state=${encodeURIComponent(s2)}&return_url=${encodeURIComponent(RETURN)}`);
  const a2 = new URL(b1.location).searchParams.get("state") ?? "";
  await browse(`${root}/oauth/callback?code=${CODE}&state=${a2}`, b1.cookie);
  const d2 = await browse(`${root}/connect/finish?${new URLSearchParams({ attempt: a2, menu: `${BL}.${MENU}`, profile: `${BL}.takeaway`, lead_minutes: "20" })}`, b1.cookie);
  const t2 = await bizplug.call("POST", "/v1/connect/token", { body: { code: new URL(d2.location).searchParams.get("code"), state: s2 } });
  console.log(`Still serving on ${root}. Ctrl+C stops it.\nA connection token for node ../../kit/bin/conform.ts ${root} --contract order/1 --dev --write --token:\n${t2.json?.connection_token}`);
  process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
} else {
  await running.close();
  process.exit(failed ? 1 : 0);
}
