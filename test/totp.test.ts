// npm test
// RFC 6238 appendix B vectors (SHA-1, seed "12345678901234567890"), 8 digits, and 6-digit truncation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, hotp, totp } from "../src/totp.js";

const SEED_ASCII = "12345678901234567890";
const SEED_B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("base32 decodes the RFC seed", () => {
  assert.equal(base32Decode(SEED_B32).toString("ascii"), SEED_ASCII);
  assert.equal(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").toString("ascii"), SEED_ASCII);
});

test("RFC 6238 vectors", () => {
  const key = Buffer.from(SEED_ASCII);
  for (const [t, want] of [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
  ] as const) {
    assert.equal(hotp(key, Math.floor(t / 30), 8), want, `t=${t}`);
  }
  assert.equal(totp(SEED_B32, 59_000), "287082");
});

test("refuses a seed that isn't base32", () => {
  assert.throws(() => base32Decode("not-base32!"), /base32/);
});
