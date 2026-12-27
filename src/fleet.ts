/**
 * Joining a company's Urd control centre, and checking in with it.
 *
 * `sudo urd enroll URL TOKEN` makes a key for this machine (Ed25519) and sends the public half;
 * the private half stays in Urd's own folder, readable only by Urd. Every check-in is signed
 * with it, and carries a time later than the last, so it can't be replayed.
 *
 * A machine not joined to a company works exactly as before: nothing here runs.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FleetConfig {
  controlUrl: string;
  machineId: string;
  org: { id: string; name: string };
  heartbeatSeconds: number;
  enrolledAt: string;
  /** The company's policy-signing key, pinned when this machine joined. */
  policyKey?: string;
}

export const fleetPath = (dir: string) => path.join(dir, "fleet.json");
export const machineKeyPath = (dir: string) => path.join(dir, "machine-key.pem");
/** For machines that joined before company policies: the key from the first check-in that had one. */
export const pinnedPolicyKeyPath = (dir: string) => path.join(dir, "company-policy-key.pem");

/** The company's policy key this machine trusts: from joining, or else pinned at the first check-in that carried one. */
export function policyKeyFor(dir: string, cfg: FleetConfig): string | null {
  if (cfg.policyKey) return cfg.policyKey;
  try {
    return fs.readFileSync(pinnedPolicyKeyPath(dir), "utf8");
  } catch {
    return null;
  }
}

export function readFleet(dir: string): FleetConfig | null {
  try {
    return JSON.parse(fs.readFileSync(fleetPath(dir), "utf8")) as FleetConfig;
  } catch {
    return null;
  }
}

/** What a machine signs: method, path, time and a fingerprint of the body. Matches the control centre. */
export function signingText(method: string, urlPath: string, time: string, body: string): string {
  return `${method}\n${urlPath}\n${time}\n${crypto.createHash("sha256").update(body).digest("hex")}`;
}

function machineInfo(version: string) {
  return { hostname: os.hostname(), os: `${os.type() === "Darwin" ? "macOS" : os.type()} ${os.release()}`, urdVersion: version };
}

