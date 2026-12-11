/**
 * identity/1 from end to end, in one process: an issuer, a person, an agent and BizPlug's part, each with its own
 * key, against the example adapter. Nothing leaves your machine.
 *
 *   node example/identity-demo.ts
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createCaller, delegate, issueCredential, MemoryKv, present, publicJwk, verifyJws } from "../src/index.ts";
import { identity } from "./identity.ts";

const key = () => generateKeyPairSync("ed25519").privateKey;
const issuerKey = key(), personKey = key(), agentKey = key(), bizplugKey = key();
const ISSUER = "https://id.example.org";
const PLUGIN = "https://mcp.bizplug.ai/plugin/car-rental/acme";
const DAY = 24 * 3600_000;
const say = (ok: boolean, text: string) => console.log(`  ${ok ? "ok  " : "FAIL"}  ${text}`);

// The adapter, trusting the key that plays BizPlug here.
const bizplug0 = createCaller({ baseUrl: "https://adapter.example", listing: "identity-example", key: bizplugKey });
const adapter = identity.create(
  { ADAPTER_BASE_URL: "https://adapter.example", ADAPTER_SIGNING_KEY: JSON.stringify(key().export({ format: "jwk" })), CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"), BIZPLUG_KEYS_JSON: JSON.stringify(bizplug0.jwks) },
  { store: new MemoryKv() },
);
const bizplug = createCaller({ baseUrl: "https://adapter.example", listing: adapter.cfg.listingId, key: bizplugKey, handle: adapter.handle, contract: "identity/1" });

// 1. The business connects: it trusts one issuer, for one claim.
const connected = await bizplug.call("POST", "/v1/connect", { body: { fields: { issuers: [{ iss: ISSUER, keys: [publicJwk(issuerKey)], claims: ["age_over_21"] }] } } });
const token = connected.json.connection_token as string;
say(connected.status === 200, `the business connected: ${connected.json.label}`);

// 2. Long before: the issuer gave the person a credential, and the person let an agent book cars up to 500.00 USD for a week.
const credential = issueCredential(issuerKey, { iss: ISSUER, sub: "person-8841", holder: personKey, claims: { age_over_21: true }, expires: Date.now() + 365 * DAY });
const delegation = delegate(personKey, { credential, agent: agentKey, audience: PLUGIN, actions: ["book_car"], maxAmount: { amount_minor: 50_000, currency: "USD" }, now: Date.now(), expires: Date.now() + 7 * DAY });

// 3. The agent calls book_car. BizPlug asks the adapter for a challenge and hands it to the agent.
const ask = (amount: number) => bizplug.call("POST", "/v1/challenge", { token, body: { request_id: `bpreq_${Date.now()}`, audience: PLUGIN, claims: ["age_over_21"], action: { name: "book_car", amount_minor: amount, currency: "USD" } } });
const challenge = (await ask(30_000)).json;
say(Boolean(challenge.nonce), `challenge: prove ${challenge.claims.join(", ")} from ${challenge.issuers.join(", ")} to ${challenge.action.name} for 300.00 USD`);

// 4. The agent signs the challenge and sends its three documents; BizPlug passes them on.
const answer = (nonce: string) => ({ nonce, credential, delegation, presentation: present(agentKey, { delegation, audience: PLUGIN, nonce, now: Date.now() }) });
const first = answer(challenge.nonce);
const verified = (await bizplug.call("POST", "/v1/verify", { token, body: first })).json;
const signature = verifyJws(verified.signature?.jws, { keys: [adapter.cfg.publicKey] });
say(verified.verified === true && signature.ok, `verified: claims ${JSON.stringify(verified.result?.claims)}, signed by the adapter, good until ${verified.result?.valid_until}`);
say(!JSON.stringify(verified).includes("person-8841"), `the plug-in knows the person as ${String(verified.result?.subject).slice(0, 12)}…, not by the issuer's own id`);

// 5. What is refused.
const replay = (await bizplug.call("POST", "/v1/verify", { token, body: first })).json;
say(replay.reason === "unknown_challenge", `the same presentation a second time: ${replay.reason}`);
const dear = (await ask(90_000)).json;
const over = (await bizplug.call("POST", "/v1/verify", { token, body: answer(dear.nonce) })).json;
say(over.reason === "amount_not_allowed", `900.00 USD with a 500.00 USD delegation: ${over.reason}`);
const third = (await ask(30_000)).json;
const stranger = key();
const stolen = (await bizplug.call("POST", "/v1/verify", { token, body: { ...answer(third.nonce), presentation: present(stranger, { delegation, audience: PLUGIN, nonce: third.nonce, now: Date.now() }) } })).json;
say(stolen.reason === "not_delegated", `another agent with a copy of the credential and the delegation: ${stolen.reason}`);
