/**
 * What Urd remembers about a secret an agent has seen, and how it recognises that secret on its way out.
 *
 * Asking "check nothing secret goes with it" gives a person a job they can't do on a phone. Urd can:
 * it saw what the agent saw. So it keeps fingerprints of the secret (never the secret), and compares
 * them with each web address and search: as it is, in pieces of ten characters or more, and behind
 * the usual disguises (base64, hex, web encoding, written backwards).
 *
 * What this can't see: a disguise it doesn't know, or a secret sent out a few characters at a time.
 * Odd-looking addresses and many new addresses on one site are asked about for that reason.
 */
import crypto from "node:crypto";

/** Fingerprints use a key that exists only in this process, so they mean nothing anywhere else. */
const KEY = crypto.randomBytes(32);
const SEED = KEY.readUInt32LE(0);
const print = (s: string) => crypto.createHmac("sha256", KEY).update(s).digest("base64").slice(0, 16);

/** The first characters of each piece, as a quick number: most text is ruled out without a real hash. */
const QUICK = 6;
function quick(s: string, i: number): number {
  let h = SEED;
  for (let k = i; k < i + QUICK; k++) h = Math.imul(h ^ s.charCodeAt(k), 16777619) >>> 0;
  return h;
}

/** Secrets are compared without case or punctuation, so splitting one up with dashes or dots doesn't hide it. */
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
export const PIECE = 10;
const MAX_PRINTS = 60_000;
/** The most text compared in one go. Anything longer is asked about instead. */
export const MAX_COMPARED = 100_000;

const SENSITIVE = /pass|secret|token|key|auth|cred|pwd|private|salt|dsn|webhook|signature|sid$/i;
const PUBLIC = /public|publishable|key_?id$/i;
/** Not values: how code refers to one. */
const REFERENCE = /^(process\.env|import\.meta|os\.|env[.([]|\$|<|\{|\*+$|x{4,}$)/i;
const PLACEHOLDER = /^(changeme|password|username|undefined|required|optional|disabled|production|development|localhost|postgres|example.*|your[-_ ].*|placeholder.*|<.*)$/i;

/** Made by a machine rather than typed: letters and digits (or capitals) mixed with no pattern of words. */
export function looksRandom(s: string, min = 16): boolean {
  if (s.length < min) return false;
  // getElementsByClassName: a name in code.
  if (/^[A-Za-z]+$/.test(s) && (s.match(/[A-Z]/g) ?? []).length <= s.length / 4 && !/[A-Z]{2}/.test(s)) return false;
  let switches = 0;
  let last = "";
  for (const c of s) {
    const kind = /[0-9]/.test(c) ? "d" : /[A-Z]/.test(c) ? "u" : /[a-z]/.test(c) ? "l" : "";
    if (!kind) continue;
    // A capital followed by small letters is how names are written: one switch, not two.
    if (last && kind !== last && !(last === "u" && kind === "l")) switches++;
    last = kind;
  }
  return switches >= Math.max(3, Math.floor(s.length / 8));
}

function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (typeof v === "string") out.push(v);
  else if (v && typeof v === "object" && depth < 6) for (const x of Object.values(v)) strings(x, out, depth + 1);
  return out;
}
export const textOf = (v: unknown): string => strings(v).join("\n");

const printable = (s: string) => {
  let ok = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127)) ok++;
  }
  return s.length > 0 && ok / s.length > 0.9;
};

