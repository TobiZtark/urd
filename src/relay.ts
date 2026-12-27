import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import webpush from "web-push";

/**
 * Ratatoskr: the relay between Urd on your computer and the Urd app on your phone.
 *
 * In Norse myth Ratatoskr is the squirrel who carries messages up and down the
 * world tree. This one carries sealed envelopes: everything it stores and
 * forwards is encrypted end to end, so it can't read your agents' actions or
 * forge an approval. What it can see: that a computer and a phone are paired,
 * when messages pass, and the fingerprints of your record (the "anchors"),
 * which let `urd verify` notice if recent entries were deleted.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, "..", "..", "relay", "public");
const CRYPTO_JS = path.join(here, "urd-crypto.js");
const MAX_BODY = 64 * 1024;
const MAX_BLOB = 32 * 1024;
const PAIRING_TTL_MS = 10 * 60_000;
const LONG_POLL_MS = 25_000;

export interface RelayOptions {
  host: string;
  port: number;
  dataDir: string;
  /** The public https address, used in pairing links. Defaults to the request's host. */
  publicUrl?: string;
  /** Contact for push services (VAPID subject). */
  contact?: string;
  log?: (line: string) => void;
  /** How long after Urd says it's stopping to tell the phone, if the computer hasn't come back (default 3 minutes). */
  stoppedAfterMs?: number;
}

