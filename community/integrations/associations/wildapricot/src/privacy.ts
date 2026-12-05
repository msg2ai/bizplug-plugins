/**
 * What of a Wild Apricot contact may be shown in a public directory, and nothing more.
 *
 * Two of Wild Apricot's own settings decide it (the 9.14 OpenAPI):
 *   - each field's `Access` (ContactFieldDescription): `Public` is "visible to anyone who has access to members
 *     directory", `Members` only to members, `Nobody` only to administrators; `AdminOnly` fields never;
 *   - each member's own restriction of a field (`FieldValues[].CustomAccessLevel`: `AdminOnly`, `Member` or `Public`).
 * A value is shown only when its field is Public and not admin-only, AND the member has not restricted it below
 * Public. A field this adapter does not know (no definition) is never shown. On top of that, only members in the
 * member group the organization names at connect are listed at all (an explicit opt-in), and only while their
 * membership is active.
 */
import { cap, plain } from "../../../kit/src/index.ts";
import type { WaContact, WaField, WaFieldValue } from "./wildapricot.ts";

/** The field definitions by name and by system code. */
export type FieldIndex = { byName: Map<string, WaField>; byCode: Map<string, WaField> };

export function indexFields(fields: WaField[]): FieldIndex {
  const byName = new Map<string, WaField>();
  const byCode = new Map<string, WaField>();
  for (const f of fields) {
    if (!f || typeof f.FieldName !== "string") continue;
    byName.set(f.FieldName.toLowerCase(), f);
    if (typeof f.SystemCode === "string" && f.SystemCode) byCode.set(f.SystemCode, f);
  }
  return { byName, byCode };
}

/** True when the field's definition lets anyone with access to the directory see it. */
export const publicField = (f: WaField | undefined): boolean => Boolean(f) && f!.Access === "Public" && f!.AdminOnly !== true;

/** The field a value belongs to: by system code first (names may be renamed), then by name. */
const defOf = (idx: FieldIndex, v: WaFieldValue) => (v.SystemCode && idx.byCode.get(v.SystemCode)) || (v.FieldName ? idx.byName.get(v.FieldName.toLowerCase()) : undefined);

/** A field value as one line of text: a choice's label, several labels joined, a text; "" for anything else. */
export function textOf(v: unknown, max: number): string {
  if (typeof v === "string") return plain(v, max);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { Label?: unknown }).Label === "string") return plain((v as { Label: string }).Label, max);
  if (Array.isArray(v)) return cap(v.map((x) => textOf(x, max)).filter(Boolean).join(", "), max);
  return "";
}

/**
 * The value of one field of a contact, only when it may be shown publicly; "" otherwise. `which` is a field name
 * (as the organization typed it at connect) or a system code.
 */
export function publicValue(c: WaContact, idx: FieldIndex, which: { name?: string; code?: string }, max: number): string {
  const def = which.code ? idx.byCode.get(which.code) : which.name ? idx.byName.get(which.name.toLowerCase()) : undefined;
  if (!publicField(def)) return "";
  const v = (c.FieldValues ?? []).find((x) => defOf(idx, x) === def);
  if (!v) {
    // The contact's shortcut properties (FirstName, Organization, Email...) carry the same value as the system field.
    const shortcut = which.code && ["FirstName", "LastName", "Organization", "Email"].includes(which.code) ? (c as Record<string, unknown>)[which.code] : undefined;
    return textOf(shortcut, max);
  }
  if (v.CustomAccessLevel !== undefined && v.CustomAccessLevel !== null && v.CustomAccessLevel !== "Public") return "";
  return textOf(v.Value, max);
}

/** A website as a link: https or http, no user or password; a bare host gets https. */
export function websiteOf(text: string): string {
  if (!text) return "";
  const withScheme = /^https?:\/\//i.test(text) ? text : /^[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(text) ? `https://${text}` : "";
  try {
    const u = new URL(withScheme);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? cap(u.toString(), 300) : "";
  } catch {
    return "";
  }
}

/** The settings that decide which fields a listing carries (connection.ts). */
export type ListingFields = { category?: string; description?: string; website?: string };

export type Listing = { id: string; name: string; category?: string; description?: string; website?: string; email?: string; phone?: string };

/**
 * One directory listing for a contact, with only what may be shown publicly, or null when it has no public name.
 * The name is the organization (a chamber's member business); a person's name only when both its parts are public.
 */
export function listingOf(c: WaContact, idx: FieldIndex, fields: ListingFields, id: string): Listing | null {
  const org = publicValue(c, idx, { code: "Organization" }, 120);
  const first = publicValue(c, idx, { code: "FirstName" }, 60);
  const last = publicValue(c, idx, { code: "LastName" }, 60);
  const name = org || (first && last ? `${first} ${last}` : "");
  if (!name) return null;
  const category = fields.category ? publicValue(c, idx, { name: fields.category }, 80) : "";
  const description = fields.description ? publicValue(c, idx, { name: fields.description }, 500) : "";
  const website = fields.website ? websiteOf(publicValue(c, idx, { name: fields.website }, 300)) : "";
  const emailText = publicValue(c, idx, { code: "Email" }, 200);
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailText) ? emailText : "";
  const phone = publicValue(c, idx, { code: "Phone" }, 40);
  return { id, name, ...(category ? { category } : {}), ...(description ? { description } : {}), ...(website ? { website } : {}), ...(email ? { email } : {}), ...(phone ? { phone } : {}) };
}

/** Membership states a directory lists: a member whose membership is running (a renewal pending is still a member). */
export const LISTED_STATES = new Set(["Active", "PendingRenewal", "PendingUpgrade"]);

/** True when the contact is archived (system field "Archived", code to verify) — never listed. */
export const archived = (c: WaContact): boolean => (c.FieldValues ?? []).some((v) => (v.SystemCode === "IsArchived" || v.FieldName === "Archived") && v.Value === true);
