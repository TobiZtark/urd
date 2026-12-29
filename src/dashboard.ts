/**
 * `urd dashboard`: a local, read-only view of the record in your browser.
 *
 * The daemon doesn't talk to web browsers (a web page could otherwise read your
 * record). This small server runs as you, listens only on 127.0.0.1, and only
 * answers requests that carry a secret made fresh each time it starts, so
 * other web pages and other programs' links can't read through it. It relays
 * a few read-only questions to the daemon. What it can change only ever makes things safer:
 * stop agents, end or turn down approvals, and put files back.
 */
import { endAll, type One } from "./running.js";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { request, type Endpoint } from "./client.js";
import { prepareUndo, previewRollback, rollbackSession, runUndo } from "./undo.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const PAGE = path.join(ROOT, "dashboard", "index.html");
/** The page's own files. The picture is shared with the phone app, so both draw the same thing. */
const FILES: Record<string, { file: string; type: string }> = {
  "/app.js": { file: "dashboard/app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "dashboard/app.css", type: "text/css; charset=utf-8" },
  "/report.css": { file: "dashboard/report.css", type: "text/css; charset=utf-8" },
  "/glass.js": { file: "relay/public/glass.js", type: "text/javascript; charset=utf-8" },
  "/motion.js": { file: "relay/public/motion.js", type: "text/javascript; charset=utf-8" },
  "/logo.svg": { file: "relay/public/logo-dark.svg", type: "image/svg+xml" },
  "/fonts/geist.woff2": { file: "relay/public/fonts/geist.woff2", type: "font/woff2" },
  "/fonts/geist-mono.woff2": { file: "relay/public/fonts/geist-mono.woff2", type: "font/woff2" },
};

/** Daemon questions the page may ask. Nothing else is relayed. */
const READ_ONLY = new Set(["/log", "/status", "/verify", "/entry", "/snapshots", "/health", "/pending", "/summary", "/sessions", "/page", "/watches", "/export", "/diff", "/trusts", "/shadow", "/lineage", "/live", "/activity", "/action"]);

export interface RunningDashboard {
  url: string;
  close(): Promise<void>;
}

/** The dashboard runs as you, so it can end your agents' commands. Urd's daemon, as its own user, only says which. */
function endHere(answer: unknown): void {
  const a = answer as { ones?: One[]; ended?: { ones?: One[] } } | null, ones = a?.ones ?? a?.ended?.ones;
  if (!ones?.length) return;
  void endAll(ones).catch(() => {});
  if (a?.ones) delete a.ones;
  if (a?.ended) delete a.ended.ones;
}

export function startDashboard(ep: Endpoint, port = 0): Promise<RunningDashboard> {
  const secret = crypto.randomBytes(24).toString("base64url");
  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: string | object, type = "application/json") => {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end(text);
    };
    try {
      // Only this computer, by its numeric address: stops DNS-rebinding tricks.
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (host !== "127.0.0.1") return send(403, { error: "open the dashboard with the address urd dashboard printed" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] !== secret) return send(403, { error: "missing or wrong dashboard key; run urd dashboard again" });
      const rest = "/" + parts.slice(1).join("/");
      if (req.method === "GET" && (rest === "/" || rest === "/index.html")) {
        return send(200, fs.readFileSync(PAGE, "utf8"), "text/html; charset=utf-8");
      }
      const own = FILES[rest];
      if (req.method === "GET" && own) {
        res.writeHead(200, { "content-type": own.type, "cache-control": rest.startsWith("/fonts/") ? "max-age=86400" : "no-store", "x-content-type-options": "nosniff" });
        return res.end(fs.readFileSync(path.join(ROOT, own.file)));
      }
      // What rolling back a whole session would change.
      if (req.method === "GET" && rest === "/api/rollback-plan") {
        const ref = { agent: url.searchParams.get("agent") ?? "", session: url.searchParams.get("session") || null, cwd: url.searchParams.get("cwd") || null };
        return send(200, await previewRollback(ep, ref));
      }

      // What undoing an entry would change. Runs as you, because only you can read your files.
      if (req.method === "GET" && rest === "/api/undo-plan") {
        const p = await prepareUndo(ep, Number(url.searchParams.get("seq")));
        if (!p.ok) return send(200, { ok: false, message: p.message });
        const { plan } = p;
        return send(200, { ok: true, tampered: p.tampered, created: p.created, root: plan.root, restore: plan.restore, recreate: plan.recreate, remove: plan.remove, newer: plan.newer, damaged: plan.damaged, unchanged: plan.unchanged, linked: plan.linked, unchecked: plan.unchecked.length, lost: plan.leftOut.filter((f) => !fs.existsSync(path.join(plan.root, f))), kept: p.kept });
      }

      if (req.method === "GET" && rest.startsWith("/api/")) {
        const target = rest.slice(4);
        if (!READ_ONLY.has(target)) return send(404, { error: "not available" });
        const r = await request(ep, "GET", target + url.search, undefined, 20_000);
        return send(r.status, r.json as object);
      }
      // The few changes this page may make, only from this page (checked by origin):
      // stop agents, end or turn down an approval, and undo (which is recorded and can itself be undone).
      // Nothing here lets an agent do more: that takes your phone, or an administrator password.
      if (req.method === "POST" && rest.startsWith("/api/")) {
        // Browsers always send Origin with a POST; a request without one didn't come from this page.
        const origin = req.headers.origin;
        if (origin !== `http://127.0.0.1:${(server.address() as { port: number }).port}`) return send(403, { error: "wrong origin" });
        if (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin") return send(403, { error: "wrong origin" });
        if (rest === "/api/freeze") {
          const body = await new Promise<string>((resolve) => {
            let b = "";
            req.on("data", (c) => (b += c));
            req.on("end", () => resolve(b));
          });
          const r = await request(ep, "POST", "/freeze", body || "{}", 15_000);
          endHere(r.json);
          return send(r.status, r.json as object);
        }
        if (rest === "/api/grants/revoke") {
          const body = await new Promise<string>((resolve) => {
            let b = "";
            req.on("data", (c) => (b += c));
            req.on("end", () => resolve(b));
          });
          const r = await request(ep, "POST", "/grants/revoke", body || "{}", 10_000);
          return send(r.status, r.json as object);
        }
        if (rest === "/api/rollback") {
          const body = await new Promise<string>((resolve) => {
            let b = "";
            req.on("data", (c) => (b += c));
            req.on("end", () => resolve(b));
          });
          const ref = JSON.parse(body || "{}") as { agent?: string; session?: string | null; cwd?: string | null };
          if (!ref.agent) return send(400, { error: "which session?" });
          return send(200, await rollbackSession(ep, { agent: ref.agent, session: ref.session ?? null, cwd: ref.cwd ?? null }));
        }
        for (const [path_, daemonPath] of [["/api/stop", "/stop"], ["/api/deny-all", "/deny-all"], ["/api/allowances/remove", "/allowances/remove"], ["/api/watches/add", "/watches/add"], ["/api/trust/end", "/trust/end"], ["/api/shadow/end", "/shadow/end"], ["/api/work/end", "/work/end"], ["/api/work/dismiss", "/work/dismiss"], ["/api/end-running", "/end-running"]] as const) {
          if (rest !== path_) continue;
          const body = await new Promise<string>((resolve) => {
            let b = "";
            req.on("data", (c) => (b += c));
            req.on("end", () => resolve(b));
          });
          const r = await request(ep, "POST", daemonPath, body || "{}", 15_000);
          endHere(r.json);
          return send(r.status, r.json as object);
        }
        if (rest === "/api/undo") {
          const body = await new Promise<string>((resolve) => {
            let b = "";
            req.on("data", (c) => (b += c));
            req.on("end", () => resolve(b));
          });
          const { seq, exact } = JSON.parse(body || "{}") as { seq?: number; exact?: boolean };
          const p = await prepareUndo(ep, Number(seq));
          if (!p.ok) return send(400, { error: p.message });
          const r = await runUndo(ep, p, !!exact, "the dashboard");
          return send(200, r);
        }
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send(502, { error: `Urd isn't answering: ${(e as Error).message}` });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const p = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${p}/${secret}/`,
        close: () => new Promise<void>((r) => {
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}