export interface RunningRelay {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/sw.js": { file: "sw.js", type: "text/javascript; charset=utf-8" },
  "/sw-basic.js": { file: "sw-basic.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/glass.js": { file: "glass.js", type: "text/javascript; charset=utf-8" },
  "/motion.js": { file: "motion.js", type: "text/javascript; charset=utf-8" },
  "/fonts/geist.woff2": { file: "fonts/geist.woff2", type: "font/woff2" },
  "/fonts/geist-mono.woff2": { file: "fonts/geist-mono.woff2", type: "font/woff2" },
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json" },
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
  "/icon-192.png": { file: "icon-192.png", type: "image/png" },
  "/icon-512.png": { file: "icon-512.png", type: "image/png" },
  "/icon-maskable-512.png": { file: "icon-maskable-512.png", type: "image/png" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/badge-96.png": { file: "badge-96.png", type: "image/png" },
  "/logo-dark.svg": { file: "logo-dark.svg", type: "image/svg+xml" },
};

function token(): string {
  return crypto.randomBytes(32).toString("base64url");
}
function id(prefix: string): string {
  return prefix + crypto.randomBytes(9).toString("base64url");
}
function hash(t: string): string {
  return crypto.createHash("sha256").update(t).digest("hex");
}
function pairingCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(10);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function startRelay(opts: RelayOptions): Promise<RunningRelay> {
  const log = opts.log ?? ((l: string) => process.stderr.write(`[ratatoskr] ${l}\n`));
  fs.mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(opts.dataDir, "relay.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, pubkey TEXT NOT NULL, name TEXT, created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS phones (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, token_hash TEXT NOT NULL, pubkey TEXT NOT NULL,
      name TEXT, push_sub TEXT, created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pairings (code TEXT PRIMARY KEY, device_id TEXT NOT NULL, expires INTEGER NOT NULL, phone_id TEXT);
    CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, phone_id TEXT NOT NULL,
      kind TEXT NOT NULL, blob TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, phone_id TEXT NOT NULL,
      kind TEXT NOT NULL, blob TEXT NOT NULL, created INTEGER NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS anchors (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, seq INTEGER NOT NULL,
      hash TEXT NOT NULL, sig TEXT, created TEXT NOT NULL);
  `);
  // The phone's fingerprint key, passed to the computer at pairing (added in 0.23).
  if (!(db.prepare("PRAGMA table_info(phones)").all() as Array<{ name: string }>).some((c) => c.name === "fp")) db.exec("ALTER TABLE phones ADD COLUMN fp TEXT");

  // Newer columns, added to relays created before them.
  for (const col of ["last_seen INTEGER", "stopped_at INTEGER", "stopped_told INTEGER NOT NULL DEFAULT 0", "stopped_reason TEXT"]) {
    try {
      db.exec(`ALTER TABLE devices ADD COLUMN ${col}`);
    } catch {
      // already there
    }
  }

  // Push notification keys, created once.
  let vapid = db.prepare("SELECT value FROM config WHERE key = 'vapid'").get() as { value: string } | undefined;
  if (!vapid) {
    const keys = webpush.generateVAPIDKeys();
    db.prepare("INSERT INTO config (key, value) VALUES ('vapid', ?)").run(JSON.stringify(keys));
    vapid = { value: JSON.stringify(keys) };
  }
  const vapidKeys = JSON.parse(vapid.value) as { publicKey: string; privateKey: string };
  webpush.setVapidDetails(opts.contact ?? "mailto:security@urd.invalid", vapidKeys.publicKey, vapidKeys.privateKey);

  const waiters = new Map<string, Set<() => void>>();
  const notifyDevice = (deviceId: string) => {
    for (const w of waiters.get(deviceId) ?? []) w();
  };
  const registrations = new Map<string, number[]>();

  const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new HttpError(413, "too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
        } catch {
          reject(new HttpError(400, "invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const bearer = (req: http.IncomingMessage): string => {
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    if (!m) throw new HttpError(401, "missing token");
    return m[1]!;
  };
  const authDevice = (req: http.IncomingMessage) => {
    const row = db.prepare("SELECT * FROM devices WHERE token_hash = ?").get(hash(bearer(req))) as
      | { id: string; pubkey: string; stopped_at: number | null; stopped_told: number }
      | undefined;
    if (!row) throw new HttpError(401, "unknown device");
    // Any call from the computer means Urd is running there.
    db.prepare("UPDATE devices SET last_seen = ?, stopped_at = NULL, stopped_told = 0, stopped_reason = NULL WHERE id = ?").run(Date.now(), row.id);
    if (row.stopped_told) {
      for (const ph of phonesOf(row.id)) void push(ph, "Urd is running again", "Your computer is checking in with Urd again.");
    }
    return row;
  };
  const phonesOf = (deviceId: string) =>
    db.prepare("SELECT id, push_sub FROM phones WHERE device_id = ?").all(deviceId) as Array<{ id: string; push_sub: string | null }>;
  const authPhone = (req: http.IncomingMessage) => {
    const row = db.prepare("SELECT * FROM phones WHERE token_hash = ?").get(hash(bearer(req))) as
      | { id: string; device_id: string; push_sub: string | null }
      | undefined;
    if (!row) throw new HttpError(401, "unknown phone");
    return row;
  };
  const blobOf = (v: unknown): string => {
    if (typeof v !== "string" || !/^[A-Za-z0-9_-]+$/.test(v) || v.length > MAX_BLOB) throw new HttpError(400, "invalid blob");
    return v;
  };
  const kindOf = (v: unknown): string => {
    if (typeof v !== "string" || !/^[a-z]{1,20}$/.test(v)) throw new HttpError(400, "invalid kind");
    return v;
  };
  const baseUrl = (req: http.IncomingMessage) => {
    if (opts.publicUrl) return opts.publicUrl.replace(/\/$/, "");
    const proto = (req.headers["x-forwarded-proto"] as string) ?? "http";
    return `${proto}://${req.headers.host}`;
  };

  const testPushAt = new Map<string, number>();
  const push = async (phone: { id: string; push_sub: string | null }, title: string, body: string): Promise<boolean> => {
    if (!phone.push_sub) return false;
    try {
      await webpush.sendNotification(JSON.parse(phone.push_sub), JSON.stringify({ title, body }), { TTL: 300, urgency: "high" });
      return true;
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) db.prepare("UPDATE phones SET push_sub = NULL WHERE id = ?").run(phone.id);
      log(`push to ${phone.id} failed: ${status ?? (e as Error).message}`);
      return false;
    }
  };

  const route = async (req: http.IncomingMessage, url: URL): Promise<[number, unknown]> => {
    const p = url.pathname;
    const m = req.method;

    if (m === "GET" && p === "/health") return [200, { ok: true }];
    if (m === "GET" && p === "/v1/vapid") return [200, { publicKey: vapidKeys.publicKey }];

    // --- Computers ---------------------------------------------------------
    if (m === "POST" && p === "/v1/devices") {
      // Behind Fly.io's proxy every request comes from the proxy; it passes the real address on.
      const ip = (req.headers["fly-client-ip"] as string | undefined) ?? req.socket.remoteAddress ?? "?";
      const now = Date.now();
      const recent = (registrations.get(ip) ?? []).filter((t) => now - t < 3_600_000);
      if (recent.length >= 20) throw new HttpError(429, "too many registrations");
      registrations.set(ip, [...recent, now]);
      const body = await readBody(req);
      if (typeof body.pubkey !== "string" || body.pubkey.length > 200) throw new HttpError(400, "invalid pubkey");
      const deviceId = id("d_");
      const t = token();
      db.prepare("INSERT INTO devices (id, token_hash, pubkey, name, created) VALUES (?, ?, ?, ?, ?)").run(
        deviceId, hash(t), body.pubkey, String(body.name ?? "").slice(0, 60), new Date().toISOString(),
      );
      log(`device ${deviceId} registered`);
      return [200, { deviceId, deviceToken: t }];
    }

    if (m === "POST" && p === "/v1/device/pairings") {
      const dev = authDevice(req);
      const code = pairingCode();
      const expires = Date.now() + PAIRING_TTL_MS;
      db.prepare("INSERT INTO pairings (code, device_id, expires) VALUES (?, ?, ?)").run(code, dev.id, expires);
      return [200, { code, expires, url: `${baseUrl(req)}/pair/${code}` }];
    }

    let mm = /^\/v1\/device\/pairings\/([A-Z0-9]{10})$/.exec(p);
    if (m === "GET" && mm) {
      const dev = authDevice(req);
      const row = db.prepare("SELECT * FROM pairings WHERE code = ? AND device_id = ?").get(mm[1]!, dev.id) as
        | { phone_id: string | null; expires: number }
        | undefined;
      if (!row) throw new HttpError(404, "no such pairing");
      if (!row.phone_id) return [200, { status: row.expires < Date.now() ? "expired" : "waiting" }];
      const phone = db.prepare("SELECT id, pubkey, name, fp FROM phones WHERE id = ?").get(row.phone_id) as { id: string; pubkey: string; name: string; fp: string | null };
      let phoneFp: unknown = null;
      try {
        phoneFp = phone.fp ? JSON.parse(phone.fp) : null;
      } catch {
        phoneFp = null;
      }
      return [200, { status: "joined", phoneId: phone.id, phonePubkey: phone.pubkey, phoneName: phone.name, phoneFp }];
    }

    if (m === "POST" && p === "/v1/device/messages") {
      const dev = authDevice(req);
      const body = await readBody(req);
      const phone = db.prepare("SELECT * FROM phones WHERE id = ? AND device_id = ?").get(String(body.phoneId), dev.id) as
        | { id: string; push_sub: string | null }
        | undefined;
      if (!phone) throw new HttpError(404, "no such phone");
      const kind = kindOf(body.kind);
      const ttl = Math.min(Math.max(Number(body.ttl) || 600, 30), 86_400) * 1000;
      const r = db.prepare("INSERT INTO messages (device_id, phone_id, kind, blob, created, expires) VALUES (?, ?, ?, ?, ?, ?)").run(
        dev.id, phone.id, kind, blobOf(body.blob), Date.now(), Date.now() + ttl,
      );
      // The notification carries no details: those stay encrypted until the app opens them.
      if (kind === "approval") void push(phone, "Urd needs your approval", "An agent is waiting. Open Urd to review.");
      else if (kind === "alert") void push(phone, "Urd alert", "Something worth a look. Open Urd.");
      else if (kind === "digest") void push(phone, "Your Urd digest", "What your agents did. Open Urd.");
      return [200, { id: Number(r.lastInsertRowid) }];
    }

    if (m === "GET" && p === "/v1/device/inbox") {
      const dev = authDevice(req);
      // With ack=N the computer confirms it has handled every message up to N. Messages stay
      // here until confirmed, so one lost on the way (a sleeping laptop, a dropped connection)
      // is sent again. Without ack (older computers), a message is sent once.
      const ackRaw = url.searchParams.get("ack");
      const ack = ackRaw === null ? null : Number(ackRaw);
      if (ack !== null && Number.isFinite(ack)) db.prepare("DELETE FROM inbox WHERE device_id = ? AND id <= ?").run(dev.id, ack);
      db.prepare("DELETE FROM inbox WHERE device_id = ? AND created < ?").run(dev.id, Date.now() - 86_400_000);
      const take = () => {
        if (ack !== null) {
          return db.prepare("SELECT id, phone_id, kind, blob FROM inbox WHERE device_id = ? AND id > ? ORDER BY id LIMIT 100").all(dev.id, ack) as Array<{ id: number }>;
        }
        const rows = db.prepare("SELECT id, phone_id, kind, blob FROM inbox WHERE device_id = ? AND delivered = 0 ORDER BY id").all(dev.id) as Array<{
          id: number;
        }>;
        if (rows.length) db.prepare(`UPDATE inbox SET delivered = 1 WHERE id IN (${rows.map(() => "?").join(",")})`).run(...rows.map((r) => r.id));
        return rows;
      };
      let rows = take();
      const wait = Math.min(Number(url.searchParams.get("wait") ?? 0), LONG_POLL_MS / 1000) * 1000;
      if (rows.length === 0 && wait > 0) {
        await new Promise<void>((resolve) => {
          const set = waiters.get(dev.id) ?? new Set();
          waiters.set(dev.id, set);
          const done = () => {
            clearTimeout(timer);
            set.delete(done);
            resolve();
          };
          const timer = setTimeout(done, wait);
          set.add(done);
          req.on("close", done);
        });
        rows = take();
      }
      return [200, { messages: rows }];
    }

    // Which of this computer's phones can be notified, so urd doctor can say when one can't.
    if (m === "GET" && p === "/v1/device/phones") {
      const dev = authDevice(req);
      return [200, { phones: phonesOf(dev.id).map((r) => ({ id: r.id, push: !!r.push_sub })) }];
    }

    // A test notification to every phone of this computer, at most once a minute.
    if (m === "POST" && p === "/v1/device/test-push") {
      const dev = authDevice(req);
      const last = testPushAt.get(dev.id) ?? 0;
      if (Date.now() - last < 60_000) return [429, { error: "a test was sent less than a minute ago" }];
      testPushAt.set(dev.id, Date.now());
      const phones = phonesOf(dev.id);
      const results = await Promise.all(phones.map((ph) => push(ph, "Urd test notification", "Notifications from your computer reach this phone.")));
      return [200, { phones: phones.length, sent: results.filter(Boolean).length }];
    }

    // Urd is shutting down. If the computer doesn't check in again soon (a restart takes a minute or
    // two), its phones are told: Urd being switched off is something you should hear about.
    if (m === "POST" && p === "/v1/device/goodbye") {
      const dev = authDevice(req);
      const body = await readBody(req).catch(() => ({}) as Record<string, unknown>);
      const reason = body.reason === "crash" ? "crash" : null;
      db.prepare("UPDATE devices SET stopped_at = ?, stopped_told = 0, stopped_reason = ? WHERE id = ?").run(Date.now(), reason, dev.id);
      return [200, { ok: true }];
    }

    if (m === "POST" && p === "/v1/device/anchors") {
      const dev = authDevice(req);
      const body = await readBody(req);
      if (typeof body.seq !== "number" || typeof body.hash !== "string" || !/^[0-9a-f]{64}$/.test(body.hash)) {
        throw new HttpError(400, "invalid anchor");
      }
      db.prepare("INSERT INTO anchors (device_id, seq, hash, sig, created) VALUES (?, ?, ?, ?, ?)").run(
        dev.id, body.seq, body.hash, typeof body.sig === "string" ? body.sig.slice(0, 200) : null, new Date().toISOString(),
      );
      db.prepare("DELETE FROM anchors WHERE device_id = ? AND id NOT IN (SELECT id FROM anchors WHERE device_id = ? ORDER BY id DESC LIMIT 1000)").run(
        dev.id, dev.id,
      );
      return [200, { ok: true }];
    }

    if (m === "GET" && p === "/v1/device/anchors/latest") {
      const dev = authDevice(req);
      const row = db.prepare("SELECT seq, hash, sig, created FROM anchors WHERE device_id = ? ORDER BY seq DESC, id DESC LIMIT 1").get(dev.id);
      return [200, { anchor: row ?? null }];
    }

    // --- Phones ------------------------------------------------------------
    mm = /^\/v1\/pair\/([A-Z0-9]{10})$/.exec(p);
    if (m === "POST" && mm) {
      const body = await readBody(req);
      if (typeof body.pubkey !== "string" || body.pubkey.length > 200) throw new HttpError(400, "invalid pubkey");
      const row = db.prepare("SELECT * FROM pairings WHERE code = ?").get(mm[1]!) as
        | { device_id: string; expires: number; phone_id: string | null }
        | undefined;
      if (!row || row.expires < Date.now()) throw new HttpError(404, "This pairing link has expired. Run urd pair again.");
      if (row.phone_id) throw new HttpError(409, "This pairing link was already used.");
      const phoneId = id("p_");
      const t = token();
      // The fingerprint key is passed on as sent. The relay can't change it unnoticed: it's in the code you compare.
      const fp = body.fp && typeof body.fp === "object" ? JSON.stringify(body.fp).slice(0, 4096) : null;
      db.prepare("INSERT INTO phones (id, device_id, token_hash, pubkey, name, created, fp) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        phoneId, row.device_id, hash(t), body.pubkey, String(body.name ?? "Phone").slice(0, 60), new Date().toISOString(), fp,
      );
      db.prepare("UPDATE pairings SET phone_id = ? WHERE code = ?").run(phoneId, mm[1]!);
      const dev = db.prepare("SELECT pubkey FROM devices WHERE id = ?").get(row.device_id) as { pubkey: string };
      log(`phone ${phoneId} joined device ${row.device_id}`);
      return [200, { phoneId, phoneToken: t, deviceId: row.device_id, devicePubkey: dev.pubkey }];
    }

    if (m === "POST" && p === "/v1/phone/push") {
      const phone = authPhone(req);
      const body = await readBody(req);
      const sub = body.subscription as { endpoint?: unknown } | undefined;
      if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint)) throw new HttpError(400, "invalid subscription");
      db.prepare("UPDATE phones SET push_sub = ? WHERE id = ?").run(JSON.stringify(sub), phone.id);
      return [200, { ok: true }];
    }

