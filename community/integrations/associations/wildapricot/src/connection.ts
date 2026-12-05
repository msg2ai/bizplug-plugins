/**
 * Connecting a Wild Apricot account (`connect.kind: "fields"`): the admin's API key, checked by getting a token and
 * reading the account, and the few settings that decide what the plug-in shows, each checked against the account's
 * own field definitions. Everything is sealed into the connection token: nothing is kept here.
 */
import { AdapterError, bad } from "../../../kit/src/index.ts";
import { publicField } from "./privacy.ts";
import { WaError, type WaClient, type WaField } from "./wildapricot.ts";

export type Connection = {
  /** The organization's Wild Apricot API key. */
  apiKey: string;
  accountId: number;
  accountName: string;
  /** The member group whose members are listed in the directory. Absent: no directory. */
  groupId?: number;
  /** Field names (as Wild Apricot names them) for the directory's category, description and website. Each is Public. */
  fields: { category?: string; description?: string; website?: string };
  /** The admin-only text field every request is written to. Absent: the plug-in takes no requests. */
  notesField?: string;
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** The field a setting names, by its name or system code, as the account defines it. */
const find = (fields: WaField[], name: string) => fields.find((f) => f.FieldName?.toLowerCase() === name.toLowerCase() || f.SystemCode === name);

/** The fields of POST /v1/connect, checked against the account. `client` is made with the key. */
export async function connectAccount(body: Record<string, unknown>, clientFor: (apiKey: string) => WaClient): Promise<Connection> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const apiKey = text(f, "api_key");
  if (!apiKey || apiKey.length > 200 || /\s/.test(apiKey)) throw bad("A Wild Apricot API key is required.");
  const client = clientFor(apiKey);
  let accounts;
  try {
    accounts = await client.accounts();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Wild Apricot refused this API key.");
    if (e instanceof WaError) throw bad(`Wild Apricot did not accept this API key (${e.status}).`);
    throw e;
  }
  if (!Array.isArray(accounts) || accounts.length !== 1 || typeof accounts[0]?.Id !== "number") throw bad("This API key must open exactly one Wild Apricot account.");
  const account = accounts[0];
  const id = account.Id;
  const defs = await client.contactFields(id);
  const out: Connection = { apiKey, accountId: id, accountName: (account.Name ?? `Account ${id}`).slice(0, 80), fields: {} };

  // Directory: an explicit opt-in group, and only fields the organization made Public.
  const groupName = text(f, "directory_group");
  if (groupName) {
    const groups = await client.groups(id);
    const g = (Array.isArray(groups) ? groups : []).find((x) => typeof x.Name === "string" && x.Name.trim().toLowerCase() === groupName.toLowerCase());
    if (!g) throw bad(`No member group is called "${groupName.slice(0, 60)}" in this account. Make one with the members who agree to be listed, or leave the field empty for no directory.`);
    out.groupId = g.Id;
  }
  for (const k of ["category", "description", "website"] as const) {
    const name = text(f, `${k}_field`);
    if (!name) continue;
    if (!out.groupId) throw bad(`${k}_field is for the directory: give directory_group too.`);
    const def = find(defs, name);
    if (!def) throw bad(`No contact field is called "${name.slice(0, 60)}".`);
    if (!publicField(def)) throw bad(`The field "${def.FieldName}" is not Public in Wild Apricot, so it cannot be shown in the directory. Make it Public there, or leave ${k}_field empty.`);
    out.fields[k] = def.FieldName;
  }

  // Enquiries: an admin-only text field to write them to. By default the account's Notes field, when there is one.
  const notesName = text(f, "notes_field");
  const notes = notesName ? find(defs, notesName) : find(defs, "Notes");
  if (notesName && !notes) throw bad(`No contact field is called "${notesName.slice(0, 60)}".`);
  if (notes) {
    const adminOnly = notes.AdminOnly === true || notes.Access === "Nobody";
    if (!adminOnly) {
      if (notesName) throw bad(`The field "${notes.FieldName}" can be seen by members or the public; enquiries need an admin-only field.`);
    } else if (notes.IsEditable === false || (notes.FieldType && notes.FieldType !== "String")) {
      if (notesName) throw bad(`The field "${notes.FieldName}" is not an editable text field.`);
    } else out.notesField = notes.FieldName;
  }
  return out;
}
