// Runs conform (conform/conform.ts) against every reference adapter in this repository, each started in this process
// in development mode with its tests' stand-in for its booking system: nothing leaves this machine, no account
// anywhere. Every write is made (--write): the stand-ins take them. One row per adapter, then every failure and
// warning; exit 1 on any failure.
//
//   node kit/bin/conform-references.ts                    the 12 reference adapters and the kit's example
//   node kit/bin/conform-references.ts --starters         every kit/starters/<contract>/ that is complete
//   node kit/bin/conform-references.ts --only tilby,bokun     some of them
//   node kit/bin/conform-references.ts --verbose          every check of every adapter
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { conform, CONTRACTS, type Contract, type Report } from "../conform/conform.ts";
import { createCaller } from "../src/caller.ts";
import { devKeys } from "../src/dev.ts";
import { loadPrivateKey } from "../src/jws.ts";
import { run, type AdapterModule } from "../src/server.ts";
import type { FetchLike } from "../src/signature.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const KIT = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);
const only = argv.includes("--only") ? (argv[argv.indexOf("--only") + 1] ?? "").split(",").filter(Boolean) : null;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
const load = (rel: string): Promise<Any> => import(pathToFileURL(join(ROOT, rel)).href);

/** One adapter as the runner starts it: its module, its stand-in, and how it is connected. */
type Target = {
  id: string;
  contract: Contract;
  setup: () => Promise<{ module: AdapterModule; fetch?: FetchLike; fields?: Record<string, string>; env?: Record<string, string>; connect?: (base: string, key: import("node:crypto").KeyObject) => Promise<string> }>;
};