    if (m === "GET" && p === "/v1/phone/messages") {
      const phone = authPhone(req);
      const after = Number(url.searchParams.get("after") ?? 0);
      const rows = db
        .prepare("SELECT id, kind, blob, created FROM messages WHERE phone_id = ? AND id > ? AND expires > ? ORDER BY id LIMIT 100")
        .all(phone.id, after, Date.now());
      return [200, { messages: rows }];
    }

    if (m === "POST" && p === "/v1/phone/replies") {
      const phone = authPhone(req);
      const body = await readBody(req);
      db.prepare("INSERT INTO inbox (device_id, phone_id, kind, blob, created) VALUES (?, ?, ?, ?, ?)").run(
        phone.device_id, phone.id, kindOf(body.kind), blobOf(body.blob), Date.now(),
      );
      notifyDevice(phone.device_id);
      return [200, { ok: true }];
    }

    // When the computer last checked in, so the phone can show it.
    if (m === "GET" && p === "/v1/phone/device") {
      const phone = authPhone(req);
      const row = db.prepare("SELECT last_seen, stopped_at FROM devices WHERE id = ?").get(phone.device_id) as { last_seen: number | null; stopped_at: number | null } | undefined;
      return [200, { lastSeen: row?.last_seen ?? null, stoppedAt: row?.stopped_at ?? null, now: Date.now() }];
    }

