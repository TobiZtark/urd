/**
 * The link between the daemon and your phone, through the Ratatoskr relay.
 *
 * Everything that crosses the relay is sealed with a key only your computer
 * and your phone share (see urd-crypto.js). The relay stores and forwards
 * ciphertext; it cannot read an approval request or forge an answer.
 *
 * Files, all in Urd's own folder, which only Urd's user (and root) can write:
 *   e2e-key.json   this computer's private key for the phone link
 *   relay.json     the relay address, this computer's relay login, and the trusted phones
 * Pairing a phone means adding it to relay.json, which takes `sudo urd pair`,
 * so an agent running as you cannot pair a phone of its own.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseWork } from "./daemon/work.js";
import * as uc from "./urd-crypto.js";
import { challengeFor, needsSignature, shownDigest, signedText, verifyAssertion, type FingerprintKey } from "./webauthn.js";

export interface TrustedPhone {
  id: string;
  pubkey: string;
  name: string;
  paired: string;
  /** Its fingerprint key, made at pairing: Approve and loosening commands must be signed with it. */
  fp?: FingerprintKey;
  /** It has signed the text of a request, so from then on every Approve must. */
  signsText?: boolean;
}

/** The proof kept in the record for an answer: what was shown, and the phone's signature over it. */
export interface AnswerProof {
  phone: string;
  shown: string;
  signed?: { key: string; text: string; sig: unknown };
}

export interface RelayConfig {
  relay: string;
  deviceId: string;
  deviceToken: string;
  phones: TrustedPhone[];
  /** How long to wait for your phone, in seconds (default 120). Set with: sudo urd approval-wait */
  approvalWaitSeconds?: number;
}

/** Bounds for the phone wait: Claude Code's hook allows 180 s, and Urd answers with a margin. */
export const APPROVAL_WAIT_MIN = 15;
export const APPROVAL_WAIT_MAX = 165;

/**
 * "relay-down": the relay couldn't be reached while asking, so the phone may never have
 * seen the request. "unreachable": no paired phone could be sent it for another reason.
 */
export type PhoneAnswer = "allow" | "deny" | "timeout" | "unreachable" | "relay-down" | "abandoned" | "moved";

/** Whether the relay answered the last time Urd tried it. */
export interface RelayHealth {
  ok: boolean;
  /** When it last answered. */
  lastOk: number | null;
  /** When it stopped answering, if it isn't now. */
  downSince: number | null;
  error: string | null;
}

export interface ApprovalRequest {
  seq: number;
  tool: string;
  tier: string;
  what: string;
  summary: string;
  /** What it would do, in plain words. */
  explain?: string;
  agent?: string;
  project?: string;
  cwd: string | null;
  session?: string | null;
  rules?: string[];
  /** How many requests this session has made in the last 10 minutes, when it's a lot. */
  burst?: number;
  /** Asked late at night, when a tired tap is likeliest. */
  night?: boolean;
  /** This kind of action can't be approved for good: it sends data out or touches secrets. */
  noStanding?: boolean;
  /** What "for 10 minutes" and "always" would cover: that command, file, tool or website. */
  covers?: string;
  /** Why it matters, in plain words. */
  why?: string;
  /** Whether it can be undone, when it can. */
  undo?: string | null;
  /** For a file change: what changes. */
  diff?: { file: string; kind: string; added: number; removed: number; lines: string[]; more: number; hidden?: string; note?: string; summary: string } | null;
  /** The session can be trusted for a while from this request. */
  canTrust?: boolean;
  /** "Let it work" can be started from this request: the folder it would cover. */
  canWork?: string;
  /** Questions from this project in the last hour, when it's enough to offer work time first. */
  askHour?: number;
  /** Why this came to the phone although requests are set to go to your computer. */
  phoneBecause?: string;
  /** For a plan waiting for your go-ahead: the plan, as the agent wrote it. */
  plan?: string;
}

