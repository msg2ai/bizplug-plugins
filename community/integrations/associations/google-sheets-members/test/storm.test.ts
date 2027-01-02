/** Hundreds of questions while somebody drags, sorts, inserts and renames between any two calls to Google. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cell } from "./google.ts";
import { MEMBER_HEADINGS, chamber, makeApp, member, request, tabOf } from "./helpers.ts";

const MEMBERS = 24;

test("while the spreadsheet is edited all the time, no answer is about somebody else and nothing private comes out", async () => {
  let seed = 7;
  const dice = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * n);
  const sheet = chamber();
  const list = tabOf(sheet, "Members");
  const requests = tabOf(sheet, "Requests");
  list.rows.length = 1;
  for (let i = 0; i < MEMBERS; i++)
    list.rows.push(member({ "Member number": 5000 + i, Email: `p${i}@private.example`, Company: `Company ${i}`, Level: `Level ${i}`, Status: "Active", "List in directory": i % 2 === 0, "Home address": "SECRET", Notes: "SECRET", "Public email": `info${i}@open.example`, About: `About ${i}` }));
  const app = makeApp({ sheet });
  const token = await app.connect();

  const shuffle = (rows: Cell[][]) => {
    for (let i = rows.length - 1; i > 1; i--) {
      const j = 1 + dice(i);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
  };
  const drag = (from: number, to: number) =>
    list.rows.forEach((r) => {
      while (r.length <= Math.max(from, to)) r.push(null);
      r.splice(to, 0, ...r.splice(from, 1));
    });
  const edits = [
    () => drag(dice(MEMBER_HEADINGS.length), dice(MEMBER_HEADINGS.length)),
    () => shuffle(list.rows),
    () => shuffle(requests.rows),
    () => (list.title = `Members ${dice(1000)}`),
    () => (list.rows.length < MEMBERS + 10 ? list.rows.splice(1 + dice(MEMBERS), 0, []) : list.rows.splice(1, list.rows.length, ...list.rows.slice(1).filter((r) => r.length))),
  ];
  let edited = 0;
  const calls = app.google.calls;
  calls.push = (...c) => {
    if (dice(4) === 0) {
      edits[dice(edits.length)]();
      edited++;
    }
    return Array.prototype.push.apply(calls, c);
  };

  let answered = 0;
  for (let i = 0; i < 600; i++) {
    app.time.advance(2 * 60_000);
    const n = dice(MEMBERS);
    if (i % 3 === 0) {
      const r = await app.bizplug.call("GET", "/v1/directory", { token });
      assert.ok(!/SECRET|@private/.test(r.text), r.text);
      for (const l of r.json.listings ?? []) {
        const k = Number(l.name.split(" ")[1]);
        assert.deepEqual([k % 2, l.description, l.email], [0, `About ${k}`, `info${k}@open.example`]);
      }
      answered += r.status === 200 ? 1 : 0;
    } else if (i % 3 === 1) {
      const right = dice(2) === 0;
      const r = await app.bizplug.call("POST", "/v1/lookup", { token, body: { reference: String(5000 + n), verifier: { email: `p${right ? n : (n + 1) % MEMBERS}@private.example` } } });
      if (r.json.found) assert.deepEqual([right, r.json.level], [true, `Level ${n}`]);
      answered += r.status === 200 ? 1 : 0;
    } else {
      const body = request({ request_id: `bpreq_storm${1000 + i}`, message: `message ${i}` });
      const [a, b] = [await app.bizplug.call("POST", "/v1/request", { token, body }), await app.bizplug.call("POST", "/v1/request", { token, body })];
      const mine = () => requests.rows.filter((r) => r.includes(`message ${i}`));
      if (a.status !== 200) continue;
      answered++;
      assert.deepEqual([mine().length, b.json.id], [1, a.json.id]);
      const marked = () => requests.rows.filter((r) => r.includes("Withdrawn")).length;
      const before = marked();
      const w = await app.bizplug.call("DELETE", `/v1/request/${a.json.id}`, { token });
      if (w.status === 200) assert.deepEqual([mine()[0].includes("Withdrawn"), marked()], [true, before + 1]);
    }
  }
  assert.ok(edited > 300, `only ${edited} edits`);
  assert.ok(answered > 550, `only ${answered} of 600 answered`);
});
