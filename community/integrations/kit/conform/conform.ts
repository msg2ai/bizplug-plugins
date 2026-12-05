/**
 * Conformance: checks a running adapter against its contract (stay/1, or one of the drafts in contracts/) and answers
 * one check per thing BizPlug relies on, each pass, fail, warn or skip. Used by `kit/bin/conform.ts` and in process:
 *
 *   const report = await conform({ baseUrl: "http://127.0.0.1:8787", contract: "order/1", fields: { api_key: "..." },
 *                                  key: devKey, kid: "bizplug-dev", insecureLocal: true, write: true });
 *
 * Every call is signed as BizPlug signs it (the kit's caller) with the key given, which stands in for BizPlug's (the
 * development key an adapter run with `--dev` trusts). Without one, calls carry `BizPlug-Signature: test`, which only
 * an adapter in ADAPTER_TEST_MODE accepts. Nothing is written unless `write` is set.
 */
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { createCaller } from "../src/caller.ts";
import { isLocalHost } from "../src/config.ts";
import type { Handler } from "../src/app.ts";
import type { Jwks } from "../src/jws.ts";
import { META } from "./contracts.ts";
import { isObj, Run, type Check, type Json } from "./context.ts";
import { loadOpenApi, validate } from "./schema.ts";

export const CONTRACTS = ["stay/1", "order/1", "table/1", "appt/1", "quote/1", "activity/1", "rental/1", "track/1"] as const;
export type Contract = (typeof CONTRACTS)[number];
export type { Check, Level } from "./context.ts";

export type ConformOptions = {
  /** The adapter's base_url, as its listing writes it. */
  baseUrl: string;
  contract: Contract;
  /** A connection token the adapter issued. */
  token?: string;
  /** Or the listing's connect fields: conform connects with them (POST /v1/connect), and with `write` disconnects at the end. */
  fields?: Record<string, string>;
  /** The listing file, parsed: its id is the offers' node_id, its base_url is compared with the one tested. */
  listing?: Record<string, unknown>;
  /** The listing id BizPlug signs for, when there is no listing: default what the adapter answers at `GET /`. */
  listingId?: string;
  /** The key that stands in for BizPlug's (the development key, `.dev/keys.json`); its kid (default "bizplug-dev"). */
  key?: KeyObject;
  kid?: string;
  /** Also make (and cancel) a booking, order or request. */
  write?: boolean;
  /** The write method to use, when the offer allows several. */
  method?: string;
  /** Allow http://localhost and 127.0.0.1. */
  insecureLocal?: boolean;
  /** Revoke the token at the end (with `write`). Default: when conform connected itself. */
  disconnect?: boolean;
  /** Calls go to this handler in this process instead of the network. */
  handle?: Handler;
  now?: () => number;
  /** Told each check as it is made. */
  onCheck?: (c: Check) => void;
};

export type Report = { ok: boolean; base_url: string; contract: string; signing: string; listing: string | null; checks: Check[]; counts: { pass: number; fail: number; warn: number; skip: number } };