    if (m === "GET" && p === "/v1/phone/anchor") {
      const phone = authPhone(req);
      const row = db.prepare("SELECT seq, created FROM anchors WHERE device_id = ? ORDER BY seq DESC, id DESC LIMIT 1").get(phone.device_id);
      return [200, { anchor: row ?? null }];
    }

    // --- The phone app -----------------------------------------------------
    if (m === "GET") {
      if (p === "/urd-crypto.js") return [200, { __file: CRYPTO_JS, __type: "text/javascript; charset=utf-8" }];
      const s = STATIC[p] ?? (/^\/pair\/[A-Z0-9]{10}$/.test(p) ? STATIC["/"] : undefined);
      if (s) return [200, { __file: path.join(PUBLIC_DIR, s.file), __type: s.type }];
    }
    throw new HttpError(404, "not found");
  };

  // Tell phones when Urd stopped on their computer and hasn't come back.
  const stoppedAfter = opts.stoppedAfterMs ?? 180_000;
  const stoppedTimer = setInterval(() => {
    const due = db.prepare("SELECT id, stopped_at, stopped_reason FROM devices WHERE stopped_at IS NOT NULL AND stopped_told = 0 AND stopped_at < ?").all(Date.now() - stoppedAfter) as Array<{ id: string; stopped_at: number; stopped_reason: string | null }>;
    for (const d of due) {
      db.prepare("UPDATE devices SET stopped_told = 1 WHERE id = ?").run(d.id);
      for (const ph of phonesOf(d.id)) {
        if (d.stopped_reason === "crash") void push(ph, "Urd crashed on your computer", "It hasn't come back, so your agents are blocked. On your computer, run urd doctor and urd log.");
        else void push(ph, "Urd stopped on your computer", "It was switched off and hasn't come back. If you didn't shut down or stop it yourself, check your computer.");
      }
      log(`device ${d.id} stopped and didn't come back; phones told`);
    }
  }, Math.max(200, Math.min(30_000, Math.floor(stoppedAfter / 3))));
  stoppedTimer.unref();

  let cleanedAt = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://relay");
    // Clean out expired material, at most once a minute.
    if (Date.now() - cleanedAt > 60_000) {
      cleanedAt = Date.now();
      db.prepare("DELETE FROM messages WHERE expires < ?").run(Date.now());
      db.prepare("DELETE FROM pairings WHERE expires < ? AND phone_id IS NULL").run(Date.now() - 86_400_000);
      db.prepare("DELETE FROM inbox WHERE delivered = 1 AND created < ?").run(Date.now() - 86_400_000);
    }
    try {
      const [status, body] = await route(req, url);
      const b = body as { __file?: string; __type?: string };
      if (b && b.__file) {
        const data = fs.readFileSync(b.__file);
        res.writeHead(200, {
          "content-type": b.__type!,
          "cache-control": "no-cache",
          "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          ...(url.pathname === "/sw.js" ? { "service-worker-allowed": "/" } : {}),
        });
        res.end(data);
        return;
      }
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(text);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`error: ${(e as Error).message}`);
      if (!res.headersSent) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: e instanceof HttpError ? e.message : "server error" }));
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      log(`Ratatoskr listening on ${opts.host}:${port}`);
      resolve({
        server,
        port,
        close: () =>
          new Promise<void>((r) => {
            clearInterval(stoppedTimer);
            for (const set of waiters.values()) for (const w of set) w();
            server.closeAllConnections?.();
            server.close(() => {
              db.close();
              r();
            });
          }),
      });
    });
  });
}