/** A sealed command from a trusted phone, already checked for freshness and replays. */
export interface PhoneCommand {
  type: "freeze" | "resume" | "hello" | "revoke" | "mode" | "stop" | "unstop" | "deny-all" | "remove-allowance" | "trust-site" | "mute" | "watch-add" | "watch-remove" | "end-trust" | "end-shadow" | "work" | "work-end" | "work-allow" | "work-dismiss" | "program-stop" | "program-fine" | "program-forget" | "end-running";
  /** With a stop: also end what's already running. */
  end?: boolean;
  /** For work: how long, and whether it may push. */
  work?: { minutes: number; push: boolean };
  /** For watch-add: the search to save. */
  query?: string;
  scope?: string;
  agent?: string;
  session?: string;
  cwd?: string;
  id?: string;
  host?: string;
  minutes?: number;
  /** For mode: here, auto or away. */
  mode?: string;
  /** For revoke: which time-limited approval to end ("all" for every one). */
  grantId?: string;
  phoneId: string;
  phoneName: string;
}

const MAX_SKEW_MS = 5 * 60_000;

export const relayConfigPath = (dir: string) => path.join(dir, "relay.json");
export const e2eKeyPath = (dir: string) => path.join(dir, "e2e-key.json");

export function readRelayConfig(dir: string): RelayConfig | null {
  try {
    const c = JSON.parse(fs.readFileSync(relayConfigPath(dir), "utf8")) as RelayConfig;
    if (typeof c.relay !== "string" || typeof c.deviceId !== "string" || typeof c.deviceToken !== "string") return null;
    return { ...c, phones: Array.isArray(c.phones) ? c.phones : [] };
  } catch {
    return null;
  }
}

export function writeRelayConfig(dir: string, c: RelayConfig): void {
  const file = relayConfigPath(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Load this computer's phone-link key, creating it the first time. */
export async function loadE2EKey(dir: string, create: boolean): Promise<{ privateKey: CryptoKey; pub: string } | null> {
  const file = e2eKeyPath(dir);
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { jwk: JsonWebKey; pub: string };
    return { privateKey: await uc.importPrivateJwk(saved.jwk), pub: saved.pub };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !create) return null;
  }
  const kp = await uc.generateKeyPair(true);
  const pub = await uc.exportPublic(kp.publicKey);
  const jwk = await uc.exportPrivateJwk(kp.privateKey);
  fs.writeFileSync(file, JSON.stringify({ jwk, pub }) + "\n", { mode: 0o600 });
  return { privateKey: await uc.importPrivateJwk(jwk), pub };
}

