/** Smoobu's HMAC signature and query, as its documentation (docs.smoobu.com, Authentication) writes them. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { queryOf, rfc3986, signature } from "../src/smoobu.ts";

test("the canonical string is the documentation's: seven lines, no closing newline, the empty body's hash on a GET", () => {
  const h = signature({ method: "GET", path: "/api/reservations", query: "from=2026-04-01&to=2026-04-10", body: "", apiKey: "K", apiSecret: "S", timestamp: "2026-04-01T12:00:00Z", nonce: "n-1" });
  const canonical = "GET\n/api/reservations\nfrom=2026-04-01&to=2026-04-10\n2026-04-01T12:00:00Z\nn-1\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nK";
  assert.equal(h["x-signature"], createHmac("sha256", "S").update(canonical).digest("base64"));
  assert.deepEqual([h["x-api-key"], h["x-timestamp"], h["x-nonce"]], ["K", "2026-04-01T12:00:00Z", "n-1"]);
  // A POST without a query keeps an empty line for it.
  const post = signature({ method: "POST", path: "/api/reservations", query: "", body: "{}", apiKey: "K", apiSecret: "S", timestamp: "t", nonce: "n" });
  const body = "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"; // sha256("{}")
  assert.equal(post["x-signature"], createHmac("sha256", "S").update(`POST\n/api/reservations\n\nt\nn\n${body}\nK`).digest("base64"));
});

test("the query is sorted and RFC 3986 encoded: a space is %20, [] is %5B%5D", () => {
  assert.equal(queryOf([["to", "2026-04-10"], ["from", "2026-04-01"]]), "from=2026-04-01&to=2026-04-10");
  assert.equal(queryOf([["start_date", "a b"], ["apartments[]", "2"], ["apartments[]", "10"]]), "apartments%5B%5D=10&apartments%5B%5D=2&start_date=a%20b");
  assert.equal(rfc3986("it's (ok)*!"), "it%27s%20%28ok%29%2A%21");
});
