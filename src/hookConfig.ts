import fs from "node:fs";
import path from "node:path";
import { userHome } from "./paths.js";

/**
 * Adds or removes Urd's hook in Claude Code's settings.json.
 *
 * The hook sends every tool call to the local daemon and uses
 * `onFailure: "block"`, so if Urd is down or errors, the call is blocked
 * rather than waved through. That option needs Claude Code 2.1.295 or later.
 */

export function claudeSettingsPath(): string {
  return path.join(userHome(), ".claude", "settings.json");
}

/**
 * Claude Code's managed-settings drop-in folder. Files here belong to root and
 * override user settings, so an agent running as the user can't remove Urd's hook.
 */
export function managedDropInPath(): string {
  if (process.env.URD_MANAGED_SETTINGS) return process.env.URD_MANAGED_SETTINGS;
  const dir =
    process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.d" : "/etc/claude-code/managed-settings.d";
  return path.join(dir, "50-urd.json");
}

/** Write Urd's hook as a managed-settings drop-in file (needs root). */
export function installManagedHook(handler: HookHandler, file = managedDropInPath()): { file: string } {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.tmp-${process.pid}`;
  const doc = { hooks: groupsFor(handler) };
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o644 });
  fs.renameSync(tmp, file);
  return { file };
}

interface HookHandler {
  type: string;
  url?: string;
  [k: string]: unknown;
}
interface MatcherGroup {
  matcher?: string;
  hooks?: HookHandler[];
  [k: string]: unknown;
}
type Settings = Record<string, unknown> & { hooks?: Record<string, MatcherGroup[]> };

function isUrdHandler(h: HookHandler): boolean {
  if (h.type === "http") {
    return typeof h.url === "string" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/hook\/claude-code(\?.*)?$/.test(h.url);
  }
  if (h.type === "command") {
    return typeof h.command === "string" && /\burd(\.js)?["']?\s+hook\b/.test(h.command);
  }
  return false;
}

/** How long Claude Code waits for the hook, and how long Urd gives itself: always less, so it answers in time. */
export const HOOK_TIMEOUT_S = 180;
export const HOOK_DEADLINE_S = 170;

/** How long a stopped session can still be woken by your yes. */
export const WAKE_WITHIN_S = 16 * 3600;

/** A hook that talks to the daemon over a local TCP port (development). */
export function httpHandler(port: number): HookHandler {
  return {
    type: "http",
    // The deadline tells Urd how long Claude Code will wait, so Urd always answers in time.
    url: `http://127.0.0.1:${port}/hook/claude-code?deadline=${HOOK_DEADLINE_S}`,
    // Long enough to wait for an answer from your phone.
    timeout: HOOK_TIMEOUT_S,
    onFailure: "block",
    statusMessage: "Checking with Urd",
  };
}

/**
 * A hook that runs `urd hook`, which talks to the daemon's Unix socket.
 * Exit code 2 blocks the call when Urd can't be reached; onFailure blocks it when the hook itself fails.
 */
export function commandHandler(command: string): HookHandler {
  const cmd = /--deadline\b/.test(command) ? command : `${command} --deadline ${HOOK_DEADLINE_S}`;
  // Without onFailure, Claude Code runs the call when the hook can't start, crashes, is killed or
  // times out: only exit code 2 blocks. Needs Claude Code 2.1.295 or later (urd doctor checks).
  return { type: "command", command: cmd, timeout: HOOK_TIMEOUT_S, onFailure: "block", statusMessage: "Checking with Urd (taking a while? it may be waiting for you on your phone)" };
}

function readSettings(file: string): Settings {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (text.trim() === "") return {};
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Settings;
  } catch (e) {
    throw new Error(`${file} is not valid JSON, so Urd won't touch it: ${(e as Error).message}`);
  }
}

function writeSettings(file: string, settings: Settings): string | null {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup: string | null = null;
  if (fs.existsSync(file)) {
    backup = `${file}.urd-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(file, backup);
  }
  const tmp = `${file}.urd-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return backup;
}

function withoutUrd(groups: MatcherGroup[]): MatcherGroup[] {
  return groups
    .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isUrdHandler(h)) }))
    .filter((g) => (g.hooks ?? []).length > 0);
}

