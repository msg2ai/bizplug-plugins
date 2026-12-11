/**
 * The other side of identity/1: what an issuer, a person's wallet and an agent each sign. For agent builders, tests
 * and demos. An adapter never needs it, and never holds any of these private keys.
 */
import type { KeyObject } from "node:crypto";
import { signJws, publicJwk } from "./jws.ts";
import { CREDENTIAL_TYP, DELEGATION_TYP, PRESENTATION_TYP, hashOf } from "./identity.ts";

const seconds = (ms: number) => Math.floor(ms / 1000);
const sign = (payload: unknown, key: KeyObject, typ: string) => signJws(payload, key, publicJwk(key).kid!, typ);

/** An issuer says what is true about a person, and names the person's key. `key` is the issuer's private key. */
export function issueCredential(key: KeyObject, c: { iss: string; sub: string; holder: KeyObject; claims: Record<string, boolean>; expires: number }): string {
  return sign({ iss: c.iss, sub: c.sub, claims: c.claims, cnf: { jwk: publicJwk(c.holder) }, exp: seconds(c.expires) }, key, CREDENTIAL_TYP);
}

/** The person lets an agent act at one plug-in. `key` is the person's private key. */
export function delegate(key: KeyObject, d: { credential: string; agent: KeyObject; audience: string; actions: string[]; maxAmount?: { amount_minor: number; currency: string }; now: number; expires: number }): string {
  return sign(
    { credential_hash: hashOf(d.credential), cnf: { jwk: publicJwk(d.agent) }, aud: d.audience, actions: d.actions, ...(d.maxAmount ? { max_amount: d.maxAmount } : {}), iat: seconds(d.now), exp: seconds(d.expires) },
    key,
    DELEGATION_TYP,
  );
}

/** The agent answers one challenge. `key` is the agent's private key. */
export function present(key: KeyObject, p: { delegation: string; audience: string; nonce: string; now: number }): string {
  return sign({ nonce: p.nonce, aud: p.audience, delegation_hash: hashOf(p.delegation), iat: seconds(p.now) }, key, PRESENTATION_TYP);
}
