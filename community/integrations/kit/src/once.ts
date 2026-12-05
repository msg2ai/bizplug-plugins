/**
 * One signed offer makes at most one order, reservation or booking, however often the write call is repeated and on
 * whichever instance (the rule example/adapter.ts writes out by hand for stay/1). A repeat answers what the first call
 * answered, also once the offer has expired; another method for the same offer is refused. `kit.store.add` is true for
 * exactly one caller, and its claim outlives the offer: an adapter that stops halfway leaves the claim behind, never
 * a second order.
 */
import { AdapterError, bad } from "./errors.ts";
import { getJson, setJson, type Kv } from "./store.ts";

/** How long an offer stays "already placed": longer than any offer is valid. */
export const CLAIM_MS = 24 * 3600_000;
/** How long an offer stays claimed when the system did not say whether it made the order. */
export const RETRY_MS = 2 * 60_000;

export type OnceOptions = {
  /** `offers.read(...).key`: a short name for the offer. */
  key: string;
  /** The method asked for (host_confirms, bizplug_checkout...): an offer is placed one way only. */
  method: string;
  /** True when the offer's time is up. Checked only when nothing was placed for it yet. */
  expired: boolean;
  /** Places it. Throw AdapterError("unavailable") only when certainly nothing was made: the offer may then be tried again. */
  work: () => Promise<Record<string, unknown>>;
  claimMs?: number;
  retryMs?: number;
  /** For the log, when an order was made but could not be recorded. */
  name?: string;
};

export async function placeOnce(store: Kv, o: OnceOptions): Promise<Record<string, unknown>> {
  const made = `made:${o.key}`;
  const answered = async () => {
    const before = await getJson<{ method: string; answer: Record<string, unknown> }>(store, made);
    if (!before) return null;
    if (before.method !== o.method) throw bad("This quote was already placed another way; ask for a new one.");
    return before.answer;
  };
  const earlier = await answered();
  if (earlier) return earlier;
  if (o.expired) throw bad("The quote has expired; ask for a new one.");
  if (!(await store.add(made, "", o.claimMs ?? CLAIM_MS))) {
    const meanwhile = await answered();
    if (meanwhile) return meanwhile;
    throw new AdapterError("upstream_unavailable", "This order is being placed; try again shortly.", 5);
  }
  let answer: Record<string, unknown>;
  try {
    answer = await o.work();
  } catch (e) {
    if (e instanceof AdapterError && (e.code === "unavailable" || e.code === "invalid_request")) {
      // Certainly nothing was made: the claim is given back.
      await store.delete(made).catch(() => undefined);
    } else {
      // The system did not say whether it made the order (a timeout, a broken answer): the claim is kept for a short
      // while, so a retry cannot place it twice, then the offer may be tried again.
      await store.set(made, "", o.retryMs ?? RETRY_MS).catch(() => undefined);
    }
    throw e;
  }
  // If this write fails the claim stays as it is: the order exists, and nothing places the offer again.
  await setJson(store, made, { method: o.method, answer }, o.claimMs ?? CLAIM_MS).catch(() => console.error(`${o.name ?? "adapter"}: an order was made but could not be recorded`));
  return answer;
}
