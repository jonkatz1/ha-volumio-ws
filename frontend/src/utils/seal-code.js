/**
 * A pairing code, encrypted so that only this player can read it: RSA-OAEP with SHA-256 to the key in
 * its GET /api/cloud (plugin/index.js makePairKey). The player's page is plain http, where the browser
 * offers no crypto.subtle; the hash is @noble/hashes, the rest is RFC 8017 §7.1.1.
 */
import { sha256 } from "@noble/hashes/sha2";

const SIZE = 256; // a 2048-bit modulus
const HASH = 32;

const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const toBigInt = (bytes) => BigInt("0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""));

/** XOR `bytes` with the MGF1 mask of `seed`. */
function mask(bytes, seed) {
  const block = new Uint8Array(seed.length + 4);
  block.set(seed);
  let hash;
  return bytes.map((b, i) => {
    if (i % HASH === 0) {
      block[seed.length + 3] = i / HASH;
      hash = sha256(block);
    }
    return b ^ hash[i % HASH];
  });
}

/** `code` for the player whose base64 modulus is `pairKey`; throws when that is not a key. */
export function sealCode(code, pairKey) {
  const n = fromBase64(pairKey);
  if (n.length !== SIZE || n[0] < 128) throw new Error("sealCode: not a pairing key");
  const message = new TextEncoder().encode(code.replace(/[^A-Za-z0-9]/g, "").slice(0, 33));
  // DB = hash of the empty label, zeros, 1, message
  const data = new Uint8Array(SIZE - HASH - 1);
  data.set(sha256(new Uint8Array()));
  data[data.length - message.length - 1] = 1;
  data.set(message, data.length - message.length);
  const seed = crypto.getRandomValues(new Uint8Array(HASH));
  const maskedData = mask(data, seed);
  const block = toBigInt([0, ...mask(seed, maskedData), ...maskedData]);
  const modulus = toBigInt(n);
  let sealed = block;
  for (let i = 0; i < 16; i++) sealed = (sealed * sealed) % modulus;
  sealed = (sealed * block) % modulus; // block ** 65537
  const hex = sealed.toString(16).padStart(SIZE * 2, "0");
  return toBase64(Uint8Array.from({ length: SIZE }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16)));
}
