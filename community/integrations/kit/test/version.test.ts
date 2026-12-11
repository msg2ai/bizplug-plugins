/** The kit's version is said in three places, and they agree. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { KIT_VERSION } from "../src/index.ts";

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("version: package.json, KIT_VERSION and the first entry of CHANGELOG.md are the same", () => {
  assert.match(KIT_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(JSON.parse(read("package.json")).version, KIT_VERSION);
  const first = read("CHANGELOG.md").match(/^## (\d+\.\d+\.\d+) \((\d{4}-\d{2}-\d{2})\)$/m);
  assert.ok(first, "CHANGELOG.md has an entry headed: ## <version> (<date>)");
  assert.equal(first[1], KIT_VERSION);
});

test("version: COMPATIBILITY.md says which plug-ins this kit works with, and names every contract the kit has", () => {
  const page = read("COMPATIBILITY.md");
  assert.ok(page.includes(`| ${KIT_VERSION} | `), `COMPATIBILITY.md has a row for kit ${KIT_VERSION}`);
  for (const contract of ["stay/1", "order/1", "table/1", "appt/1", "quote/1", "activity/1", "rental/1", "track/1", "payment/1", "identity/1", "lead/1"]) {
    assert.ok(page.includes(`[\`${contract}\`]`), `COMPATIBILITY.md names ${contract}`);
  }
});