const REFERENCES: Target[] = [
  {
    id: "example",
    contract: "stay/1",
    setup: async () => ({ module: (await import(pathToFileURL(join(KIT, "example/adapter.ts")).href)).harbourExample, fields: { key: "demo-key" } }),
  },
  {
    id: "guesty",
    contract: "stay/1",
    setup: async () => {
      const h = await load("vacation-rentals/guesty/test/helpers.ts");
      return { module: (await load("vacation-rentals/guesty/src/app.ts")).guesty, fetch: h.fakeGuesty().fetch, fields: { client_id: h.CLIENT_ID, client_secret: h.CLIENT_SECRET } };
    },
  },
  {
    id: "hospitable",
    contract: "stay/1",
    setup: async () => {
      const h = await load("vacation-rentals/hospitable/test/helpers.ts");
      return { module: (await load("vacation-rentals/hospitable/src/app.ts")).hospitable, fetch: h.fakeHospitable().fetch, fields: { access_token: h.PAT } };
    },
  },
  {
    id: "lodgify",
    contract: "stay/1",
    setup: async () => {
      const h = await load("vacation-rentals/lodgify/test/helpers.ts");
      return { module: (await load("vacation-rentals/lodgify/src/app.ts")).lodgify, fetch: h.fakeLodgify().fetch, fields: { api_key: h.KEY } };
    },
  },
  {
    id: "tilby",
    contract: "order/1",
    setup: async () => {
      const h = await load("restaurants/tilby/test/helpers.ts");
      // Open all day, as the demo connects: an order quoted at any hour of the run.
      return { module: (await load("restaurants/tilby/src/orders.ts")).tilby, fetch: h.fakeTilby({ now: Date.now }).fetch, fields: { ...h.FIELDS, pickup_hours: "mon-sun 00:00-24:00" } };
    },
  },
  {
    id: "tilby-tables",
    contract: "table/1",
    setup: async () => {
      const h = await load("restaurants/tilby/test/helpers.ts");
      return { module: (await load("restaurants/tilby/src/tables.ts")).tilbyTables, fetch: h.fakeTilby({ now: Date.now }).fetch, fields: h.FIELDS };
    },
  },
  {
    id: "shopify",
    contract: "order/1",
    setup: async () => {
      const h = await load("retail/shopify/test/helpers.ts");
      return { module: (await load("retail/shopify/src/orders.ts")).shopify, fetch: h.fakeShopify({ now: Date.now }).fetch, fields: { ...h.FIELDS, pickup_hours: "mon-sun 00:00-24:00" } };
    },
  },
  {
    id: "woocommerce",
    contract: "order/1",
    setup: async () => {
      const h = await load("retail/woocommerce/test/helpers.ts");
      const { createWooOrders } = await load("retail/woocommerce/src/orders.ts");
      // The stand-in store's host is resolved by the tests' own lookup, as the demo does: no DNS.
      const module: AdapterModule = { id: "woocommerce", create: (env, deps) => createWooOrders(env, { ...deps, lookup: h.publicLookup }) };
      return { module, fetch: h.fakeWoo({ now: Date.now }).fetch, fields: { ...h.FIELDS, pickup_hours: "mon-sun 00:00-24:00" } };
    },
  },
  {
    id: "calcom",
    contract: "appt/1",
    setup: async () => {
      const h = await load("appointments/calcom/test/helpers.ts");
      return { module: (await load("appointments/calcom/src/app.ts")).calcom, fetch: h.fakeCalcom({ now: Date.now }).fetch, fields: h.FIELDS };
    },
  },
  {
    id: "jobber",
    contract: "quote/1",
    setup: async () => {
      const h = await load("home-services/jobber/test/helpers.ts");
      const fake = h.fakeJobber({ now: Date.now });
      return {
        module: (await load("home-services/jobber/src/app.ts")).jobber,
        fetch: fake.fetch,
        env: { JOBBER_CLIENT_ID: h.CLIENT_ID, JOBBER_CLIENT_SECRET: h.CLIENT_SECRET },
        // A redirect connection (stay/1 §10): BizPlug's state, the settings page, Jobber's sign-in, the code exchanged. As the demo does it.
        async connect(base, key) {
          const b = createCaller({ baseUrl: base, listing: "jobber", key, kid: "bizplug-dev" });
          const state = b.state(h.RETURN);
          const start = await b.browse(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(h.RETURN)}`);
          const attempt = /name="attempt" value="([^"]+)"/.exec(start.text)?.[1] ?? "";
          const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0];
          const cont = await b.browse(`/connect/continue?${new URLSearchParams({ attempt, ...h.SETTINGS })}`, { cookie });
          const to = new URL(fake.authorize(cont.headers.get("location") ?? ""));
          const back = await b.browse(to.pathname + to.search, { cookie });
          const code = new URL(back.headers.get("location") ?? "https://x.invalid").searchParams.get("code") ?? "";
          const c = await b.call("POST", "/v1/connect/token", { body: { code, state } });
          if (c.status !== 200) throw new Error(`the redirect connection failed: ${c.status} ${c.text.slice(0, 200)}`);
          return c.json.connection_token as string;
        },
      };
    },
  },
  {
    id: "bokun",
    contract: "activity/1",
    setup: async () => {
      const h = await load("tours-activities/bokun/test/helpers.ts");
      return { module: (await load("tours-activities/bokun/src/app.ts")).bokun, fetch: h.fakeOcto({ now: Date.now }).fetch, fields: h.FIELDS };
    },
  },
  {
    id: "booqable",
    contract: "rental/1",
    setup: async () => {
      const h = await load("rentals/booqable/test/helpers.ts");
      return { module: (await load("rentals/booqable/src/rental.ts")).booqable, fetch: h.fakeBooqable({ now: Date.now }).fetch, fields: { ...h.FIELDS, confirmation: "both" } };
    },
  },
  {
    id: "wildapricot",
    contract: "track/1",
    setup: async () => {
      const h = await load("associations/wildapricot/test/helpers.ts");
      return { module: (await load("associations/wildapricot/src/app.ts")).wildapricot, fetch: h.fakeWildApricot().fetch, fields: h.FIELDS };
    },
  },
];

/** Every kit/starters/<c>/ whose adapter and test stand-in are there. */
function starters(): Target[] {
  const dir = join(KIT, "starters");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^[a-z]+-1$/.test(name))
    .map((name) => ({ name, contract: name.replace(/-1$/, "/1") as Contract }))
    .filter((s) => (CONTRACTS as readonly string[]).includes(s.contract))
    .map(({ name, contract }) => ({
      id: `starter ${name}`,
      contract,
      setup: async () => {
        const app = join(dir, name, "src/app.ts");
        const helpers = join(dir, name, "test/helpers.ts");
        if (!existsSync(app) || !existsSync(helpers)) throw new Skip(`not there yet (${existsSync(app) ? "" : "src/app.ts "}${existsSync(helpers) ? "" : "test/helpers.ts"})`.replace(" )", ")"));
        const a = await import(pathToFileURL(app).href);
        const h = await import(pathToFileURL(helpers).href);
        const fake = h.fakeSystem ?? h.fakePms;
        const fields = h.FIELDS ?? (h.KEY ? { api_key: h.KEY } : undefined);
        if (!a.adapter || !fake || !fields) throw new Skip(`incomplete: needs adapter in src/app.ts, and fakeSystem (or fakePms) and FIELDS (or KEY) in test/helpers.ts`);
        return { module: a.adapter as AdapterModule, fetch: fake({ now: Date.now }).fetch, fields };
      },
    }));
}

class Skip extends Error {}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

type Row = { id: string; contract: string; report?: Report; error?: string; skipped?: string };

async function one(t: Target): Promise<Row> {
  let s: Awaited<ReturnType<Target["setup"]>>;
  try {
    s = await t.setup();
  } catch (e) {
    if (e instanceof Skip) return { id: t.id, contract: t.contract, skipped: e.message };
    return { id: t.id, contract: t.contract, error: `could not load: ${(e as Error).message}` };
  }
  const devDir = mkdtempSync(join(tmpdir(), "bizplug-conform-"));
  let running: Awaited<ReturnType<typeof run>> | null = null;
  try {
    // Its own port, so the adapter's base_url (ADAPTER_BASE_URL in development mode) is the address called.
    const port = await freePort();
    running = await run([s.module], { argv: ["--dev"], port, quiet: true, devDir, env: { ...s.env }, ...(s.fetch ? { fetch: s.fetch } : {}) });
    const base = running.apps[0].cfg.baseUrl.toString().replace(/\/$/, "");
    const key = loadPrivateKey(devKeys(devDir).BIZPLUG_DEV_SIGNING_KEY, "BIZPLUG_DEV_SIGNING_KEY");
    const token = s.connect ? await s.connect(base, key) : undefined;
    const report = await conform({ baseUrl: base, contract: t.contract, key, kid: "bizplug-dev", insecureLocal: true, write: true, ...(token ? { token, disconnect: true } : { fields: s.fields }) });
    return { id: t.id, contract: t.contract, report };
  } catch (e) {
    return { id: t.id, contract: t.contract, error: (e as Error).message };
  } finally {
    await running?.close().catch(() => undefined);
    rmSync(devDir, { recursive: true, force: true });
  }
}

const targets = (has("--starters") ? starters() : REFERENCES).filter((t) => !only || only.includes(t.id) || only.includes(t.id.replace(/^starter /, "")));
if (!targets.length) {
  console.error(has("--starters") ? "No starters in kit/starters/." : `Nothing matches --only ${only?.join(",")}.`);
  process.exit(2);
}
const rows: Row[] = [];
for (const t of targets) rows.push(await one(t));

const pad = (s: string | number, n: number) => String(s).padEnd(n);
const w = Math.max(8, ...rows.map((r) => r.id.length)) + 2;
console.log(`${pad("adapter", w)}${pad("contract", 12)}${pad("pass", 6)}${pad("warn", 6)}${pad("fail", 6)}skip`);
for (const r of rows) {
  if (r.report) console.log(`${pad(r.id, w)}${pad(r.contract, 12)}${pad(r.report.counts.pass, 6)}${pad(r.report.counts.warn, 6)}${pad(r.report.counts.fail, 6)}${r.report.counts.skip}`);
  else console.log(`${pad(r.id, w)}${pad(r.contract, 12)}${r.skipped ? `skipped: ${r.skipped}` : `ERROR: ${r.error}`}`);
}
for (const r of rows) {
  const shown = (r.report?.checks ?? []).filter((c) => has("--verbose") || c.level === "fail" || c.level === "warn");
  if (!shown.length) continue;
  console.log(`\n${r.id} (${r.contract})`);
  for (const c of shown) console.log(`  ${c.level.toUpperCase().padEnd(5)} ${c.name}${c.detail ? `  ${c.detail}` : ""}`);
}
const failed = rows.filter((r) => r.error || (r.report && !r.report.ok));
console.log(failed.length ? `\n${failed.length} adapter(s) with failures: ${failed.map((r) => r.id).join(", ")}.` : `\nNo failures (${rows.filter((r) => r.report).length} adapters checked${rows.some((r) => r.skipped) ? `, ${rows.filter((r) => r.skipped).length} skipped` : ""}).`);
process.exit(failed.length ? 1 : 0);
