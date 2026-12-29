/**
 * Telling an agent what you decided after it moved on.
 *
 * Something needed you, nobody answered, and it was saved. When you say yes hours later, the agent
 * has to try it again, so it has to hear. It hears while it works (with its next action), just before
 * it would stop, or, where the agent allows it, after it has stopped: a process waits here for your
 * answer and wakes it.
 *
 *                 while it works              about to stop   after it stopped
 *   Claude Code   next action                 yes             a background hook wakes it
 *   OpenCode      next action                 yes             Urd's plugin sends it a message
 *   Codex         after its next action       yes             no
 *   Copilot CLI   after its next action       yes             no
 *   Gemini CLI    after its next action       yes             no
 *   Cursor        only when Urd says no       yes             no
 *   Antigravity   only when Urd says no       yes             no
 *
 * The first five were tried with the real programs (Dec 2026). Cursor and Antigravity follow their
 * documentation. Only the session that asked is told, and a yes still covers exactly that action, once.
 */
import type { Caller } from "./caller.js";
import type { Daemon, HookInput } from "./context.js";
import { APPROVED_FOR_MS, type Heard, type Skipped } from "./work.js";

/** Agents Urd can tell by itself. The others hear from you. */
export const HEARS = new Set(["claude-code", "opencode", "codex", "copilot", "gemini", "cursor", "antigravity"]);
/** The ones that can be woken after they've stopped. */
export const WAKES = new Set(["claude-code", "opencode"]);
/** Does this prompt start with Urd's own words? Some agents report what Urd told them as if you'd typed it. */
export const fromUrd = (prompt: unknown): boolean => /^\s*Urd: the user (has since approved|decided against)/.test(String(prompt ?? ""));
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
  interface Waiting { go: (text: string | null) => void }
  const waiting = new Map<string, Waiting>();
  /** When something last waited to wake each session. */
  const seen = new Map<string, number>();
  const id = (agent: string, session: string) => `${agent}|${session}`;
  const stopped = (agent: string, call: HookInput) => core.state.frozen || !!core.stopFor(agent, call.session_id, call.cwd);

  /** What this session should hear now, or nothing. Marks it as told. */
  core.newsFor = (call, how: Heard, agent = "claude-code") => {
    if (!HEARS.has(agent) || stopped(agent, call)) return null;
    const list = core.work.news(agent, call.session_id, call.cwd, (call as { agent_id?: unknown }).agent_id, how).slice(0, 10);
    if (!list.length) return null;
    core.work.toldAbout(list, how);
    return laterNews(list);
  };

  /** Will it hear by itself if you answer now? Not once it has stopped, unless something can wake it. */
  core.willHear = (s: Skipped) => HEARS.has(s.agent) && !!s.session && (!s.idle || (WAKES.has(s.agent) && Date.now() - (seen.get(id(s.agent, s.session)) ?? 0) < 60_000));

  const changed = () => core.link.notifyStatus(core.state.frozen, core.statusExtra());
  /** The session is at work again, so it hears that way. */
  core.sessionActive = (session, agent = "claude-code") => {
    if (!session) return;
    waiting.get(id(agent, session))?.go(null);
    if (core.work.idle(agent, session, false)) changed();
  };
  /** It has finished, or is about to: what it should hear first, or null when it can stop. */
  core.sessionStops = (call, agent, quiet = false) => {
    const news = quiet ? null : core.newsFor(call, "stopping", agent);
    if (!news && call.session_id && core.work.idle(agent, call.session_id, true)) changed();
    return news;
  };
  core.somethingDecided = () => {
    for (const w of [...waiting.values()]) w.go("look");
  };

  /**
   * What wakes a stopped session waits here. It gets text once there's a yes to hear about, or null when
   * there's nothing to wait for: nothing saved, the session went back to work, or a newer one waits.
   */
  core.waitForNews = async (call, caller: Caller | null, signal, ms, agent = "claude-code") => {
    const session = call.session_id;
    if (!session || !WAKES.has(agent) || caller?.check === "other") return { done: true };
    const key = id(agent, session), until = Date.now() + ms;
    for (let first = true; !core.closed; first = false) {
      const text = core.newsFor(call, "woken", agent);
      if (text) return { text };
      if (!core.work.awaited(agent, session)) return { done: true };
      const left = until - Date.now();
      if (left <= 0) return {};
      if (first) {
        waiting.get(key)?.go(null);
        const fresh = Date.now() - (seen.get(key) ?? 0) > 60_000;
        seen.set(key, Date.now());
        if (seen.size > 500) seen.delete(seen.keys().next().value!);
        if (fresh) changed();
      }
      const why = await new Promise<string | null>((done) => {
        const w: Waiting = { go: (x) => (clearTimeout(t), signal?.removeEventListener("abort", gone), waiting.get(key) === w && waiting.delete(key), done(x)) };
        const t = setTimeout(() => w.go("look"), left), gone = () => w.go(null);
        signal?.addEventListener("abort", gone, { once: true });
        waiting.set(key, w);
      });
      if (why === null || signal?.aborted) return { done: true };
    }
    return {};
  };
  core.closeLater = () => {
    for (const w of [...waiting.values()]) w.go("look");
  };
}