export async function conform(o: ConformOptions): Promise<Report> {
  if (!(CONTRACTS as readonly string[]).includes(o.contract)) throw new Error(`--contract must be one of ${CONTRACTS.join(", ")}`);
  let base: URL;
  try {
    base = new URL(o.baseUrl.replace(/\/+$/, ""));
  } catch {
    throw new Error(`${o.baseUrl} is not a URL.`);
  }
  const local = isLocalHost(base.hostname);
  if (base.protocol !== "https:" && !(o.insecureLocal && local && base.protocol === "http:")) throw new Error("The adapter must be on https. While you develop, http://localhost or 127.0.0.1 works with --insecure-local.");
  if (base.username || base.password || base.search || base.hash) throw new Error("The base URL may not have a user, password, query or fragment.");
  const baseUrl = base.toString().replace(/\/+$/, "");
  const localRun = Boolean(o.insecureLocal && local);
  const now = o.now ?? Date.now;
  const meta = META[o.contract];
  const doc = loadOpenApi(o.contract);
  const signing = o.key ? "key" : "test";
  const key = o.key ?? generateKeyPairSync("ed25519").privateKey;
  const plain = createCaller({ baseUrl, listing: "-", key, handle: o.handle, now });

  const early: Check[] = [];
  const note = (c: Check) => (early.push(c), o.onCheck?.(c));

  // Who the adapter says it is: the listing id BizPlug signs for, and the contract it serves.
  let root: Json = null;
  try {
    const r = await plain.browse("/");
    root = r.json;
  } catch (e) {
    note({ name: "GET /", level: "fail", detail: `could not connect: ${(e as Error).message}` });
  }
  if (isObj(root) && typeof root.contract === "string" && root.contract !== o.contract) note({ name: "the contract the adapter serves", level: "fail", detail: `GET / says ${root.contract}; this run checks ${o.contract} (--contract)` });
  if (isObj(root) && typeof root.jwks_url === "string" && !root.jwks_url.startsWith(`${baseUrl}/`))
    note({ name: "the adapter's own base_url", level: "warn", detail: `GET / names its key set at ${root.jwks_url}: the adapter takes its base_url (ADAPTER_BASE_URL) to be another address than ${baseUrl}, and BizPlug's signatures, made for ${baseUrl}, will be refused (aud, htu)` });
  const listingId = o.listingId ?? (typeof o.listing?.id === "string" ? o.listing.id : undefined) ?? (isObj(root) && typeof root.adapter === "string" ? root.adapter : undefined);
  const finish = (run: Run | null): Report => {
    const checks = [...early, ...(run?.checks ?? [])];
    const counts = { pass: 0, fail: 0, warn: 0, skip: 0 };
    for (const c of checks) counts[c.level]++;
    return { ok: counts.fail === 0, base_url: baseUrl, contract: o.contract, signing: signing === "key" ? `signed as BizPlug, kid ${o.kid ?? "bizplug-dev"}` : 'BizPlug-Signature: test (the adapter must be in ADAPTER_TEST_MODE)', listing: listingId ?? null, checks, counts };
  };
  if (!listingId) {
    note({ name: "the listing id", level: "fail", detail: "the adapter does not say which listing it is (GET / answers no adapter id): give --listing <listing.json> or --listing-id <id>" });
    return finish(null);
  }
  if (o.listing && typeof o.listing.base_url === "string" && o.listing.base_url.replace(/\/+$/, "") !== baseUrl) {
    if (localRun) note({ name: "listing base_url", level: "warn", detail: `the listing says ${o.listing.base_url}; testing ${baseUrl}, on this machine: its own host and key set are the ones checked` });
    else note({ name: "listing base_url", level: "fail", detail: `the listing says ${o.listing.base_url}, but ${baseUrl} was tested` });
  }
  const expectHost = o.listing && typeof o.listing.base_url === "string" && !localRun ? new URL(o.listing.base_url).hostname : base.hostname;
  const caller = createCaller({ baseUrl, listing: listingId, key, kid: o.kid ?? "bizplug-dev", handle: o.handle, now });
  const run = new Run({ contract: o.contract, baseUrl, doc, caller, signing, listingId, expectHost, localRun, write: Boolean(o.write), method: o.method, now, onCheck: o.onCheck });

  // 1. The adapter's key set.
  try {
    const k = await caller.browse("/.well-known/jwks.json");
    const p: string[] = [];
    const keys = isObj(k.json) && Array.isArray(k.json.keys) ? (k.json.keys as Json[]) : null;
    if (k.status !== 200) p.push(`status ${k.status}`);
    else if (!keys || !keys.length) p.push('the body is not { "keys": [ ... ] } with at least one key');
    else
      keys.forEach((x, i) => {
        if (!isObj(x) || x.kty !== "OKP" || x.crv !== "Ed25519" || typeof x.x !== "string") p.push(`keys[${i}] is not an Ed25519 public key (kty OKP, crv Ed25519, x)`);
        else if (typeof x.kid !== "string" || !x.kid) p.push(`keys[${i}] has no kid`);
        if (isObj(x) && typeof x.d === "string") p.push(`keys[${i}] carries "d": a PRIVATE key is published`);
      });
    if (!p.length) run.jwks = { keys } as Jwks;
    run.verdict("GET /.well-known/jwks.json", p, keys ? `${keys.length} Ed25519 key${keys.length === 1 ? "" : "s"}: ${keys.map((x) => x?.kid).join(", ")}` : undefined);
  } catch (e) {
    run.fail("GET /.well-known/jwks.json", `could not connect: ${(e as Error).message}`);
  }

  // 2. Connecting, and what an unsigned call gets.
  let connected = false;
  if (o.token) run.token = o.token;
  else if (o.fields) {
    const unsigned = await run.call("POST", "/v1/connect", { token: null, body: { fields: o.fields }, sign: false, write: true });
    run.refused("POST /v1/connect without BizPlug's signature is refused", unsigned);
    const c = await run.call("POST", "/v1/connect", { token: null, body: { fields: o.fields }, write: true });
    const issues = run.answerIssues(c, "POST", "/v1/connect", [200], true);
    if (!issues.fails.length && typeof c.json?.connection_token === "string") {
      run.token = c.json.connection_token;
      connected = true;
      if (run.token.length > 2048) issues.fails.push(`connection_token is ${run.token.length} characters, at most 2,048`);
    }
    run.verdict("POST /v1/connect", issues, connected ? `"${String(c.json?.label)}", a token of ${run.token.length} characters` : undefined);
    if (!connected) {
      const sig = /signature was refused/i.test(run.said(c)) ? ` (signed as BizPlug for ${baseUrl}, listing ${listingId}, kid ${o.kid ?? "bizplug-dev"}: does the adapter trust that key, and is its ADAPTER_BASE_URL this address?)` : "";
      run.fail("a connection to go on with", `connect answered ${run.said(c)}${sig}: give the listing's connect fields with --field key=value (the adapter's README lists them), or a token with --token`);
      return finish(run);
    }
  } else {
    run.fail("a connection to go on with", "give a connection token (--token) or the listing's connect fields (--field key=value ...)");
    return finish(run);
  }

  const unsignedRead = await run.call("GET", "/v1/status", { sign: false });
  run.refused(`GET /v1/status without BizPlug's signature is refused${run.draft ? "" : " (should)"}`, unsignedRead, !run.draft);
  const unsignedWrite = await run.call("POST", meta.write, { body: {}, sign: false, write: true });
  run.refused(`POST ${meta.write} without BizPlug's signature is refused`, unsignedWrite);
  if (signing === "key") {
    const sig = caller.signature("GET", "/v1/status");
    const first = await run.call("GET", "/v1/status", { sign: sig });
    const again = await run.call("GET", "/v1/status", { sign: sig });
    if (first.status !== 200) run.skip("the same signature twice is refused", `not checked: GET /v1/status answered ${run.said(first)}`);
    else run.must(`the same signature twice is refused (401)${run.draft ? "" : " (should)"}`, again.status === 401, `a replayed signature was answered ${run.said(again)}: the jti must not be accepted twice within 2 minutes`, !run.draft);
  } else run.skip("BizPlug's signature", 'not checked: no key to sign with, so calls carry "BizPlug-Signature: test". Give --dev <adapter folder> (or --bizplug-key) to sign as BizPlug does');

  // 3. A wrong token.
  const t = run.token;
  const wrong = await run.call("GET", "/v1/status", { token: t.length > 8 ? `${t.slice(0, -6)}${t.slice(-6).split("").reverse().join("")}x` : "conform-wrong-token" });
  run.errorShape("a wrong token answers 401 unauthorized", wrong, 401, "unauthorized", "/v1/status");

  // 4. Status.
  const status = await run.read("GET /v1/status", "GET", "/v1/status", "/v1/status", { detail: (j) => `${String(j.label)}, billing ${String(j.billing?.state)}` });
  if (status && status.ok !== true) run.warn("status ok", `ok is ${JSON.stringify(status.ok)}: BizPlug's Test button shows the connection as not working`);

  // 5. The contract's own calls.
  try {
    await meta.flow(run);
  } catch (e) {
    run.fail("conform itself", `stopped with an error (a bug in conform, or an answer it did not expect): ${(e as Error).stack?.split("\n").slice(0, 3).join(" | ") ?? String(e)}`);
  }
  const unknown = await run.call("GET", `${meta.state}/conformUnknown0000`);
  run.errorShape(`an unknown ${meta.noun} id answers 404 not_found`, unknown, 404, "not_found", `${meta.state}/{id}`);

  // 6. Disconnecting.
  const mayRevoke = o.disconnect ?? connected;
  if (!run.s.write) run.skip("DELETE /v1/connect", "not called: add --write (with --field, conform connects and disconnects itself)");
  else if (!mayRevoke) run.skip("DELETE /v1/connect", "not called: the token was given with --token, and conform does not revoke a connection it did not make");
  else {
    const d = await run.call("DELETE", "/v1/connect", { write: true });
    if (run.verdict("DELETE /v1/connect", run.answerIssues(d, "DELETE", "/v1/connect", [200], true))) {
      const after = await run.call("GET", "/v1/status");
      run.errorShape("the token is refused after DELETE /v1/connect (401)", after, 401, "unauthorized", "/v1/status");
    }
  }
  return finish(run);
}

/** The request bodies conform builds, checked against the contract's request schemas: for conform's own tests. */
export function requestIssues(contract: Contract, schemaName: string, body: unknown) {
  const doc = loadOpenApi(contract);
  return validate(doc, { $ref: `#/components/schemas/${schemaName}` }, body);
}
