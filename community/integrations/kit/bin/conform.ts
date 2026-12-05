// Checks a running adapter against its contract, as BizPlug will call it: the key set, BizPlug's signature, connecting,
// a wrong token, the status, every read call against the contract's OpenAPI file, the signed offer, and with --write
// the booking, order or request, its repeat, its state and cancelling it. One line per check; exit 1 on any failure.
// Run it before you open the pull request. Usage: node bin/conform.ts --help
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { conform, CONTRACTS, type Check, type Contract } from "../conform/conform.ts";
import { loadPrivateKey } from "../src/jws.ts";

const USAGE = `Checks a running adapter against its contract, as BizPlug calls it.

  node kit/bin/conform.ts <base_url> --contract <contract> [options]

  <base_url>                 where the adapter answers (its listing's base_url)
  --contract <c>             ${CONTRACTS.join(" | ")}

Connecting (one of):
  --field key=value ...      the listing's connect fields: conform connects (POST /v1/connect), and with
                             --write disconnects at the end
  --token <token>            a connection token your adapter issued (or BIZPLUG_ADAPTER_TOKEN)

Signing as BizPlug (one of; without either, calls carry "BizPlug-Signature: test", which only an adapter in
ADAPTER_TEST_MODE accepts, and the signature checks are skipped):
  --dev [<dir>]              sign with the development key in <dir>/.dev/keys.json (default: this folder), the one an
                             adapter started with --dev (npm run dev) trusts
  --bizplug-key <key> [--kid <kid>]   a private Ed25519 key (base64 PKCS8, PEM or JWK) your adapter trusts as BizPlug's

  --listing <listing.json>   check the answers against your listing (node_id, base_url); its id is signed for
  --listing-id <id>          the listing id to sign for (default: what the adapter answers at GET /)
  --write                    also make a booking, order or request with a signed offer, repeat it, read its state
                             and cancel it: on a real booking system this makes a real one
  --method <m>               the write method to use (default: one the offer allows, host_confirms first)
  --insecure-local           allow http://localhost and 127.0.0.1 while you develop
  --json                     print { ok, base_url, contract, checks } instead

Example, against an adapter started with npm run dev:
  node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract order/1 --dev --insecure-local --field api_key=... --write`;

const argv = process.argv.slice(2);
const stop = (message: string): never => {
  console.error(message);
  process.exit(2);
};
const VALUED = new Set(["contract", "token", "field", "listing", "listing-id", "bizplug-key", "kid", "method"]);
const SWITCHES = new Set(["write", "json", "insecure-local", "help"]);
const flags: Record<string, string> = {};
const fields: Record<string, string> = {};
let baseUrl = "";
let devDir: string | null = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h") flags.help = "on";
  else if (a === "--dev") devDir = argv[i + 1] && !argv[i + 1].startsWith("-") && !/^https?:\/\//.test(argv[i + 1]) ? argv[++i] : ".";
  else if (a.startsWith("--")) {
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (SWITCHES.has(name)) flags[name] = "on";
    else if (VALUED.has(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined) stop(`--${name} needs a value.\n\n${USAGE}`);
      if (name === "field") {
        if (!v.includes("=")) stop(`--field is key=value: ${v}`);
        fields[v.slice(0, v.indexOf("="))] = v.slice(v.indexOf("=") + 1);
      } else flags[name] = v;
    } else stop(`Unknown option --${name}.\n\n${USAGE}`);
  } else if (!baseUrl) baseUrl = a;
  else stop(`Not understood: ${a}\n\n${USAGE}`);
}
if (flags.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!baseUrl) stop(USAGE);
const contract = flags.contract as Contract;
if (!contract || !(CONTRACTS as readonly string[]).includes(contract)) stop(`--contract must be one of ${CONTRACTS.join(", ")}.\n\n${USAGE}`);

let key: import("node:crypto").KeyObject | undefined;
let kid = flags.kid;
if (devDir !== null) {
  const file = join(resolve(devDir), ".dev", "keys.json");
  if (!existsSync(file)) stop(`No ${file}. Start the adapter with --dev in its folder first (npm run dev), or give that folder: --dev <dir>.`);
  key = loadPrivateKey(JSON.parse(readFileSync(file, "utf8")).BIZPLUG_DEV_SIGNING_KEY, "BIZPLUG_DEV_SIGNING_KEY");
  kid ??= "bizplug-dev";
} else if (flags["bizplug-key"]) {
  try {
    key = loadPrivateKey(flags["bizplug-key"], "--bizplug-key");
  } catch (e) {
    stop((e as Error).message);
  }
}
let listing: Record<string, unknown> | undefined;
if (flags.listing) {
  try {
    listing = JSON.parse(readFileSync(flags.listing, "utf8"));
  } catch (e) {
    stop(`Could not read ${flags.listing}: ${(e as Error).message}`);
  }
}
const token = flags.token ?? (Object.keys(fields).length ? undefined : process.env.BIZPLUG_ADAPTER_TOKEN);

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string, s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const MARK: Record<Check["level"], string> = { pass: paint("32", "  pass "), fail: paint("31;1", "  FAIL "), warn: paint("33", "  warn "), skip: paint("2", "  skip ") };
const json = Boolean(flags.json);
if (!json) console.log(`${paint("1", contract)} ${paint("2", baseUrl)}\n`);

const report = await conform({
  baseUrl,
  contract,
  token,
  fields: Object.keys(fields).length ? fields : undefined,
  listing,
  listingId: flags["listing-id"],
  key,
  kid,
  write: Boolean(flags.write),
  method: flags.method,
  insecureLocal: Boolean(flags["insecure-local"]),
  onCheck: json ? undefined : (c) => console.log(`${MARK[c.level]} ${c.name}${c.detail ? paint("2", `  ${c.detail}`) : ""}`),
}).catch((e: Error) => stop(e.message));
if (json) console.log(JSON.stringify({ ok: report.ok, base_url: report.base_url, contract: report.contract, signing: report.signing, checks: report.checks }, null, 2));
else {
  const { pass, fail, warn, skip } = report.counts;
  console.log(`\n${paint("2", `Signing: ${report.signing}.`)}`);
  console.log(fail ? paint("31;1", `${fail} failed`) + `, ${warn} to look at, ${pass} passed, ${skip} skipped.` : paint("32", `All ${pass} checks passed`) + `${warn ? `, ${warn} to look at` : ""}${skip ? `, ${skip} skipped` : ""}.`);
}
process.exit(report.ok ? 0 : 1);