/** The text, and what it says once the usual disguises are taken off. */
export function forms(text: string): string[] {
  const out = [text];
  const known = new Set(out);
  let size = text.length;
  const add = (s: string) => {
    if (s.length < 6 || known.has(s) || out.length >= 300 || size + s.length > 400_000) return;
    known.add(s);
    size += s.length;
    out.push(s);
  };
  let from = 0;
  for (let depth = 0; depth < 4 && from < out.length; depth++) {
    const until = out.length;
    for (; from < until; from++) {
      const t = out[from]!;
      if (/%[0-9a-f]{2}/i.test(t)) add(t.replace(/\+/g, " ").replace(/(%[0-9a-f]{2})+/gi, (m) => Buffer.from(m.replace(/%/g, ""), "hex").toString("utf8")));
      for (const m of t.matchAll(/[A-Za-z0-9+/_-]{8,}={0,2}/g)) {
        const w = m[0];
        const b = Buffer.from(w.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
        if (printable(b)) add(b);
        // A path in front of it moves the letters along: each part is tried on its own too.
        if (w.includes("/")) for (const p of w.split("/")) if (p.length >= 8) {
          const d = Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
          if (printable(d)) add(d);
        }
      }
      for (const m of t.matchAll(/(?:[0-9a-f]{2}[\s:.-]?){6,}/gi)) {
        const h = Buffer.from(m[0].replace(/[^0-9a-f]/gi, ""), "hex").toString("latin1");
        if (printable(h)) add(h);
      }
      if (depth < 2) add([...t].reverse().join(""));
    }
  }
  return out;
}

export class Prints {
  private at = new Map<number, Array<{ length: number; print: string; name: string }>>();
  private known = new Set<string>();
  /** The names the values had, such as STRIPE_KEY. Names aren't secret. */
  names = new Set<string>();

  /** There was more than Urd can keep: it may not recognise all of it. */
  get full(): boolean {
    return this.known.size >= MAX_PRINTS;
  }

  get size(): number {
    return this.known.size;
  }

  private one(text: string, name: string): void {
    if (text.length < QUICK || this.known.size >= MAX_PRINTS) return;
    const p = print(text);
    if (this.known.has(p)) return;
    this.known.add(p);
    const q = quick(text, 0);
    const list = this.at.get(q) ?? [];
    list.push({ length: text.length, print: p, name });
    this.at.set(q, list);
  }

  add(value: string, name: string): void {
    const all = plain(value);
    if (all.length < QUICK) return;
    this.names.add(name);
    this.one(all, name);
    if (!looksRandom(value)) return;
    const letters = value.replace(/[^A-Za-z0-9]/g, "");
    for (let i = 0; i + PIECE <= letters.length; i++) {
      const piece = letters.slice(i, i + PIECE);
      // A piece that could be an ordinary word isn't kept: it would match ordinary text.
      if (/[0-9]/.test(piece) || /[a-z][A-Z]/.test(piece)) this.one(piece.toLowerCase(), name);
    }
  }

  /**
   * Take the secrets out of what an agent saw. `direct`: this came straight from a secrets file, so
   * anything that looks machine-made counts too; otherwise only what is clearly a password or key.
   */
  learn(text: string, direct: boolean, everything = false): void {
    for (const t of direct ? forms(text) : [text]) {
      for (const m of t.matchAll(/([A-Za-z_][\w.-]{0,80})["']?[ \t]*[=:][ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,;#"']+))/g)) {
        const name = m[1]!;
        const value = (m[2] ?? m[3] ?? m[4] ?? "").trim();
        if (value.length < 8 || REFERENCE.test(value) || PLACEHOLDER.test(value) || PUBLIC.test(name)) continue;
        // An address is mostly not secret: its password is, and what looks machine-made (below).
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) continue;
        const word = /^([a-z]{1,11}|[A-Z]{1,11})$/.test(value);
        if (SENSITIVE.test(name) && !word && (direct || looksRandom(value))) this.add(value, name);
        else if (direct && looksRandom(value)) this.add(value, name);
      }
      for (const m of t.matchAll(/:\/\/[^/\s:@]*:([^@\s/]{6,})@/g)) if (!REFERENCE.test(m[1]!) && !PLACEHOLDER.test(m[1]!)) this.add(m[1]!, "a password in an address");
      for (const m of t.matchAll(/\b(?:sk-[\w-]{16,}|sk_(?:live|test)_\w{10,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/g)) this.add(m[0], "a key");
      if (direct) for (const m of t.matchAll(/[A-Za-z0-9+/_=.~-]{12,}/g)) {
        for (const w of [m[0], ...(m[0].includes("/") ? m[0].split("/") : [])]) if (looksRandom(w, 12) && !/^[\d.:TZ+-]+$/.test(w)) this.add(w, "a key");
      }
      if (everything) for (const line of t.split("\n")) if (line.trim().length >= 6 && line.length < 500 && !/\s/.test(line.trim())) this.add(line.trim(), "a password");
    }
  }

  /** The name of a secret that is in this text, disguised or not. */
  find(text: string): string | null {
    if (!this.at.size) return null;
    for (const f of forms(text.slice(0, MAX_COMPARED))) {
      const s = plain(f);
      for (let i = 0; i + QUICK <= s.length; i++) {
        const near = this.at.get(quick(s, i));
        if (near) for (const x of near) if (i + x.length <= s.length && print(s.slice(i, i + x.length)) === x.print) return x.name;
      }
    }
    return null;
  }
}

/** This computer itself: nothing leaves. */
export const isLocal = (host: string): boolean => /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/i.test(host) || /\.localhost$/i.test(host);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const oddWord = (word: string) => {
  if (UUID.test(word)) return false;
  // Titles are words joined with dashes: what's left without the words is what counts.
  const rest = word.split(/[-_.~]/).filter((p) => !/^[A-Za-z]?[a-z]*$/.test(p) || p.length > 20);
  const w = rest.length > 1 || rest.join("").length < word.length ? rest.join("") : word;
  if (w.length < 20) return false;
  if (/^\d{20,}$/.test(w)) return true;
  if (/^[0-9a-f]{20,}$/i.test(w)) return true;
  return looksRandom(w, 20) || (w.length >= 48 && !/[-_.~]/.test(w));
};

/** Why a web address looks like it carries data, or null. Pages have words in their addresses; smuggled data doesn't. */
export function oddAddress(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (isLocal(u.hostname)) return null;
  // A version of some code: 40 hex characters, on the sites that name them that way.
  const code = /(^|\.)(github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org)$/.test(u.hostname);
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const parts = [...u.pathname.split("/"), ...[...u.searchParams].flat(), u.hash.slice(1), u.username, u.password].map(decode);
  for (const p of parts) for (const w of p.split(/[\s,;:|&=+()]+/)) if (oddWord(w) && !(code && /^[0-9a-f]{40}$/i.test(w))) return "a long piece that looks machine-made";
  const names = u.hostname.split(".").slice(0, -2);
  if (names.some((l) => l.length >= 20 && looksRandom(l, 20)) || names.join("").length > 80) return "a website name that looks machine-made";
  if (u.pathname.length + u.search.length + u.hash.length > 600) return "a lot of text";
  return null;
}

/** The same for a search: a question is words. */
export function oddSearch(query: string): string | null {
  if (query.split(/\s+/).some(oddWord)) return "a long piece that looks machine-made";
  return query.length > 500 ? "a lot of text" : null;
}
