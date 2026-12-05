/**
 * The person an order or a table reservation is for (order/1 and table/1 drafts, contracts/): what BizPlug sends only
 * on the write call, after the customer confirmed it in the chat. The same rules as stay/1's guest (stay.ts
 * `readGuest`), under the field name `customer`.
 */
import { bad } from "./errors.ts";

export type Customer = { name: string; email: string; phone?: string };

const clean = (x: unknown, max: number) => (typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * `body.customer`, one line of plain text each and no longer than the contracts send them (name 120, email 200,
 * phone 40). A name and an email address are required; `phone` too when `phoneRequired` (a restaurant may need to
 * call about a pickup).
 */
export function readCustomer(body: Record<string, unknown>, options: { phoneRequired?: boolean } = {}): Customer {
  const c = body.customer && typeof body.customer === "object" && !Array.isArray(body.customer) ? (body.customer as Record<string, unknown>) : {};
  const name = clean(c.name, 120);
  const email = clean(c.email, 200);
  const phone = clean(c.phone, 40);
  if (!name) throw bad("customer.name is required.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("customer.email must be an email address.");
  if (options.phoneRequired && !/\d{6,}/.test(phone.replace(/[\s().-]/g, ""))) throw bad("customer.phone is required.");
  return { name, email, ...(phone ? { phone } : {}) };
}

/** A note a customer typed (an allergy, "no onions"): one paragraph of plain text, at most `max` characters, or "". */
export const readNote = (v: unknown, max = 140): string => clean(typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ") : v, max);
