/**
 * Fingerprint-signed answers from the phone.
 *
 * At pairing, the phone makes a WebAuthn key held by its fingerprint or face reader, and sends
 * the public half with its pairing key; both go into the 6-digit code you compare, so the relay
 * can't swap it. From then on, every Approve (and every command that loosens Urd, such as
 * letting agents run again) must carry a signature from that key, made after the phone checked
 * your fingerprint, over this exact message. Urd checks it here, on your computer.
 *
 * So even if the relay were taken over and served a changed phone app, that app couldn't approve
 * anything without your fingerprint on that request: the phone's reader signs only after it has
 * checked you, and only for the message it was given.
 */
import crypto from "node:crypto";

export interface FingerprintKey {
  /** The credential's id, base64url. */
  id: string;
  /** The public key, SPKI DER, base64url. */
  key: string;
  /** COSE algorithm: -7 (ES256) or -257 (RS256). */
  alg: number;
  /** The highest signature counter seen, to notice a cloned key. */
  count?: number;
}

export interface Assertion {
  /** authenticatorData, base64url */
  a: string;
  /** clientDataJSON, base64url */
  c: string;
  /** signature, base64url */
  s: string;
}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");

/** Commands from the phone that loosen Urd, so they need your fingerprint like an Approve. */
export const SIGNED_COMMANDS = new Set(["resume", "unstop", "trust-site", "mute", "watch-remove", "work", "work-allow", "program-stop", "program-fine"]);

/** What's signed: who sent it, which message (its one-time code), and what it says. */
export function signedText(phoneId: string, kind: string, msg: Record<string, unknown>): string {
  const f = (k: string) => (msg[k] === undefined || msg[k] === null ? "" : String(msg[k]));
  return ["urd-sign-v1", phoneId, kind, f("nonce"), f("type"), f("id"), f("decision"), f("trust"), f("minutes"), msg.always === true ? "1" : "", f("grantId"), f("host"), ...(msg.shown === undefined ? [] : [f("shown")])].join("|");
}

/** What the phone's card shows. The signature covers a fingerprint of all of it. */
const SHOWN = ["id", "tool", "what", "explain", "summary", "agent", "project", "cwd", "covers", "why", "undo", "plan", "diff"] as const;

/**
 * The fingerprint of a request as shown on the phone. The phone works it out from what it drew and
 * signs it with the answer; Urd compares it with what it asked. So a yes belongs to that exact
 * text, and the record can show later what was approved, not only which request number.
 */
export function shownDigest(request: Record<string, unknown>): string {
  // Through JSON first, as the phone receives it.
  const m = JSON.parse(JSON.stringify(request)) as Record<string, unknown>;
  return crypto.createHash("sha256").update(JSON.stringify(SHOWN.map((k) => m[k] ?? null))).digest("base64url");
}

export function challengeFor(phoneId: string, kind: string, msg: Record<string, unknown>): Buffer {
  return crypto.createHash("sha256").update(signedText(phoneId, kind, msg)).digest();
}

/** Does this message need a fingerprint signature? */
export function needsSignature(kind: string, msg: Record<string, unknown>): boolean {
  if (kind === "reply") return msg.decision === "allow";
  if (kind === "command") return SIGNED_COMMANDS.has(String(msg.type));
  return false;
}

/**
 * Check a WebAuthn assertion: made for this relay's address, for this challenge, with the
 * person verified (fingerprint or face), signed by this key. Returns the new counter, or the
 * reason it fails.
 */
export function verifyAssertion(key: FingerprintKey, sig: unknown, challenge: Buffer, origin: string): { ok: true; count: number } | { ok: false; why: string } {
  if (!sig || typeof sig !== "object") return { ok: false, why: "no fingerprint signature" };
  const { a, c, s } = sig as Partial<Assertion>;
  if (typeof a !== "string" || typeof c !== "string" || typeof s !== "string" || a.length > 4096 || c.length > 8192 || s.length > 2048) return { ok: false, why: "malformed fingerprint signature" };
  const authData = Buffer.from(a, "base64url");
  const clientJson = Buffer.from(c, "base64url");
  const signature = Buffer.from(s, "base64url");
  let client: { type?: string; challenge?: string; origin?: string };
  try {
    client = JSON.parse(clientJson.toString("utf8"));
  } catch {
    return { ok: false, why: "unreadable fingerprint signature" };
  }
  if (client.type !== "webauthn.get") return { ok: false, why: "not a sign-in signature" };
  if (client.challenge !== b64u(challenge)) return { ok: false, why: "signed for a different message" };
  let rpId: string;
  try {
    const want = new URL(origin);
    if (client.origin !== want.origin) return { ok: false, why: `signed on ${client.origin}, not ${want.origin}` };
    rpId = want.hostname;
  } catch {
    return { ok: false, why: "the relay address is unusable" };
  }
  if (authData.length < 37) return { ok: false, why: "malformed fingerprint signature" };
  const rpHash = crypto.createHash("sha256").update(rpId).digest();
  if (!authData.subarray(0, 32).equals(rpHash)) return { ok: false, why: "signed for another site" };
  const flags = authData[32]!;
  if (!(flags & 0x01)) return { ok: false, why: "no one touched the phone" };
  if (!(flags & 0x04)) return { ok: false, why: "the fingerprint or face wasn't checked" };
  const count = authData.readUInt32BE(33);
  if (key.alg !== -7 && key.alg !== -257) return { ok: false, why: "unsupported key" };
  let good = false;
  try {
    const pub = crypto.createPublicKey({ key: Buffer.from(key.key, "base64url"), format: "der", type: "spki" });
    const signed = Buffer.concat([authData, crypto.createHash("sha256").update(clientJson).digest()]);
    good = crypto.verify("sha256", signed, pub, signature);
  } catch {
    good = false;
  }
  if (!good) return { ok: false, why: "the signature doesn't match this phone's fingerprint key" };
  // A counter that goes backwards means the key was copied. Many phones always send 0: that's fine.
  if (count !== 0 && key.count !== undefined && count <= key.count) return { ok: false, why: "the signature counter went backwards (a copied key?)" };
  return { ok: true, count };
}

/** Is this a usable fingerprint key, as the phone sent it at pairing? */
export function parseFingerprintKey(x: unknown): FingerprintKey | null {
  if (!x || typeof x !== "object") return null;
  const { id, key, alg } = x as Record<string, unknown>;
  if (typeof id !== "string" || typeof key !== "string" || (alg !== -7 && alg !== -257) || id.length > 1024 || key.length > 2048) return null;
  try {
    crypto.createPublicKey({ key: Buffer.from(key, "base64url"), format: "der", type: "spki" });
  } catch {
    return null;
  }
  return { id, key, alg: alg as number };
}