/** Call the relay as this computer. */
export async function relayFetch(
  relay: string,
  token: string | null,
  method: string,
  p: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await fetch(new URL(p, relay), {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : `relay answered ${res.status}`);
  return json;
}

export interface PhoneLinkOptions {
  dir: string;
  log: (line: string) => void;
  onCommand: (c: PhoneCommand) => void;
  onPhonesChanged?: (added: TrustedPhone[], removed: TrustedPhone[]) => void;
  /** How long to wait for an answer from the phone. */
  approvalTimeoutMs?: number;
  /** A question from a phone, such as a search of the record. The answer goes back to that phone only. */
  onQuery?: (q: { type: string; q?: string; before?: number; after?: number; since?: string; until?: string; edges?: number[]; seq?: number; offset?: number; view?: boolean; phoneId: string; phoneName: string }) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

export class PhoneLink {
  private config: RelayConfig | null = null;
  private configMtime = -2;
  private keys = new Map<string, CryptoKey>(); // phone id -> session key
  private privateKey: CryptoKey | null = null;
  private waiting = new Map<string, (a: "allow" | "deny", minutes?: number, always?: boolean, trust?: number, work?: { minutes: number; push: boolean }) => void>();
  /** Fingerprints of the requests waiting, as they were sent: what a yes has to be about. */
  private shown = new Map<string, string>();
  private proofs = new Map<string, AnswerProof>();
  /** One-time codes of messages already acted on, kept on disk so a restart doesn't reopen the window. */
  private seenNonces = new Map<string, number>();
  private noncesLoaded = false;
  private running = false;
  private abort: AbortController | null = null;
  private anchorTimer: NodeJS.Timeout | null = null;
  private loopDone: Promise<void> = Promise.resolve();
  private loaded = false;
  /** The newest relay message handled; confirmed to the relay on the next poll. */
  private inboxCursor = 0;

  constructor(private opts: PhoneLinkOptions) {}

  /** Re-read relay.json if it changed. Returns whether a phone is paired. */
  async refresh(): Promise<boolean> {
    let m = -1;
    try {
      m = fs.statSync(relayConfigPath(this.opts.dir)).mtimeMs;
    } catch {
      // not set up
    }
    if (m === this.configMtime) return this.paired();
    this.configMtime = m;
    const before = this.config?.phones ?? [];
    const config = readRelayConfig(this.opts.dir);
    const keys = new Map<string, CryptoKey>();
    // Read the key again too: `urd rotate-keys --phone` replaces it, and pairing makes the new one.
    const privateKey = config ? ((await loadE2EKey(this.opts.dir, false))?.privateKey ?? null) : null;
    if (config && privateKey) {
      for (const p of config.phones) {
        try {
          keys.set(p.id, await uc.sessionKey(privateKey, p.pubkey));
        } catch {
          this.opts.log(`phone ${p.id} has an unusable key; ignoring it`);
        }
      }
    }
    // All at once: a question asked while this was being read still finds the phone.
    this.config = config;
    this.privateKey = privateKey;
    this.keys = keys;
    const after = this.config?.phones ?? [];
    const added = after.filter((p) => !before.some((b) => b.id === p.id));
    const removed = before.filter((b) => !after.some((p) => p.id === b.id));
    // The first read at startup only learns what was already there.
    if (this.loaded && (added.length || removed.length) && this.opts.onPhonesChanged) this.opts.onPhonesChanged(added, removed);
    this.loaded = true;
    return this.paired();
  }

  paired(): boolean {
    return !!this.config && this.keys.size > 0;
  }

  phones(): TrustedPhone[] {
    return this.config?.phones ?? [];
  }

  relayUrl(): string | null {
    return this.config?.relay ?? null;
  }

  private async sendAll(kind: string, obj: Record<string, unknown>, ttl: number): Promise<number> {
    const c = this.config;
    if (!c) return 0;
    let sent = 0;
    for (const p of c.phones) {
      const key = this.keys.get(p.id);
      if (!key) continue;
      try {
        const blob = await uc.seal(key, kind, obj);
        await relayFetch(c.relay, c.deviceToken, "POST", "/v1/device/messages", { phoneId: p.id, kind, blob, ttl });
        this.relayAnswered();
        sent++;
      } catch (e) {
        this.relayFailed(e);
        this.opts.log(`could not reach phone ${p.id}: ${(e as Error).message}`);
      }
    }
    return sent;
  }

  private health: RelayHealth = { ok: true, lastOk: null, downSince: null, error: null };
  /** Times the relay failed, to tell "no answer" from "the answer couldn't get through". */
  private lastFailure = 0;

  relayHealth(): RelayHealth {
    return { ...this.health };
  }

  private relayAnswered(): void {
    this.health = { ok: true, lastOk: Date.now(), downSince: null, error: null };
  }

  private relayFailed(e: unknown): void {
    // A refusal from the relay itself (bad token, unknown phone) means it's up.
    const msg = e instanceof Error ? e.message : String(e);
    if (!isNetworkError(msg)) return;
    this.lastFailure = Date.now();
    if (this.health.ok) this.health = { ok: false, lastOk: this.health.lastOk, downSince: Date.now(), error: msg };
    else this.health.error = msg;
  }

  private pushCache: { at: number; phones: Array<{ id: string; push: boolean }> | null } = { at: 0, phones: null };

  /** Which paired phones the relay can notify. Asked at most once a minute; null if the relay can't say. */
  async phonePush(): Promise<Array<{ id: string; name: string; push: boolean }> | null> {
    await this.refresh();
    const c = this.config;
    if (!c) return null;
    if (Date.now() - this.pushCache.at > 60_000) {
      this.pushCache.at = Date.now();
      try {
        const r = await relayFetch(c.relay, c.deviceToken, "GET", "/v1/device/phones", undefined, AbortSignal.timeout(5000));
        this.pushCache.phones = (r.phones as Array<{ id: string; push: boolean }>) ?? null;
        this.relayAnswered();
      } catch (e) {
        this.relayFailed(e);
        this.pushCache.phones = null;
      }
    }
    const known = this.pushCache.phones;
    if (!known) return null;
    return c.phones.map((p) => ({ id: p.id, name: p.name, push: known.find((k) => k.id === p.id)?.push ?? false }));
  }

  /** Ask the relay to send every paired phone a test notification. */
  async testPush(): Promise<{ phones: number; sent: number }> {
    await this.refresh();
    const c = this.config;
    if (!c) throw new Error("no phone is paired");
    const r = await relayFetch(c.relay, c.deviceToken, "POST", "/v1/device/test-push", {});
    this.pushCache.at = 0;
    return { phones: Number(r.phones ?? 0), sent: Number(r.sent ?? 0) };
  }

  /** How long to wait for an answer from your phone. */
  approvalWaitMs(): number {
    const s = this.config?.approvalWaitSeconds;
    if (typeof s === "number" && Number.isFinite(s)) return Math.min(APPROVAL_WAIT_MAX, Math.max(APPROVAL_WAIT_MIN, s)) * 1000;
    return this.opts.approvalTimeoutMs ?? 120_000;
  }

  /** Send to one phone only (an answer to its question). */
  private async sendTo(phoneId: string, kind: string, obj: Record<string, unknown>, ttl: number): Promise<boolean> {
    const c = this.config;
    const key = this.keys.get(phoneId);
    if (!c || !key) return false;
    try {
      const blob = await uc.seal(key, kind, { ...obj, at: Date.now() });
      await relayFetch(c.relay, c.deviceToken, "POST", "/v1/device/messages", { phoneId, kind, blob, ttl });
      this.relayAnswered();
      return true;
    } catch (e) {
      this.relayFailed(e);
      this.opts.log(`could not send to phone ${phoneId}: ${(e as Error).message}`);
      return false;
    }
  }

  /** Ask the phone. Resolves with its answer, or "timeout" / "unreachable" / "relay-down". */
  async requestApproval(
    r: ApprovalRequest,
    o: { timeoutMs?: number; signal?: AbortSignal; cancel?: AbortSignal; move?: AbortSignal } = {},
  ): Promise<{ answer: PhoneAnswer; minutes?: number; always?: boolean; trust?: number; work?: { minutes: number; push: boolean }; proof?: AnswerProof }> {
    await this.refresh();
    if (!this.paired()) return { answer: "unreachable" };
    let minutes: number | undefined;
    let always = false;
    let trust: number | undefined;
    let work: { minutes: number; push: boolean } | undefined;
    const id = crypto.randomUUID();
    const request = { type: "approval", id, ...r };
    this.shown.set(id, shownDigest(request));
    const timeout = Math.max(1000, Math.min(o.timeoutMs ?? Infinity, this.approvalWaitMs()));
    const askedAt = Date.now();
    const expires = Date.now() + timeout;
    const answer = new Promise<PhoneAnswer>((resolve) => {
      const finish = (a: PhoneAnswer) => {
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", onAbort);
        o.cancel?.removeEventListener("abort", onCancel);
        o.move?.removeEventListener("abort", onMove);
        this.waiting.delete(id);
        this.shown.delete(id);
        resolve(a);
      };
      const timer = setTimeout(() => finish("timeout"), timeout);
      // The agent stopped waiting (its hook was killed): stop asking.
      const onAbort = () => finish("abandoned");
      // You stopped this agent, or denied everything waiting: no.
      const onCancel = () => finish("deny");
      o.signal?.addEventListener("abort", onAbort);
      o.cancel?.addEventListener("abort", onCancel);
      // You switched requests to your computer: it's asked there instead.
      const onMove = () => finish("moved");
      o.move?.addEventListener("abort", onMove);
      this.waiting.set(id, (a, m, al, tr, w) => {
        work = w;
        minutes = m;
        always = !!al;
        trust = tr;
        finish(a);
      });
    });
    const sent = await this.sendAll("approval", { ...request, signText: true, expires, sentAt: Date.now() }, Math.ceil(timeout / 1000) + 30);
    if (sent === 0) {
      this.waiting.get(id)?.("deny"); // settle the timer...
      return { answer: this.health.ok ? "unreachable" : "relay-down" }; // ...but report the truth
    }
    let result = await answer;
    // No answer, and the relay was failing meanwhile: your answer may not have got through.
    if (result === "timeout" && this.lastFailure >= askedAt) result = "relay-down";
    void this.sendAll("resolved", { type: "resolved", id, result }, 600);
    const proof = this.proofs.get(id);
    this.proofs.delete(id);
    return { answer: result, ...(proof ? { proof } : {}), minutes: result === "allow" ? minutes : undefined, always: result === "allow" && always, trust: result === "allow" ? trust : undefined, work: result === "allow" ? work : undefined };
  }

  /** Send an alert or the daily digest to the phone (it makes the phone buzz). */
  notify(kind: "alert" | "digest", obj: Record<string, unknown>): void {
    void this.refresh().then(() => this.sendAll(kind, { type: kind, ...obj, at: Date.now() }, 86_400));
  }

  /** Answer "deny" to every request still waiting (used when agents are stopped). */
  denyAllWaiting(): void {
    for (const settle of [...this.waiting.values()]) settle("deny");
  }

  /** Tell the phone the current state (for example, that agents are stopped). */
  notifyStatus(frozen: boolean, extra: Record<string, unknown> = {}): void {
    void this.refresh().then(() => this.sendAll("status", { type: "status", frozen, ...extra, at: Date.now() }, 86_400));
  }

  /** Copy the record's latest fingerprint to the relay soon, so a truncated record can be noticed. */
  anchorSoon(get: () => { seq: number; hash: string; sig: string | null } | null): void {
    if (this.anchorTimer) return;
    this.anchorTimer = setTimeout(() => {
      this.anchorTimer = null;
      const c = this.config;
      const a = get();
      if (!c || !a) return;
      relayFetch(c.relay, c.deviceToken, "POST", "/v1/device/anchors", a).catch((e) =>
        this.opts.log(`could not back up the record's fingerprint: ${(e as Error).message}`),
      );
    }, 2000);
    this.anchorTimer.unref();
  }

  async latestAnchor(): Promise<{ seq: number; hash: string; created: string } | null> {
    await this.refresh();
    const c = this.config;
    if (!c) return null;
    const r = await relayFetch(c.relay, c.deviceToken, "GET", "/v1/device/anchors/latest");
    return (r.anchor as { seq: number; hash: string; created: string } | null) ?? null;
  }

  /** Remember a phone's fingerprint-key counter, to notice a copied key. */
  private saveCount(phoneId: string, count: number): void {
    const c = readRelayConfig(this.opts.dir);
    const p = c?.phones.find((x) => x.id === phoneId);
    if (!c || !p?.fp) return;
    p.fp.count = count;
    try {
      writeRelayConfig(this.opts.dir, c);
      const mine = this.config?.phones.find((x) => x.id === phoneId);
      if (mine?.fp) mine.fp.count = count;
    } catch (e) {
      this.opts.log(`could not save the fingerprint counter: ${(e as Error).message}`);
    }
  }

  private saveSignsText(phoneId: string): void {
    const c = readRelayConfig(this.opts.dir);
    const p = c?.phones.find((x) => x.id === phoneId);
    if (!c || !p) return;
    p.signsText = true;
    try {
      writeRelayConfig(this.opts.dir, c);
      const mine = this.config?.phones.find((x) => x.id === phoneId);
      if (mine) mine.signsText = true;
    } catch (e) {
      this.opts.log(`could not note that the phone signs the request's text: ${(e as Error).message}`);
    }
  }

  private noncesFile(): string {
    return path.join(this.opts.dir, "phone-nonces.json");
  }
  private loadNonces(): void {
    if (this.noncesLoaded) return;
    this.noncesLoaded = true;
    try {
      const saved = JSON.parse(fs.readFileSync(this.noncesFile(), "utf8")) as Record<string, number>;
      for (const [n, t] of Object.entries(saved)) if (typeof t === "number") this.seenNonces.set(n, t);
    } catch {
      // none yet, or unreadable: start empty
    }
  }
  private saveNonces(): void {
    try {
      const tmp = this.noncesFile() + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.seenNonces)), { mode: 0o600 });
      fs.renameSync(tmp, this.noncesFile());
    } catch (e) {
      this.opts.log(`could not save the phone replay list: ${(e as Error).message}`);
    }
  }

  /** Check, decrypt and act on one message from a phone. Exported for tests through handleInbox. */
  async handleMessage(m: { phone_id: string; kind: string; blob: string }): Promise<string> {
    const phone = this.config?.phones.find((p) => p.id === m.phone_id);
    const key = this.keys.get(m.phone_id);
    if (!phone || !key) return "ignored: not a trusted phone";
    let msg: Record<string, unknown>;
    try {
      msg = (await uc.open(key, m.kind, m.blob)) as Record<string, unknown>;
    } catch {
      return "ignored: could not be opened (forged or altered)";
    }
    const now = Date.now();
    const at = Number(msg.at);
    const nonce = typeof msg.nonce === "string" ? msg.nonce : "";
    if (!nonce || !Number.isFinite(at) || Math.abs(now - at) > MAX_SKEW_MS) return "ignored: stale or undated";
    this.loadNonces();
    for (const [n, t] of this.seenNonces) if (now - t > 2 * MAX_SKEW_MS) this.seenNonces.delete(n);
    if (this.seenNonces.has(nonce)) return "ignored: replayed";
    this.seenNonces.set(nonce, now);
    this.saveNonces();

    // A phone paired with a fingerprint key must sign every Approve and every loosening command
    // with it. Checked here, on this computer, so a changed phone app can't approve on its own.
    // An answer to a request says what was shown. It has to be what was asked.
    const isYes = m.kind === "reply" && msg.type === "reply" && msg.decision === "allow";
    const want = isYes && typeof msg.id === "string" ? this.shown.get(msg.id) : undefined;
    if (isYes && want !== undefined) {
      if (msg.shown !== undefined && msg.shown !== want) return "ignored: the phone was showing a different request from the one it approved";
      if (msg.shown === undefined && phone.signsText) return "ignored: the approval doesn't say what was shown (an older phone app? run fly deploy for your relay)";
    }
    if (phone.fp && needsSignature(m.kind, msg)) {
      const v = verifyAssertion(phone.fp, msg.sig, challengeFor(phone.id, m.kind, msg), this.config!.relay);
      if (!v.ok) return `ignored: ${v.why}`;
      if (v.count !== 0) this.saveCount(phone.id, v.count);
      if (isYes && msg.shown !== undefined && !phone.signsText) this.saveSignsText(phone.id);
    }
    if (isYes && want !== undefined && msg.shown === want) {
      this.proofs.set(String(msg.id), { phone: phone.id, shown: want, ...(phone.fp ? { signed: { key: phone.fp.id, text: signedText(phone.id, m.kind, msg), sig: msg.sig } } : {}) });
      setTimeout(() => this.proofs.delete(String(msg.id)), 60_000).unref();
    }

    if (m.kind === "reply" && msg.type === "reply") {
      const decision = msg.decision === "allow" ? "allow" : msg.decision === "deny" ? "deny" : null;
      const settle = typeof msg.id === "string" ? this.waiting.get(msg.id) : undefined;
      if (!decision || !settle) return "ignored: no such request waiting";
      const minutes = Number(msg.minutes);
      const trust = Number(msg.trust);
      settle(decision, Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 60) : undefined, msg.always === true, [15, 30, 60].includes(trust) ? trust : undefined, phone.fp ? parseWork(msg.trust) ?? undefined : undefined);
      return `answer: ${decision}`;
    }
    // A question, such as a search of the record. Read-only; the answer goes to the phone that asked.
    if (m.kind === "query" && ["search", "live", "activity", "sessions", "action"].includes(String(msg.type)) && this.opts.onQuery) {
      const requestId = typeof msg.requestId === "string" ? msg.requestId.slice(0, 64) : "";
      let answer: Record<string, unknown>;
      try {
        answer = await this.opts.onQuery({
          type: String(msg.type),
          q: typeof msg.q === "string" ? msg.q.slice(0, 300) : "",
          before: typeof msg.before === "number" ? msg.before : undefined,
          after: typeof msg.after === "number" ? msg.after : undefined,
          since: typeof msg.since === "string" ? msg.since.slice(0, 40) : undefined,
          until: typeof msg.until === "string" ? msg.until.slice(0, 40) : undefined,
          edges: Array.isArray(msg.edges) ? msg.edges.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).slice(0, 200) : undefined,
          seq: typeof msg.seq === "number" ? msg.seq : undefined,
          offset: typeof msg.offset === "number" && msg.offset > 0 ? Math.floor(msg.offset) : undefined,
          view: msg.view === true,
          phoneId: phone.id,
          phoneName: phone.name,
        });
      } catch (e) {
        answer = { error: (e as Error).message };
      }
      await this.sendTo(phone.id, "result", { type: "result", requestId, ...answer }, 300);
      return `query: ${String(msg.type)}`;
    }
    // Hours without questions, or a yes ahead of time: only from a phone that proves it was your finger.
    if (m.kind === "command" && (msg.type === "program-stop" || msg.type === "program-fine") && !phone.fp) return "ignored: that needs a phone paired with a fingerprint or face (sudo urd pair)";
    if (m.kind === "command" && (msg.type === "work" || msg.type === "work-allow") && !phone.fp) return "ignored: letting an agent work needs a phone paired with a fingerprint or face (sudo urd pair)";
    if (m.kind === "command" && ["freeze", "resume", "hello", "revoke", "mode", "stop", "unstop", "deny-all", "remove-allowance", "trust-site", "mute", "watch-add", "watch-remove", "end-trust", "end-shadow", "work", "work-end", "work-allow", "work-dismiss", "program-stop", "program-fine", "program-forget", "end-running"].includes(String(msg.type))) {
      const str = (k: string) => (typeof msg[k] === "string" ? (msg[k] as string) : undefined);
      this.opts.onCommand({
        type: msg.type as PhoneCommand["type"],
        phoneId: phone.id,
        phoneName: phone.name,
        grantId: str("grantId"),
        mode: str("mode"),
        scope: str("scope"),
        agent: str("agent"),
        session: str("session"),
        cwd: str("cwd"),
        id: str("id"),
        end: msg.end === true,
        host: str("host"),
        work: parseWork(msg.trust) ?? undefined,
        minutes: typeof msg.minutes === "number" ? msg.minutes : undefined,
        query: typeof msg.query === "string" ? msg.query.slice(0, 300) : undefined,
      });
      return `command: ${String(msg.type)}`;
    }
    return "ignored: unknown message";
  }

  /** Is there a phone here that signs with a fingerprint or face? */
  canSign(): boolean {
    return !!this.config?.phones.some((p) => p.fp);
  }

  /** Start listening for answers from the phone. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** Tell the relay Urd is stopping, so your phone hears about it if it doesn't come back. */
  async goodbye(): Promise<void> {
    const c = this.config;
    if (!c || !this.paired()) return;
    await Promise.race([
      relayFetch(c.relay, c.deviceToken, "POST", "/v1/device/goodbye", {}).catch(() => {}),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    if (this.anchorTimer) clearTimeout(this.anchorTimer);
    await this.loopDone;
  }

  private async loop(): Promise<void> {
    let backoff = 1000;
    while (this.running) {
      try {
        if (!(await this.refresh())) {
          await sleep(3000, () => !this.running);
          continue;
        }
        const c = this.config!;
        this.abort = new AbortController();
        const timer = setTimeout(() => this.abort?.abort(), 40_000);
        let r: Record<string, unknown>;
        try {
          r = await relayFetch(c.relay, c.deviceToken, "GET", `/v1/device/inbox?wait=25&ack=${this.inboxCursor}`, undefined, this.abort.signal);
        } finally {
          clearTimeout(timer);
        }
        this.relayAnswered();
        for (const m of (r.messages as Array<{ id: number; phone_id: string; kind: string; blob: string }>) ?? []) {
          if (m.id <= this.inboxCursor) continue;
          const outcome = await this.handleMessage(m);
          this.inboxCursor = Math.max(this.inboxCursor, m.id);
          if (outcome.startsWith("ignored")) this.opts.log(`message from ${m.phone_id} ${outcome}`);
        }
        backoff = 1000;
      } catch (e) {
        if (!this.running) break;
        this.relayFailed(e);
        this.opts.log(`relay unreachable (${(e as Error).message}); retrying`);
        await sleep(backoff, () => !this.running);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }
}

/** Errors that mean the relay didn't answer properly, as opposed to answering "no". */
export function isNetworkError(msg: string): boolean {
  return /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out|aborted|socket|network|relay answered 5\d\d/i.test(msg);
}

function sleep(ms: number, cancelled: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const end = Date.now() + ms;
    const tick = () => (cancelled() || Date.now() >= end ? resolve() : setTimeout(tick, Math.min(250, end - Date.now())));
    tick();
  });
}
