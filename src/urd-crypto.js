// End-to-end encryption between your computer and your phone.
//
// This one file runs unchanged in the phone's browser and in Node.js, so both
// ends use exactly the same code. It uses only the standard Web Crypto API.
//
//   Keys:     ECDH on P-256. Public keys travel as raw bytes, base64url.
//   Session:  ECDH shared secret -> HKDF-SHA-256 -> AES-GCM 256.
//   Message:  12-byte random IV, AES-GCM with the message kind as extra
//             authenticated data, sent as base64url(iv || ciphertext).
//   Check:    a 6-digit code from SHA-256 of both public keys, shown on both
//             screens, so a relay that swapped keys would be caught.
//
// The relay only ever sees ciphertext, so it can neither read requests nor
// forge an approval.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64u(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A new key pair. Pass extractable=true to be able to save the private key (Node). */
export async function generateKeyPair(extractable = false) {
  return subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, extractable, ["deriveBits"]);
}

export async function exportPublic(publicKey) {
  return b64u(await subtle.exportKey("raw", publicKey));
}

export async function importPublic(b64) {
  return subtle.importKey("raw", unb64u(b64), { name: "ECDH", namedCurve: "P-256" }, true, []);
}

export async function exportPrivateJwk(privateKey) {
  return subtle.exportKey("jwk", privateKey);
}

export async function importPrivateJwk(jwk) {
  return subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

/** The AES key both sides derive from their own private key and the other's public key. */
export async function sessionKey(myPrivate, theirPublicB64) {
  const theirs = await importPublic(theirPublicB64);
  const bits = await subtle.deriveBits({ name: "ECDH", public: theirs }, myPrivate, 256);
  const hkdfKey = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("urd-e2e-v1"), info: enc.encode("urd approvals") },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(key, kind, obj) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode("urd:" + kind) }, key, enc.encode(JSON.stringify(obj))),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return b64u(out);
}

/** Decrypt, or throw if the message was altered, is the wrong kind, or used another key. */
export async function open(key, kind, blob) {
  const bytes = unb64u(blob);
  const iv = bytes.slice(0, 12);
  const ct = bytes.slice(12);
  const pt = await subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode("urd:" + kind) }, key, ct);
  return JSON.parse(dec.decode(pt));
}

/**
 * The 6-digit code both screens show during pairing. It covers both keys and, when the phone
 * made one, its fingerprint key, so the relay can't swap any of them unnoticed.
 */
export async function verificationCode(pubA, pubB, fingerprintKey = "") {
  const [x, y] = [pubA, pubB].sort();
  const h = new Uint8Array(await subtle.digest("SHA-256", enc.encode(x + "." + y + (fingerprintKey ? "." + fingerprintKey : ""))));
  const n = ((h[0] << 24) >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3];
  const code = String(n % 1000000).padStart(6, "0");
  return code.slice(0, 3) + " " + code.slice(3);
}
