/**
 * A whole lead/1 adapter (DRAFT), for reading. Its system is a stand-in kept in this process ("Cardfile"): a real
 * adapter makes the same two moves in a CRM or a help desk, on the business's own account: find the person by
 * email or make their record, then add the message to it.
 *
 *   node example/lead.ts --dev
 */
import { randomBytes } from "node:crypto";
import { bad, createKit, createLeadApp, json, loadKitConfig, main, type AdapterModule, type Kit, type Lead } from "../src/index.ts";

type Card = { id: string; name: string; email: string; phone?: string; messages: string[] };

/** The stand-in system: people by email, each with the messages left for them. One key opens it: `demo-key`. */
export class Cardfile {
  readonly cards: Card[] = [];
  find(email: string): Card | undefined {
    return this.cards.find((c) => c.email.toLowerCase() === email.toLowerCase());
  }
  add(lead: Lead): Card {
    const card = { id: `card_${randomBytes(9).toString("base64url")}`, name: lead.customer.name, email: lead.customer.email, ...(lead.customer.phone ? { phone: lead.customer.phone } : {}), messages: [] };
    this.cards.push(card);
    return card;
  }
}

type Connection = { key: string };

export function cardfileAdapter(options: { cardfile?: Cardfile; made?: (kit: Kit<Connection>, cardfile: Cardfile) => void } = {}): AdapterModule {
  return {
    id: "lead-example",
    create(env, deps) {
      const cfg = loadKitConfig(env, { id: "lead-example", tokenPrefix: "led" });
      const kit = createKit<Connection>(cfg, deps);
      const cardfile = options.cardfile ?? new Cardfile();
      options.made?.(kit, cardfile);
      const handle = createLeadApp<Connection>(kit, {
        async connect(body) {
          const key = String((body.fields as { key?: unknown } | undefined)?.key ?? "");
          if (key !== "demo-key") throw bad("That key is not a Cardfile key.");
          return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), key }), label: "Cardfile" });
        },
        status: async () => json(200, { ok: true, label: "Cardfile", billing: { state: "free" } }),
        async deliver(_conn, lead) {
          // Found by email first: a person who is already there keeps every field they have.
          const before = cardfile.find(lead.customer.email);
          const card = before ?? cardfile.add(lead);
          card.messages.push(`${lead.source}\n${lead.message}\nAgreed: ${lead.consent.statement} (${lead.consent.confirmed_at})`);
          return { reference: card.id, record: before ? "matched" : "created" };
        },
      });
      return { cfg, handle, contract: "lead/1" };
    },
  };
}

export const lead = cardfileAdapter();

if (import.meta.main) await main([lead]);