/** The hook events Urd listens to. PreToolUse decides; the others record. */
export const URD_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "SessionStart", "UserPromptSubmit", "Stop"] as const;

function groupsFor(handler: HookHandler): Record<string, MatcherGroup[]> {
  // Only the deciding hook blocks on failure; the recording hooks must never get in the way.
  const recorder: HookHandler = { ...handler, timeout: 15 };
  delete recorder.onFailure;
  // The note after each call only records that it ran, so Claude Code needn't wait for it.
  // Background running exists for command hooks only.
  const background: HookHandler = handler.type === "command" ? { ...recorder, async: true } : recorder;
  return {
    PreToolUse: [{ matcher: "*", hooks: [handler] }],
    PostToolUse: [{ matcher: "*", hooks: [background] }],
    // A command that failed can still have shown a secret, or shown that it didn't.
    PostToolUseFailure: [{ matcher: "*", hooks: [background] }],
    SessionStart: [{ hooks: [recorder] }],
    // Tells Urd you're at the computer. Only the time is kept, never what you typed.
    UserPromptSubmit: [{ hooks: [recorder] }],
    // Before it stops, it hears what you've said yes to since. After, a hook in the background waits
    // for your yes and wakes it. It ends at once when nothing is waiting for you.
    Stop: [{ hooks: handler.type === "command" ? [recorder, { ...recorder, command: `${handler.command} --wait`, async: true, asyncRewake: true, timeout: WAKE_WITHIN_S }] : [recorder] }],
  };
}

export function installHook(handler: HookHandler, file = claudeSettingsPath()): { file: string; backup: string | null } {
  const settings = readSettings(file);
  const hooks: Record<string, MatcherGroup[]> = { ...(settings.hooks ?? {}) };
  const ours = groupsFor(handler);
  for (const event of URD_EVENTS) {
    hooks[event] = [...withoutUrd(hooks[event] ?? []), ...ours[event]!];
  }
  settings.hooks = hooks;
  const backup = writeSettings(file, settings);
  return { file, backup };
}

export function uninstallHook(file = claudeSettingsPath()): { file: string; removed: boolean; backup: string | null } {
  if (!fs.existsSync(file)) return { file, removed: false, backup: null };
  const settings = readSettings(file);
  if (!settings.hooks) return { file, removed: false, backup: null };
  const before = JSON.stringify(settings.hooks);
  for (const event of URD_EVENTS) {
    const groups = settings.hooks[event];
    if (!groups) continue;
    const kept = withoutUrd(groups);
    if (kept.length > 0) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (JSON.stringify(settings.hooks) === before) return { file, removed: false, backup: null };
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  const backup = writeSettings(file, settings);
  return { file, removed: true, backup };
}

export interface HookStatus {
  installed: boolean;
  /** True when the hook lives in root-owned managed settings. */
  managed?: boolean;
  /** The URL or command Claude Code uses to reach Urd. */
  target?: string;
  failsClosed: boolean;
  /** False when the hook is from an older Urd (missing events, or too short to wait for the phone). */
  current?: boolean;
  /** Seconds Claude Code waits for the hook. */
  timeout?: number;
}

export function hookStatus(file = claudeSettingsPath(), managedFile: string | null = managedDropInPath()): HookStatus {
  if (managedFile) {
    const managed = hookStatus(managedFile, null);
    if (managed.installed) return { ...managed, managed: true };
  }
  try {
    const settings = readSettings(file);
    for (const g of settings.hooks?.PreToolUse ?? []) {
      const matchesAll = g.matcher === undefined || g.matcher === "" || g.matcher === "*";
      for (const h of g.hooks ?? []) {
        if (isUrdHandler(h) && matchesAll) {
          const everyEvent = URD_EVENTS.every((ev) => (settings.hooks?.[ev] ?? []).some((gg) => (gg.hooks ?? []).some(isUrdHandler)));
          return {
            installed: true,
            current: everyEvent && Number(h.timeout ?? 0) >= HOOK_TIMEOUT_S && /deadline/.test(String(h.command ?? h.url ?? "")),
            timeout: Number(h.timeout ?? 0) || undefined,
            target: (h.url ?? h.command) as string,
            failsClosed: h.onFailure === "block",
          };
        }
      }
    }
  } catch {
    // unreadable settings: report as not installed
  }
  return { installed: false, failsClosed: false };
}