/** Join a company. Writes the machine's key and the company's details into Urd's folder. */
export async function enroll(dir: string, controlUrl: string, token: string, version: string): Promise<FleetConfig> {
  const url = new URL(controlUrl);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("The control centre's address must start with https://");
  }
  if (!/^urd_enroll_[\w-]{20,}$/.test(token)) throw new Error("That doesn't look like an enrolment command's token. Copy the whole command from the control centre.");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const res = await fetch(new URL("/api/v1/enroll", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"), ...machineInfo(version) }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as { machineId?: string; org?: { id: string; name: string }; heartbeatSeconds?: number; policyKey?: string; error?: string };
  if (!res.ok || !j.machineId || !j.org) throw new Error(j.error ?? `The control centre answered ${res.status}`);
  fs.writeFileSync(machineKeyPath(dir), privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const cfg: FleetConfig = { controlUrl: url.origin, machineId: j.machineId, org: j.org, heartbeatSeconds: j.heartbeatSeconds ?? 60, enrolledAt: new Date().toISOString(), ...(validKey(j.policyKey) ? { policyKey: j.policyKey } : {}) };
  fs.writeFileSync(fleetPath(dir), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  return cfg;
}

function validKey(pem: unknown): pem is string {
  if (typeof pem !== "string" || pem.length > 1000) return false;
  try {
    return crypto.createPublicKey(pem).asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
}

export interface FleetState {
  ok: boolean;
  lastOk: number | null;
  error: string | null;
  /** The company removed this machine. */
  revoked: boolean;
}

/** Signed requests to the control centre, from the daemon. */
export class FleetLink {
  private key: crypto.KeyObject | null = null;
  private lastTime = 0;
  state: FleetState = { ok: false, lastOk: null, error: null, revoked: false };

  constructor(
    private dir: string,
    readonly cfg: FleetConfig,
    private version: string,
  ) {}

  private privateKey(): crypto.KeyObject {
    this.key ??= crypto.createPrivateKey(fs.readFileSync(machineKeyPath(this.dir)));
    return this.key;
  }

  async post(urlPath: string, body: unknown, opts: { timeoutMs?: number; signal?: AbortSignal } = {}, tries = 0): Promise<Record<string, unknown>> {
    const text = JSON.stringify(body);
    // Always later than the last request, even if the clock steps back.
    const time = String((this.lastTime = Math.max(Date.now(), this.lastTime + 1)));
    const sig = crypto.sign(null, Buffer.from(signingText("POST", urlPath, time, text)), this.privateKey()).toString("base64");
    const res = await fetch(new URL(urlPath, this.cfg.controlUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "x-urd-machine": this.cfg.machineId, "x-urd-time": time, "x-urd-signature": sig },
      body: text,
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 20_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // Two requests sent together can arrive the other way round, and the earlier one is refused unread. Sign it again.
    if (res.status === 409 && tries < 4) {
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 120 * (tries + 1)));
      return this.post(urlPath, body, opts, tries + 1);
    }
    if (res.status === 403 && j.revoked) {
      this.state = { ...this.state, ok: false, revoked: true, error: "This machine was removed from the company" };
      throw new Error(this.state.error!);
    }
    if (!res.ok) throw new Error(String(j.error ?? `The control centre answered ${res.status}`));
    return j;
  }

  /** The last record entry the control centre has stored, as it last told us. */
  recordAcked: number | null = null;
  recordError: string | null = null;

  async heartbeat(status: Record<string, unknown>, recordKey?: string | null, recordKeyEndorsement?: { upToSeq: number; sig: string } | null): Promise<void> {
    try {
      const j = await this.post("/api/v1/heartbeat", { ...machineInfo(this.version), status, ...(recordKey ? { recordKey } : {}), ...(recordKey && recordKeyEndorsement ? { recordKeyEndorsement } : {}) });
      if (typeof j.recordFrom === "number") this.recordAcked = j.recordFrom;
      if (typeof j.policyVersion === "number") this.policyVersion = j.policyVersion;
      // Joined before company policies existed: trust the first key the control centre gives, then keep it.
      if (!policyKeyFor(this.dir, this.cfg) && validKey(j.policyKey)) fs.writeFileSync(pinnedPolicyKeyPath(this.dir), j.policyKey, { mode: 0o600, flag: "wx" });
      this.state = { ok: true, lastOk: Date.now(), error: null, revoked: false };
    } catch (e) {
      if (!this.state.revoked) this.state = { ...this.state, ok: false, error: (e as Error).message };
    }
  }

  /** The newest company policy version, as the control centre last said. */
  policyVersion: number | null = null;

  /** Fetch the company's current policy: the signed document, checked by the caller. */
  async fetchPolicy(): Promise<{ doc: string; sig: string } | null> {
    const j = await this.post("/api/v1/policy", {});
    if (typeof j.doc !== "string" || typeof j.sig !== "string") return null;
    return { doc: j.doc, sig: j.sig };
  }

  /**
   * Ask the company's approvers, and wait for an answer until `untilMs`. Returns the signed answer,
   * or why there isn't one. The fingerprint is of the exact request sent, which the answer must name.
   */
  async askApprovers(
    request: Record<string, unknown>,
    untilMs: number,
    signal?: AbortSignal,
  ): Promise<{ doc: string; sig: string; request: string } | { problem: "timeout" | "unreachable" | "abandoned"; detail?: string }> {
    const sent = JSON.stringify(request);
    const fingerprint = crypto.createHash("sha256").update(sent).digest("hex");
    let id: string;
    try {
      const j = await this.post("/api/v1/approvals", request);
      if (typeof j.id !== "string") throw new Error("no request id");
      id = j.id;
    } catch (e) {
      return { problem: "unreachable", detail: (e as Error).message };
    }
    let failures = 0;
    while (Date.now() < untilMs) {
      if (signal?.aborted) return { problem: "abandoned" };
      try {
        const j = await this.post("/api/v1/approvals/answer", { id, waitMs: Math.min(10_000, Math.max(0, untilMs - Date.now() - 500)) });
        failures = 0;
        if (typeof j.doc === "string" && typeof j.sig === "string") return { doc: j.doc, sig: j.sig, request: fingerprint };
        if (j.status === "expired") return { problem: "timeout" };
      } catch (e) {
        // A blip shouldn't lose an answer that's coming; three in a row means the control centre is down.
        if (++failures >= 3) return { problem: "unreachable", detail: (e as Error).message };
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return { problem: "timeout" };
  }

  /** Leaving: the company hears it from this machine, signed, rather than finding it quiet. */
  async leave(): Promise<boolean> {
    try {
      await this.post("/api/v1/leave", {}, { timeoutMs: 8000 });
      return true;
    } catch {
      return false;
    }
  }

  private syncing = false;

  /**
   * Send record entries the control centre doesn't have yet, oldest first, in batches. Each
   * carries its fingerprint and signature, so the control centre can check nothing was changed.
   * At most `maxBatches` per call; the rest go next time.
   */
  async syncRecord(read: (after: number, limit: number) => Array<Record<string, unknown>>, maxBatches = 20): Promise<number> {
    if (this.syncing || this.recordAcked === null || this.state.revoked) return 0;
    this.syncing = true;
    let sent = 0;
    try {
      for (let i = 0; i < maxBatches; i++) {
        const batch = read(this.recordAcked, 200);
        if (!batch.length) break;
        // Keep each request well under the control centre's 1 MB limit.
        while (batch.length > 1 && JSON.stringify(batch).length > 800_000) batch.pop();
        const j = await this.post("/api/v1/record", { entries: batch });
        if (typeof j.acked !== "number" || j.acked <= this.recordAcked) throw new Error("the control centre didn't take the entries");
        sent += j.acked - this.recordAcked;
        this.recordAcked = j.acked;
      }
      this.recordError = null;
    } catch (e) {
      this.recordError = (e as Error).message;
    } finally {
      this.syncing = false;
    }
    return sent;
  }
}
