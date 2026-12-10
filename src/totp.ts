/**
 * RFC 6238 TOTP (SHA-1, 6 digits, 30 s), for vaults that hand over a seed instead of a code
 * (Bitwarden Secrets Manager, macOS keychain, or environment). GitHub, Linear, Slack and Google
 * authenticator seeds all use these defaults. The seed is the base32 string a site shows under
 * "can't scan the QR code".
 */
import { createHmac } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(input: string): Buffer {
  const s = input.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("totp: the seed is not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function hotp(key: Buffer, counter: number, digits = 6, algo: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/** The code for `seed` (base32) at `nowMs`. */
export function totp(seed: string, nowMs = Date.now(), step = 30, digits = 6): string {
  return hotp(base32Decode(seed), Math.floor(nowMs / 1000 / step), digits);
}
