/**
 * A connection's Lightspeed tokens: the one thing this adapter must remember about a restaurant. K-Series access
 * tokens live 25 minutes; a refresh token (with offline_access) 40 days, and it is single use: each renewal gives a
 * new one and the one before stops working (Authorization guide, "Refreshing the Token"). So the pair is kept sealed in
 * the store under the connection's id, renewed by one caller at a time among every instance that shares the store,
 * and written before it is used.
 */
import { AdapterError, type FetchLike, type Kit } from "../../../kit/src/index.ts";
import type { OAuthClient } from "./config.ts";
import { Refused, requestTokens, type Issued } from "./system.ts";

export type Saved = { access: string; accessExpiresAt: number; refresh: string; refreshExpiresAt: number };

/** Renewed this long before the access token ends. */
const EARLY_MS = 60_000;
/** A claim to renew ends by itself after this long. */
const CLAIM_MS = 15_000;
/** How long a call waits for another instance's renewal, and how often it looks. */
const WAIT_MS = 3_000;
const POLL_MS = 150;
/** Kept a little longer than the refresh token lives: after that it could renew nothing. */
const SLACK_MS = 86_400_000;

export const savedOf = (t: Issued, now: number): Saved => ({ access: t.access, accessExpiresAt: now + t.expiresIn * 1000, refresh: t.refresh, refreshExpiresAt: now + t.refreshExpiresIn * 1000 });

export function createTokens<T extends object>(kit: Kit<T>, oauth: OAuthClient, deps: { fetch: FetchLike; sleep?: (ms: number) => Promise<void> }) {
  const key = (id: string) => `oauth:${id}`;
  const running = new Map<string, Promise<string>>();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function read(id: string): Promise<Saved | null> {
    const text = await kit.secrets.get(key(id));
    if (text === null) return null;
    try {
      return JSON.parse(text) as Saved;
    } catch {
      return null;
    }
  }
  const write = (id: string, s: Saved, ttlMs = Math.max(60_000, s.refreshExpiresAt - kit.now() + SLACK_MS)) => kit.secrets.set(key(id), JSON.stringify(s), ttlMs);
  const forget = (id: string) => kit.store.delete(key(id));
  const gone = () => new AdapterError("unauthorized", "Lightspeed's access for this connection has ended; connect the restaurant again.");

  async function renew(id: string, had: string): Promise<string> {
    for (let waited = 0; ; waited += POLL_MS) {
      if (await kit.store.add(`renewing:${id}`, "1", CLAIM_MS)) {
        try {
          const s = await read(id);
          if (!s) throw gone();
          // Another caller renewed it meanwhile.
          if (s.access !== had && s.accessExpiresAt - EARLY_MS > kit.now()) return s.access;
          let issued: Issued;
          try {
            issued = await requestTokens(deps.fetch, oauth, { refreshToken: s.refresh });
          } catch (e) {
            if (e instanceof Refused) throw gone();
            throw e;
          }
          // A disconnection while this renewal ran: what it would write is not kept.
          if (await kit.revoked(id, { fresh: true })) throw gone();
          await write(id, savedOf(issued, kit.now()));
          return issued.access;
        } finally {
          await kit.store.delete(`renewing:${id}`);
        }
      }
      if (waited >= WAIT_MS) throw new AdapterError("upstream_unavailable", "Lightspeed's access for this connection is being renewed; try again shortly.", 5);
      await sleep(POLL_MS);
      const s = await read(id);
      if (s && s.access !== had && s.accessExpiresAt - EARLY_MS > kit.now()) return s.access;
    }
  }

  /** An access token for the connection; `force` renews it even before it ends (Lightspeed refused it). */
  async function access(id: string, force = false): Promise<string> {
    const s = await read(id);
    if (!s) throw gone();
    if (!force && s.accessExpiresAt - EARLY_MS > kit.now()) return s.access;
    let r = running.get(id);
    if (!r) {
      r = renew(id, s.access).finally(() => running.delete(id));
      running.set(id, r);
    }
    return r;
  }

  return { read, write, forget, access };
}
