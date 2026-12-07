import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hookStatus, managedDropInPath } from "./hookConfig.js";
import { userHome } from "./paths.js";

/**
 * Checks run when a Claude Code session starts.
 *
 * The facts are gathered by a process running as the user (only the user can
 * read their settings), then compared by the daemon with what it saw at the
 * last session start. Only the parts that matter for safety are compared,
 * hooks, permissions and the hook kill switch, so changing your theme doesn't
 * raise a warning.
 */

export interface SettingsFact {
  path: string;
  exists: boolean;
  /** Fingerprint of the safety-relevant parts: hooks, permissions, disableAllHooks. */
  safetyHash: string | null;
  disableAllHooks: boolean;
  unreadable?: boolean;
}

export interface SessionFacts {
  settings: SettingsFact[];
  managedHook: boolean;
}

function fact(file: string): SettingsFact {
  if (!fs.existsSync(file)) return { path: file, exists: false, safetyHash: null, disableAllHooks: false };
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const relevant = JSON.stringify({ hooks: doc.hooks ?? null, permissions: doc.permissions ?? null, disableAllHooks: doc.disableAllHooks ?? null });
    return {
      path: file,
      exists: true,
      safetyHash: crypto.createHash("sha256").update(relevant).digest("hex"),
      disableAllHooks: doc.disableAllHooks === true,
    };
  } catch {
    return { path: file, exists: true, safetyHash: null, disableAllHooks: false, unreadable: true };
  }
}

export function collectSessionFacts(cwd: string | undefined): SessionFacts {
  const home = userHome();
  const files = [path.join(home, ".claude", "settings.json"), path.join(home, ".claude", "settings.local.json")];
  if (cwd && path.resolve(cwd) !== path.resolve(home)) {
    files.push(path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.local.json"));
  }
  return {
    settings: files.map(fact),
    managedHook: hookStatus(path.join(home, ".nonexistent-urd"), managedDropInPath()).installed,
  };
}

export interface SessionReview {
  warnings: string[];
  tier: "low" | "medium" | "high";
}

/** Compare this session's facts with the last session's. */
export function reviewSession(now: SessionFacts, before: SessionFacts | null): SessionReview {
  const warnings: string[] = [];
  let tier: SessionReview["tier"] = "low";
  const raise = (t: SessionReview["tier"]) => {
    if (t === "high" || (t === "medium" && tier === "low")) tier = t;
  };
  for (const s of now.settings) {
    if (s.disableAllHooks) {
      warnings.push(`Hooks are switched off in ${s.path} ("disableAllHooks": true). Check that Urd is still being asked.`);
      raise("high");
    }
    if (s.unreadable) {
      warnings.push(`${s.path} is not valid JSON.`);
      raise("medium");
    }
    const prev = before?.settings.find((p) => p.path === s.path);
    if (prev && prev.safetyHash !== s.safetyHash && (prev.exists || s.exists)) {
      warnings.push(`The hooks or permissions in ${s.path} changed since the last session.`);
      raise("medium");
    }
  }
  if (before?.managedHook && !now.managedHook) {
    warnings.push("Urd's managed hook is gone since the last session.");
    raise("high");
  }
  return { warnings, tier };
}
