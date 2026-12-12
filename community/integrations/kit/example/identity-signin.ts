/**
 * A whole identity/1 adapter with a sign-in page (DRAFT, contracts/identity-1.md §8), for reading. Its identity
 * provider is a stand-in kept in this process ("Guild", a member system with two members): a real adapter sends the
 * person to a real provider instead, as ../../identity/oidc does for OpenID Connect.
 *
 *   node example/identity-signin.ts --dev
 */
import { bad, createIdentityApp, createKit, identitySessions, json, loadKitConfig, main, page, type AdapterModule, type IdentitySessions, type Kit, type ProfileField } from "../src/index.ts";

/** What the stand-in holds about a member. More than a result may ever carry: the kit passes on the fixed fields only. */
export const MEMBERS: Record<string, Record<string, unknown>> = {
  "m-100": { name: { given: "Ana", family: "Li" }, email: "ana@guild.example", email_verified: true, phone: "+1 (425) 555-0100", phone_verified: false, address: { line1: "1 Mill Lane", city: "Porto", country: "PT" }, locale: "pt_PT", birthdate: "1990-04-02", member: true },
  "m-200": { name: { given: "Bo" }, email: "bo@guild.example", email_verified: false, member: false },
};

type Connection = { key: string };
/** What the page hands over: which member signed in, and which of the asked fields they agreed to share. */
export type Proof = { member: string; share: ProfileField[] };

export function guildAdapter(options: { made?: (kit: Kit<Connection>, sessions: IdentitySessions<null, Proof>) => void; hosts?: string[]; pageUrl?: (base: string, id: string) => string } = {}): AdapterModule {
  return {
    id: "identity-signin-example",
    create(env, deps) {
      const cfg = loadKitConfig(env, { id: "identity-signin-example", tokenPrefix: "ids" });
      const kit = createKit<Connection>(cfg, deps);
      const sessions = identitySessions<null, Proof>(kit);
      options.made?.(kit, sessions);
      const handle = createIdentityApp<Connection, null, Proof>(kit, {
        async connect(body) {
          const key = String((body.fields as { key?: unknown } | undefined)?.key ?? "");
          if (key !== "demo-key") throw bad("That key is not a Guild key.");
          return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), key }), label: "Guild (stand-in)" });
        },
        status: async () => json(200, { ok: true, label: "Guild (stand-in)", billing: { state: "free" } }),
        session: {
          hosts: options.hosts,
          async open(_conn, request, session) {
            // The one claim this member system can prove.
            const unknown = request.claims.filter((c) => c !== "member");
            if (unknown.length) throw bad(`Guild cannot prove ${unknown.join(", ")}.`);
            return { url: (options.pageUrl ?? ((base, id) => `${base}/signin/${id}`))(kit.base, session.id), keep: null };
          },
          async result(_conn, _request, _keep, proof) {
            const m = MEMBERS[proof.member];
            if (!m) return { refused: "provider_refused" };
            // Asked of the member system now. A field the person did not agree to share is not handed to the kit.
            const profile = Object.fromEntries(Object.entries(m).filter(([k]) => proof.share.some((f) => k === f || k === `${f}_verified`)));
            return { issuer: "https://guild.example", sub: proof.member, claims: { member: m.member }, profile };
          },
        },
        // The stand-in's sign-in page. On a developer's machine only, `?as=m-100&share=name,email` signs in.
        async pages(_req, url, path) {
          const m = /^\/signin\/([A-Za-z0-9_-]{32})$/.exec(path);
          if (!m) return null;
          const s = await sessions.get(m[1]);
          if (!s) return page(404, "This sign-in page has expired. Go back and start again.");
          const forward = (to: string | null) => (to ? new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } }) : page(404, "This sign-in page has expired. Go back and start again."));
          if (cfg.local && url.searchParams.get("cancel") === "1") return forward(await sessions.cancel(m[1]));
          const as = url.searchParams.get("as");
          if (cfg.local && as) return forward(await sessions.finish(m[1], { member: as, share: s.request.profile.filter((f) => (url.searchParams.get("share") ?? "").split(",").includes(f)) }));
          return page(200, `Guild stand-in sign-in page. ${new URL(s.request.audience).hostname} asks for: ${[...s.request.claims, ...s.request.profile].join(", ") || "nothing but who you are"}.`);
        },
      });
      return { cfg, handle, contract: "identity/1" };
    },
  };
}

export const identitySignin = guildAdapter();

if (import.meta.main) await main([identitySignin]);
