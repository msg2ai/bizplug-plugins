/**
 * Signed offers for the contracts after stay/1 (DRAFTS: contracts/<contract>-1.md for order, table, appt, quote,
 * rental and activity; track/1 signs no offer). stay/1's offer is a Vacation Rental Protocol offer and keeps its own
 * helpers (kit.offers). These follow the same rules with a shape of
 * their own: signed with the adapter's key (the JWKS at `<base_url>/.well-known/jwks.json`), valid at most 15
 * minutes, `canonical_domain` the base_url's host, `node_id` the listing's id, and an `offer_id` that carries, sealed,
 * the connection it was made for and whatever the adapter needs again (kit.offers.id). Nothing is stored.
 */
import { signJws, verifyJws } from "./jws.ts";
import { bad } from "./errors.ts";
import { isoSeconds } from "./stay.ts";
import type { Conn, Kit } from "./kit.ts";

/** stay/1 §6.1, and the same in every contract: an offer is valid at most this long. */
const MAX_OFFER_MS = 15 * 60_000;

/** Every contract's offer kind, and the contract it belongs to. A new contract that signs offers adds its kind here. */
export const OFFER_CONTRACTS = {
  order_offer: "order/1",
  table_offer: "table/1",
  appt_offer: "appt/1",
  quote_offer: "quote/1",
  rental_offer: "rental/1",
  activity_offer: "activity/1",
} as const;
export type OfferKind = keyof typeof OFFER_CONTRACTS;

/** What a refused offer is called in the 400 BizPlug reads: quote/1's offers are estimates a request is made from. */
const WORDS: Partial<Record<OfferKind, { noun: string; usable: string }>> = { quote_offer: { noun: "an estimate", usable: "a request can be made from" } };
const DEFAULT_WORDS = { noun: "a quote", usable: "that can be ordered" };

export type SignedContractOffer<K extends OfferKind = OfferKind> = { kind: `signed_${K}`; protocol_version: "0.1"; offer: Record<string, unknown>; signature: { jws: string } };

/** Canonical JSON: keys sorted at every level, so two readings of the same request compare equal. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export function contractOffers<T extends object, K extends OfferKind = OfferKind>(kit: Kit<T>, kind: K) {
  const { cfg } = kit;
  if (!Object.hasOwn(OFFER_CONTRACTS, kind)) throw new Error(`${kind} is not an offer kind of any contract (offers.ts OFFER_CONTRACTS).`);
  const words = WORDS[kind] ?? DEFAULT_WORDS;
  return {
    /**
     * The part of an offer the contract fixes, for `request` (what was asked, as the kit read it): who signs it, for
     * which listing, from when until when (ten minutes unless `validMs` says otherwise, never more than fifteen) and a
     * new offer id for this connection. The adapter adds what was priced or found.
     */
    draft(conn: Conn<T>, request: object, options: { keep?: unknown; validMs?: number } = {}): Record<string, unknown> {
      const made = kit.now();
      return {
        kind,
        protocol_version: "0.1",
        contract: OFFER_CONTRACTS[kind],
        canonical_domain: cfg.baseUrl.hostname,
        node_id: cfg.listingId,
        offer_id: kit.offers.id(conn, options.keep ?? null),
        generated_at: isoSeconds(made),
        valid_until: isoSeconds(made + Math.min(Math.max(options.validMs ?? 10 * 60_000, 1000), MAX_OFFER_MS)),
        request,
        agent_permission: { may_quote_as_official_direct_offer: true },
      };
    },

    /** The envelope: the offer and its compact JWS over it, signed with the adapter's key. */
    sign(offer: Record<string, unknown>): SignedContractOffer<K> {
      if (offer.kind !== kind) throw new Error(`An offer of this kind is a ${kind}.`);
      return { kind: `signed_${kind}` as const, protocol_version: "0.1", offer, signature: { jws: signJws(offer, cfg.signingKey, cfg.publicKey.kid!) } };
    },

    /**
     * At the write call: the offer BizPlug sent back, when this adapter signed it, it is of this kind, it was made for
     * this connection and it signs `available: true`. Throws 400 otherwise. Whether it has expired is `expired`: a
     * repeat of a call that already placed it answers what it answered, also after the offer ran out (once.ts).
     */
    read<K = unknown>(conn: Conn<T>, jws: unknown): { offer: Record<string, unknown>; kept: K; key: string } {
      const v = verifyJws(jws, { keys: [cfg.publicKey] });
      const text = v.ok && typeof v.payload.offer_id === "string" ? kit.vault.openText("offer", v.payload.offer_id) : null;
      if (!v.ok || text === null || v.payload.kind !== kind) throw bad(`offer is not ${words.noun} this adapter signed.`);
      let inside: unknown;
      try {
        inside = JSON.parse(text);
      } catch {
        inside = null;
      }
      if (!Array.isArray(inside) || inside[0] !== conn.id) throw bad(`offer is not ${words.noun} for this connection.`);
      if ((v.payload.availability as { available?: unknown } | undefined)?.available !== true) throw bad(`offer is not ${words.noun} ${words.usable}.`);
      return { offer: v.payload, kept: inside[1] as K, key: kit.offers.key(v.payload.offer_id as string) };
    },

    /** True once the offer's signed `valid_until` has passed. */
    expired: (offer: Record<string, unknown>): boolean => kit.offers.validUntil(offer) <= kit.now(),

    /** True when what BizPlug asks to place is what the offer was signed for (compared as canonical JSON). */
    same(offer: Record<string, unknown>, request: object): boolean {
      return canonical(offer.request) === canonical(request);
    },
  };
}
