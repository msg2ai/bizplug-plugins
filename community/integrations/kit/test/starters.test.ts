/**
 * `node bin/new.ts <id> --contract <c>` for every contract with a starter (starters/<c>/starter.json): the copy carries
 * its own name and nobody else's, its tests pass, its demo answers everything BizPlug needs, and its draft listing
 * names the contract and the industry folder it was made in. stay/1's starter has its own, closer test
 * (starter.test.ts).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const NEW = fileURLToPath(new URL("../bin/new.ts", import.meta.url));
const STARTERS = fileURLToPath(new URL("../starters/", import.meta.url));
const room = mkdtempSync(join(tmpdir(), "bizplug-starters-"));
after(() => rmSync(room, { recursive: true, force: true }));

const env = (() => {
  const e = { ...process.env };
  delete e.NODE_TEST_CONTEXT;
  delete e.PORT;
  return e;
})();
const run = (args: string[], cwd = room) => spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 180_000 });
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? (name === ".dev" || name === "node_modules" ? [] : files(join(dir, name))) : [join(dir, name)]));

type Manifest = { contract: string; system: string; industry: string };
const starters = readdirSync(STARTERS)
  .filter((d) => existsSync(join(STARTERS, d, "starter.json")))
  .map((d) => ({ dir: d, manifest: JSON.parse(readFileSync(join(STARTERS, d, "starter.json"), "utf8")) as Manifest }));

test("every contract has a starter", () => {
  assert.deepEqual(starters.map((s) => s.manifest.contract).sort(), ["activity/1", "appt/1", "order/1", "quote/1", "rental/1", "stay/1", "table/1", "track/1"]);
});

for (const { dir, manifest } of starters.filter((s) => s.manifest.contract !== "stay/1")) {
  test(`new --contract ${manifest.contract}: an adapter that passes its own tests and its demo`, () => {
    const id = `acme-${dir.replace(/-1$/, "")}`;
    const out = join(room, manifest.industry, id);
    const made = run([NEW, id, "--contract", manifest.contract, "--name", "Acme & Co", "--dir", out]);
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, new RegExp(`for Acme & Co, \\d+ files`));

    for (const f of files(out)) assert.doesNotMatch(readFileSync(f, "utf8"), /starter|STARTER_|\bstr_/i, f);
    assert.ok(!existsSync(join(out, "starter.json")), "the manifest stays in the kit");
    const listing = JSON.parse(readFileSync(join(out, "listing", `${id}.json`), "utf8"));
    assert.equal(listing.id, id);
    assert.equal(listing.contract, manifest.contract);
    assert.equal(listing.source, `https://github.com/msg2ai/bizplug-plugins/tree/main/community/integrations/${manifest.industry}/${id}`);

    const tests = run(["--test", "--test-reporter=tap", ...readdirSync(join(out, "test")).filter((f) => f.endsWith(".test.ts")).map((f) => join("test", f))], out);
    assert.equal(tests.status, 0, tests.stdout.slice(-3000));
    assert.match(tests.stdout, /# fail 0/);

    const demo = run(["scripts/demo.ts"], out);
    assert.equal(demo.status, 0, demo.stdout.slice(-3000) + demo.stderr.slice(-2000));
    assert.match(demo.stdout, /Everything BizPlug needs answered\./);
    assert.doesNotMatch(demo.stdout, /FAIL/);
  });
}
