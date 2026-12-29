/**
 * Telling an agent what you decided after it moved on.
 *
 * Something needed you, nobody answered, and it was saved. When you say yes hours later, the agent
 * has to try it again, so it has to hear. Claude Code hears at its next action, just before it would
 * stop, or, once it has stopped, through a background hook that waits here and wakes it.
 *
 * Only the session that asked is told, and a yes still covers exactly that action, once.
 */
import type { Caller } from "./caller.js";
import type { Daemon, HookInput } from "./context.js";
import { APPROVED_FOR_MS, type Heard, type Skipped } from "./work.js";

/** Agents Urd can tell by itself. The others hear from you. */
export const HEARS = new Set(["claude-code"]);
const LINE = 300;

export function laterNews(list: Skipped[]): string {
  const line = (s: Skipped) => `#${s.seq}: ${s.what.length > LINE ? s.what.slice(0, LINE) + "…" : s.what}`;
  const yes = list.filter((s) => s.approvedAt), no = list.filter((s) => s.refusedAt), parts: string[] = [];
  if (yes.length) {
    const until = new Date(Math.min(...yes.map((s) => s.approvedAt!)) + APPROVED_FOR_MS).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    parts.push(`Urd: the user has since approved, once each, ${yes.length === 1 ? "this action that was" : "these actions that were"} left out earlier. If ${yes.length === 1 ? "it's" : "they're"} still needed, run exactly the same thing again before ${until}; it won't ask. Urd holds the approval and checks the action again when you run it, so you don't have to take this note's word for it. ${yes.map(line).join(" | ")}`);
  }
  if (no.length) parts.push(`Urd: the user decided against ${no.length === 1 ? "this" : "these"}, so leave ${no.length === 1 ? "it" : "them"} out and don't try again. ${no.map(line).join(" | ")}`);
  return parts.join("\n");
}

export function laterControl(core: Daemon): void {
  interface Waiting { session: string; go: (text: string | null) => void }
  const waiting = new Map<string, Waiting>();
  const stopped = (call: HookInput) => core.state.frozen || !!core.stopFor("claude-code", call.session_id, call.cwd);

  /** What this session should hear now, or nothing. Marks it as told. */
  core.newsFor = (call, how: Heard) => {
    if (stopped(call)) return null;
    const list = core.work.news("claude-code", call.session_id, call.cwd, (call as { agent_id?: unknown }).agent_id, how).slice(0, 10);
    if (!list.length) return null;
    core.work.toldAbout(list, how);
    return laterNews(list);
  };

  /** The session is at work again, so it hears that way. */
  core.sessionActive = (session) => {
    if (session) waiting.get(session)?.go(null);
  };
  core.somethingDecided = () => {
    for (const w of [...waiting.values()]) w.go("look");
  };

  /**
   * A stopped session's hook waits here. It gets text once there's a yes to hear about, or null when
   * there's nothing to wait for: nothing saved, the session went back to work, or a newer one waits.
   */
  core.waitForNews = async (call, caller: Caller | null, signal, ms) => {
    const session = call.session_id;
    if (!session || caller?.check === "other") return { done: true };
    const until = Date.now() + ms;
    for (let first = true; !core.closed; first = false) {
      const text = core.newsFor(call, "woken");
      if (text) return { text };
      if (!core.work.awaited("claude-code", session)) return { done: true };
      const left = until - Date.now();
      if (left <= 0) return {};
      if (first) waiting.get(session)?.go(null);
      const why = await new Promise<string | null>((done) => {
        const w: Waiting = { session, go: (x) => (clearTimeout(t), signal?.removeEventListener("abort", gone), waiting.get(session) === w && waiting.delete(session), done(x)) };
        const t = setTimeout(() => w.go("look"), left), gone = () => w.go(null);
        signal?.addEventListener("abort", gone, { once: true });
        waiting.set(session, w);
      });
      if (why === null || signal?.aborted) return { done: true };
    }
    return {};
  };
  core.closeLater = () => {
    for (const w of [...waiting.values()]) w.go("look");
  };
}
