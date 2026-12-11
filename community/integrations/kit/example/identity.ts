/**
 * A whole identity/1 adapter (DRAFT). A business connects by naming the issuers it trusts; the kit does the checking.
 *
 *   node example/identity.ts --dev
 */
import { createIdentityApp, createKit, json, loadKitConfig, main, readIssuers, type AdapterModule, type IdentityConnection } from "../src/index.ts";

export const identity: AdapterModule = {
  id: "identity-example",
  create(env, deps) {
    const cfg = loadKitConfig(env, { id: "identity-example", tokenPrefix: "idn" });
    const kit = createKit<IdentityConnection>(cfg, deps);
    const label = (n: number) => `${n} trusted issuer${n === 1 ? "" : "s"}`;
    const handle = createIdentityApp(kit, {
      async connect(body) {
        const issuers = readIssuers((body.fields as { issuers?: unknown } | undefined)?.issuers);
        return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), issuers }), label: label(issuers.length) });
      },
      status: async (conn) => json(200, { ok: true, label: label(conn.issuers.length), billing: { state: "free" } }),
    });
    return { cfg, handle, contract: "identity/1" };
  },
};

if (import.meta.main) await main([identity]);
