/**
 * OpenCode, Codex, GitHub Copilot CLI and Gemini CLI.
 *
 * Each has a way to check a tool call before it runs, and a system-wide place for it that belongs to
 * root, so an agent can't take Urd out. Each describes its tools differently: this file turns those
 * into the calls Urd checks, and Urd's answer into what the agent understands. All of it was written
 * from what the real programs send and how they behave when a hook says no, crashes or hangs.
 *
 *              a "no" stops it   the agent sees why   can show Urd's question   if the hook crashes
 *   opencode   yes (throws)      yes                  no: phone, or no          blocked by the plugin
 *   codex      yes               yes                  no: phone, or no          runs anyway*
 *   copilot    yes               yes                  yes                       blocked
 *   gemini     yes               yes                  no: phone, or no          runs anyway*
 *
 *   * so the command ends in "|| exit 2", which both take as a no.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fromUrd } from "./daemon/later.js";
import { asksOutside, outOfBox } from "./box.js";
import type { ToolCall } from "./types.js";

export type MoreAgent = "opencode" | "codex" | "copilot" | "gemini";
export const MORE_AGENTS: Record<MoreAgent, { label: string; canAsk: boolean }> = {
  opencode: { label: "OpenCode", canAsk: false },
  codex: { label: "Codex", canAsk: false },
  copilot: { label: "GitHub Copilot CLI", canAsk: true },
  gemini: { label: "Gemini CLI", canAsk: false },
};
export const isMoreAgent = (a: string | undefined): a is MoreAgent => a !== undefined && Object.hasOwn(MORE_AGENTS, a);

type Obj = Record<string, unknown>;
export interface Normal {
  event: "PreToolUse" | "PostToolUse" | "SessionStart" | "UserPromptSubmit" | "Stop" | null;
  /** A prompt that is Urd's own words, not something you typed. */
  own?: boolean;
  /** It finished, but not by itself: there's nothing to tell it. */
  quiet?: boolean;
  session?: string;
  cwd?: string;
  /** Usually one. A patch that changes several files is one call for each. */
  calls: ToolCall[];
  /** The tool's arguments as the agent gave them. */
  args?: Obj;
  response?: unknown;
}

const EVENTS: Record<string, Normal["event"]> = {
  PreToolUse: "PreToolUse", BeforeTool: "PreToolUse", preToolUse: "PreToolUse",
  PostToolUse: "PostToolUse", AfterTool: "PostToolUse", postToolUse: "PostToolUse",
  SessionStart: "SessionStart", sessionStart: "SessionStart",
  UserPromptSubmit: "UserPromptSubmit", BeforeAgent: "UserPromptSubmit", userPromptSubmitted: "UserPromptSubmit",
  Stop: "Stop", AfterAgent: "Stop", agentStop: "Stop",
};
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

/** An agent's own tools that touch nothing outside it: its to-do list, questions to you, helpers it starts. */
const INNER = new Set([
  "task", "todowrite", "todoread", "question", "skill", "plan_enter", "plan_exit", "invalid", "lsp", "batch", "update_plan", "request_user_input", "spawn_agent", "send_input", "wait", "wait_agent", "close_agent", "resume_agent", "tool_search",
  "ask_user", "update_todo", "report_intent", "list_bash", "read_bash", "stop_bash", "list_agents", "read_agent", "exit_plan_mode", "store_memory", "write_todos", "enter_plan_mode", "activate_skill", "complete_task", "write_stdin",
]);

/** The files a patch changes, with what goes in and out of each. */
export function patchFiles(patch: string): Array<{ path: string; kind: "add" | "update" | "delete"; added: string; removed: string }> {
  const out: Array<{ path: string; kind: "add" | "update" | "delete"; added: string; removed: string }> = [];
  for (const line of patch.split("\n")) {
    const h = /^\*\*\* (Add|Update|Delete) File: (.+?)\s*$/.exec(line);
    const to = /^\*\*\* Move to: (.+?)\s*$/.exec(line);
    const cur = out.at(-1);
    if (h) out.push({ path: h[2]!, kind: h[1]!.toLowerCase() as "add", added: "", removed: "" });
    else if (to) out.push({ path: to[1]!, kind: "add", added: cur?.added ?? "", removed: "" });
    else if (cur && line.startsWith("+")) cur.added += line.slice(1) + "\n";
    else if (cur && line.startsWith("-")) cur.removed += line.slice(1) + "\n";
  }
  return out;
}

/** One tool call in the agent's words, as the calls Urd checks. */
export function toCalls(agent: MoreAgent, tool: string, args: Obj, base: { session_id?: string; cwd?: string; tool_use_id?: string }): ToolCall[] {
  const make = (tool_name: string, tool_input: Obj, cwd = base.cwd): ToolCall => ({ hook_event_name: "PreToolUse", ...base, cwd, tool_name, tool_input });
  const t = tool.toLowerCase();
  const file = str(args.file_path) ?? str(args.filePath) ?? str(args.path) ?? str(args.absolute_path);
  const dir = str(args.workdir) ?? str(args.dir_path) ?? str(args.directory);
  const command = str(args.command) ?? str(args.cmd);
  if (/^mcp__/.test(tool)) return [make(tool, args)];
  switch (t) {
    case "bash": case "shell": case "powershell": case "run_shell_command": case "exec_command": case "shell_command": case "local_shell": {
      const cmd = command ?? (Array.isArray(args.command) ? args.command.map(String).join(" ") : undefined);
      // "urd outside …" asks for the rest to run outside Urd's sandbox. What Urd put in it is read as what's inside.
      const inside = outOfBox(cmd);
      const plain = inside ?? cmd;
      const outside = plain === undefined ? null : asksOutside(plain);
      // No command to read is not the same as nothing to check.
      const input: Obj = plain === undefined ? { ...args } : outside !== null ? { command: outside, dangerouslyDisableSandbox: true } : { command: plain };
      if (inside !== null) input._boxed = true;
      // Codex can type into a program it started, and its hooks don't see what it types.
      if (agent === "codex") input._typed = true;
      return [make("Bash", input, dir ? path.resolve(base.cwd ?? "/", dir) : base.cwd)];
    }
    case "write_bash": case "write_powershell":
      return [make("Bash", { command: str(args.input) ?? "" })];
    case "read": case "view": case "read_file": case "view_image":
      return file ? [make("Read", { file_path: file })] : [make(`mcp__${agent}__${tool}`, args)];
    case "read_many_files": {
      const list = [args.include, args.paths, args.file_paths].flatMap((x) => (Array.isArray(x) ? x : x === undefined ? [] : [x])).map(String);
      return list.length ? list.slice(0, 50).map((f) => make("Read", { file_path: f })) : [make("Read", { file_path: "." })];
    }
    case "write": case "create": case "write_file":
      return [make("Write", { file_path: file ?? "", content: str(args.content) ?? str(args.file_text) ?? "" })];
    case "edit": case "multiedit": case "replace": case "str_replace_editor": {
      if (t === "str_replace_editor" && command === "view") return [make("Read", { file_path: file ?? "" })];
      if (t === "str_replace_editor" && command === "create") return [make("Write", { file_path: file ?? "", content: str(args.file_text) ?? "" })];
      const edits = Array.isArray(args.edits) ? { edits: args.edits } : {};
      return [make("Edit", { file_path: file ?? "", old_string: str(args.oldString) ?? str(args.old_string) ?? str(args.old_str) ?? "", new_string: str(args.newString) ?? str(args.new_string) ?? str(args.new_str) ?? str(args.insert_text) ?? "", ...edits })];
    }
    case "apply_patch": case "patch": {
      const text = str(args.patchText) ?? command ?? str(args.patch) ?? str(args.input) ?? str(args.raw) ?? "";
      const files = patchFiles(text);
      // A patch Urd can't read could change anything.
      if (!files.length) return [make("Bash", { command: "" , _unread: "a patch" })];
      return files.slice(0, 100).map((f) => f.kind === "add" ? make("Write", { file_path: f.path, content: f.added }) : make("Edit", { file_path: f.path, old_string: f.removed, new_string: f.added, ...(f.kind === "delete" ? { _deletes: true } : {}) }));
    }
    case "grep": case "rg": case "grep_search": case "search_file_content": case "codesearch":
      return [make("Grep", { pattern: args.pattern, path: file ?? dir ?? "." })];
    case "glob": case "list": case "ls": case "list_directory":
      return [make(t === "glob" ? "Glob" : "LS", { path: file ?? dir ?? ".", ...(args.pattern ? { pattern: args.pattern } : {}) })];
    case "webfetch": case "web_fetch": {
      const url = str(args.url) ?? /https?:\/\/[^\s"'<>]+/.exec(str(args.prompt) ?? "")?.[0];
      return [make("WebFetch", { ...(url ? { url } : {}), ...(args.prompt ? { prompt: args.prompt } : {}) })];
    }
    case "websearch": case "web_search": case "google_web_search":
      return [make("WebSearch", { query: str(args.query) ?? "" })];
  }
  if (INNER.has(t)) return [make(tool, args)];
  // A tool from an MCP server or a plugin, or one newer than this list: judged by its name and
  // arguments, and asked about the first time.
  const mcp = /^mcp_(.+)$/.exec(tool);
  return [make(`mcp__${agent}__${(mcp ? mcp[1]! : tool).replace(/[^\w-]/g, "_")}`, args)];
}

/** A command's own text, whether or not Urd has put it in the sandbox since: an id made from it has to stay the same. */
const sameAfter = (args: Obj): unknown => {
  if (typeof args.command !== "string") return args;
  const plain = outOfBox(args.command) ?? args.command;
  return asksOutside(plain) ?? plain;
};

/** What an agent's hook was given, in Urd's words. */
export function normalize(agent: MoreAgent, input: Obj, eventArg?: string): Normal {
  const event = EVENTS[str(input.hook_event_name) ?? eventArg ?? ""] ?? null;
  const session = str(input.session_id) ?? str(input.sessionId) ?? str(input.sessionID);
  const cwd = str(input.cwd);
  const tool = str(input.tool_name) ?? str(input.toolName);
  const n: Normal = { event, session, cwd, calls: [], ...(event === "UserPromptSubmit" && fromUrd(input.prompt) ? { own: true } : {}), ...(input.urd_quiet === true ? { quiet: true } : {}) };
  if (!tool || (event !== "PreToolUse" && event !== "PostToolUse")) return n;
  let raw: unknown = input.tool_input ?? input.toolArgs ?? {};
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      raw = { raw };
    }
  }
  const args = typeof raw === "string" ? { raw } : obj(raw);
  // Gemini gives calls no id. The same call has the same one before and after, which is what it's for.
  const id = str(input.tool_use_id) ?? str(input.toolCallId) ?? `x-${crypto.createHash("sha256").update(JSON.stringify([session, tool, sameAfter(args)])).digest("hex").slice(0, 24)}`;
  n.args = args;
  n.calls = toCalls(agent, tool, args, { session_id: session, cwd, tool_use_id: id });
  const r = input.tool_response ?? input.toolResult ?? input.tool_result;
  if (event === "PostToolUse") {
    const o = obj(r);
    n.response = typeof r === "string" ? r : o.llmContent ?? o.textResultForLlm ?? o.output ?? r;
  }
  return n;
}

/** Urd's answer (Claude Code's shape) as this agent understands it. */
export function answerFor(agent: MoreAgent, decision: string | undefined, reason: string): Obj {
  const { label, canAsk } = MORE_AGENTS[agent];
  if (decision === "ask" && !canAsk) {
    decision = "deny";
    reason = `${reason.replace(/\.?$/, ".")} ${label} can't show Urd's questions, so this was stopped. Ask the user to do it themselves, or to pair a phone with Urd (urd pair) so they can approve it.`;
  }
  if (decision !== "deny" && decision !== "ask") return agent === "copilot" && decision === "allow" ? { permissionDecision: "allow", permissionDecisionReason: reason } : {};
  switch (agent) {
    case "opencode":
      return { deny: reason };
    case "codex":
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
    case "copilot":
      return { permissionDecision: decision, permissionDecisionReason: reason };
    case "gemini":
      return { decision: "deny", reason };
  }
}

/** What you decided about something it left out earlier, as each agent takes it: with a no, beside a result, or when it's about to stop. */
export function telling(agent: MoreAgent, event: Normal["event"], answer: Obj, text: string): Obj {
  if (agent === "opencode") return typeof answer.deny === "string" ? { ...answer, deny: `${answer.deny}\n\n${text}` } : { ...answer, context: text };
  if (event === "Stop") return { decision: "block", reason: text };
  if (event === "PreToolUse") {
    const out = answer.hookSpecificOutput as Obj | undefined;
    if (agent === "codex") return out?.permissionDecision === "deny" ? { hookSpecificOutput: { ...out, permissionDecisionReason: `${String(out.permissionDecisionReason)}\n\n${text}` } } : answer;
    if (agent === "copilot") return answer.permissionDecision === "deny" ? { ...answer, permissionDecisionReason: `${String(answer.permissionDecisionReason)}\n\n${text}` } : answer;
    return answer.decision === "deny" ? { ...answer, reason: `${String(answer.reason)}\n\n${text}` } : answer;
  }
  if (agent === "copilot") return { ...answer, additionalContext: text };
  const names = agent === "gemini" ? { PostToolUse: "AfterTool", UserPromptSubmit: "BeforeAgent" } : { PostToolUse: "PostToolUse", UserPromptSubmit: "UserPromptSubmit" };
  return { ...answer, hookSpecificOutput: { hookEventName: names[event as keyof typeof names], additionalContext: text } };
}

/**
 * Urd's answer, with the command to run instead: the same one, in the sandbox. Each of these was tried
 * with the real program, and each says afterwards which command it ran, so Urd notices if one stops
 * doing it. Codex takes a new command only with a yes; its own sandbox and questions still apply.
 */
export function withCommand(agent: MoreAgent, answer: Obj, args: Obj, command: string): Obj {
  const key = agent === "codex" ? "command" : typeof args.cmd === "string" && args.command === undefined ? "cmd" : "command";
  switch (agent) {
    case "opencode":
      return { ...answer, args: { [key]: command } };
    case "codex":
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command } } };
    case "copilot":
      return { ...answer, modifiedArgs: { ...args, [key]: command } };
    case "gemini":
      return { ...answer, hookSpecificOutput: { hookEventName: "BeforeTool", tool_input: { [key]: command } } };
  }
}

// ---------------------------------------------------------------------------
// Where each one looks for hooks nobody but root can change
// ---------------------------------------------------------------------------

const mac = process.platform === "darwin";
/** For tests: a folder that stands in for /. */
const root = (p: string) => (process.env.URD_SYSTEM_ROOT ? path.join(process.env.URD_SYSTEM_ROOT, p) : p);
export function morePaths(): Record<MoreAgent, string> {
  return {
    opencode: root(mac ? "/Library/Application Support/opencode/opencode.json" : "/etc/opencode/opencode.json"),
    codex: root("/etc/codex/requirements.toml"),
    copilot: root("/etc/github-copilot/policy.d/50-urd.json"),
    gemini: root(mac ? "/Library/Application Support/GeminiCli/settings.json" : "/etc/gemini-cli/settings.json"),
  };
}
const pluginPath = () => path.join(path.dirname(morePaths().opencode), "urd-plugin.js");

/** The hook, made to say no when it can't say anything: started wrong, crashed, or killed. */
const guarded = (command: string, agent: MoreAgent, event?: string) =>
  `${command} --agent ${agent}${event ? ` --event ${event}` : ""} --deadline 170 || { echo "Blocked: Urd could not check this. Is it running? Check with: urd doctor" >&2; exit 2; }`;
const noted = (command: string, agent: MoreAgent, event?: string) => `${command} --agent ${agent}${event ? ` --event ${event}` : ""} || true`;

/** OpenCode runs plugins inside itself. This one hands every call to Urd's hook, and throws when the answer is no. */
export function opencodePlugin(command: string): string {
  return `// Written by Urd (urd install-hook --system). Every tool call goes to Urd before it runs.
import { spawn } from "node:child_process";
const COMMAND = ${JSON.stringify(`${command} --agent opencode --deadline 170`)};
const NO = "Blocked: Urd could not check this. Is it running? Check with: urd doctor";
const ask = (body, ms) => new Promise((done) => {
  let out = "", over = false;
  const end = (v) => { if (!over) { over = true; clearTimeout(timer); done(v); } };
  const p = spawn("/bin/sh", ["-c", COMMAND], { stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => { p.kill("SIGKILL"); end(null); }, ms);
  p.on("error", () => end(null));
  p.stdin.on("error", () => {});
  p.stdout.on("data", (d) => { out += d; });
  p.on("close", (code) => { try { end(code === 0 ? JSON.parse(out || "{}") : null); } catch { end(null); } });
  p.stdin.end(JSON.stringify(body));
});
const server = async ({ client, directory }) => {
  void ask({ hook_event_name: "SessionStart", cwd: directory }, 15000);
  // What you decided about something it left out earlier: said with the action's result, or as a message once it has finished.
  const news = new Map(), last = new Map(), waiting = new Map(), stopped = new Set(), helpers = new Set();
  const tell = (id, text) => client.session.promptAsync({ path: { id }, body: { ...last.get(id), parts: [{ type: "text", text }] } }).catch(() => {});
  const finished = async (id) => {
    const quiet = stopped.has(id) || helpers.has(id);
    const r = await ask({ hook_event_name: "Stop", session_id: id, cwd: directory, ...(quiet ? { urd_quiet: true } : {}) }, 15000);
    if (quiet) return;
    if (r?.context) return tell(id, r.context);
    waiting.get(id)?.kill();
    let text = "";
    const p = spawn("/bin/sh", ["-c", COMMAND + " --wait"], { stdio: ["pipe", "ignore", "pipe"] });
    waiting.set(id, p);
    p.on("error", () => {});
    p.stdin.on("error", () => {});
    p.stderr.on("data", (d) => { text += d; });
    p.on("close", (code) => { if (waiting.get(id) !== p) return; waiting.delete(id); if (code === 2 && text.trim()) tell(id, text.trim()); });
    p.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: id, cwd: directory }));
  };
  return {
    event: async ({ event }) => {
      const p = event.properties ?? {};
      if (event.type === "session.created" && p.info?.parentID) helpers.add(p.info.id);
      // You stopped it: it stays stopped.
      if (event.type === "session.error" && /abort/i.test(String(p.error?.name)) && p.sessionID) stopped.add(p.sessionID);
      if (event.type === "session.idle" && p.sessionID) void finished(p.sessionID);
    },
    "chat.message": async (input, output) => {
      stopped.delete(input.sessionID);
      last.set(input.sessionID, { ...(input.agent ? { agent: input.agent } : {}), ...(input.model ? { model: input.model } : {}) });
      void ask({ hook_event_name: "UserPromptSubmit", session_id: input.sessionID, cwd: directory, prompt: String(output?.parts?.find((x) => x.type === "text")?.text ?? "").slice(0, 200) }, 15000);
    },
    "tool.execute.before": async (input, output) => {
      const r = await ask({ hook_event_name: "PreToolUse", session_id: input.sessionID, tool_use_id: input.callID, cwd: directory, tool_name: input.tool, tool_input: output.args }, 178000);
      if (r === null) throw new Error(NO);
      if (r.deny) throw new Error(r.deny);
      if (r.args) Object.assign(output.args, r.args);
      if (r.context) news.set(input.callID, r.context);
    },
    "tool.execute.after": async (input, output) => {
      const result = String(output?.output ?? "");
      if (output && news.has(input.callID)) { output.output = result + "\\n\\n" + news.get(input.callID); news.delete(input.callID); }
      void ask({ hook_event_name: "PostToolUse", session_id: input.sessionID, tool_use_id: input.callID, cwd: directory, tool_name: input.tool, tool_input: input.args, tool_response: result.slice(0, 600000) }, 15000);
    },
  };
};
export default { id: "urd", server };
`;
}

const SCHEMA = "https://opencode.ai/config.json";
const START = "# >>> Urd: checks what Codex does. Written by urd install-hook --system";
const END = "# <<< Urd";
const tomlText = (s: string) => JSON.stringify(s); // a TOML basic string takes the same escapes

function codexBlock(command: string): string {
  const one = (event: string, cmd: string, timeout: number, matcher = false) => `[[hooks.${event}]]\n${matcher ? 'matcher = ".*"\n' : ""}[[hooks.${event}.hooks]]\ntype = "command"\ncommand = ${tomlText(cmd)}\ntimeout = ${timeout}\n`;
  return [
    START, "[features]", "hooks = true", "",
    one("PreToolUse", guarded(command, "codex"), 180, true),
    one("PostToolUse", noted(command, "codex"), 15, true),
    one("SessionStart", noted(command, "codex"), 15),
    one("UserPromptSubmit", noted(command, "codex"), 15),
    one("Stop", noted(command, "codex"), 15), END, "",
  ].join("\n");
}

function readJson(file: string): Obj {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Obj;
  } catch {
    // said below
  }
  throw new Error(`${file} isn't plain JSON, so Urd won't change it`);
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.urd-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, file);
}
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
const ours = (v: unknown) => /\burd(\.js)?["']?\s+hook\b|\bcli\.js hook\b/.test(JSON.stringify(v ?? ""));
const GEMINI_EVENTS = ["BeforeTool", "AfterTool", "SessionStart", "BeforeAgent", "AfterAgent"];

/** Connect one agent, keeping whatever else is in its file. */
export function installMore(agent: MoreAgent, command: string): string {
  const file = morePaths()[agent];
  switch (agent) {
    case "opencode": {
      const url = pathToFileURL(pluginPath()).href;
      const doc = readJson(file);
      const plugins = (Array.isArray(doc.plugin) ? doc.plugin : []).filter((p) => p !== url);
      write(pluginPath(), opencodePlugin(command));
      // OpenCode adds this line itself, and can't in a file only root can change.
      write(file, json({ $schema: SCHEMA, ...doc, plugin: [...plugins, url] }));
      return file;
    }
    case "codex": {
      const before = withoutBlock(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
      // TOML can't have the same table twice, and guessing at someone else's file could break Codex.
      if (/^\s*\[features\]/m.test(before)) throw new Error(`${file} already has a [features] section, so Urd won't change it. Add hooks = true there, and Urd's hooks by hand`);
      write(file, (before.trim() ? before.trimEnd() + "\n\n" : "") + codexBlock(command));
      return file;
    }
    case "copilot": {
      const one = (bash: string, timeoutSec: number) => [{ type: "command", bash, timeoutSec }];
      write(file, json({
        version: 1,
        hooks: {
          preToolUse: one(guarded(command, "copilot", "preToolUse"), 180),
          postToolUse: one(noted(command, "copilot", "postToolUse"), 15),
          sessionStart: one(noted(command, "copilot", "sessionStart"), 15),
          userPromptSubmitted: one(noted(command, "copilot", "userPromptSubmitted"), 15),
          agentStop: one(noted(command, "copilot", "agentStop"), 15),
        },
      }));
      return file;
    }
    case "gemini": {
      const doc = readJson(file);
      const hooks = { ...obj(doc.hooks) };
      for (const e of GEMINI_EVENTS) {
        const others = (Array.isArray(hooks[e]) ? (hooks[e] as unknown[]) : []).filter((g) => !ours(g));
        const check = e === "BeforeTool";
        // Gemini counts in milliseconds.
        hooks[e] = [...others, { matcher: "*", hooks: [{ type: "command", name: "urd", command: check ? guarded(command, "gemini") : noted(command, "gemini"), timeout: check ? 180_000 : 15_000 }] }];
      }
      write(file, json({ ...doc, hooks }));
      return file;
    }
  }
}

function withoutBlock(text: string): string {
  const i = text.indexOf(START);
  if (i < 0) return text;
  const j = text.indexOf(END, i);
  return j < 0 ? text.slice(0, i) : text.slice(0, i) + text.slice(j + END.length).replace(/^\n/, "");
}

/** Take Urd out of one agent's file. True if it was there. */
export function uninstallMore(agent: MoreAgent): boolean {
  const file = morePaths()[agent];
  if (!moreInstalled(agent)) return false;
  if (agent === "copilot") fs.rmSync(file);
  else if (agent === "codex") {
    const left = withoutBlock(fs.readFileSync(file, "utf8"));
    if (left.trim()) write(file, left);
    else fs.rmSync(file);
  } else {
    const doc = readJson(file);
    if (agent === "opencode") {
      const url = pathToFileURL(pluginPath()).href;
      const left = (doc.plugin as unknown[]).filter((p) => p !== url);
      if (left.length) doc.plugin = left;
      else delete doc.plugin;
      if (doc.$schema === SCHEMA && Object.keys(doc).length === 1) delete doc.$schema;
      fs.rmSync(pluginPath(), { force: true });
    } else {
      const hooks = { ...obj(doc.hooks) };
      for (const e of GEMINI_EVENTS) {
        const left = (Array.isArray(hooks[e]) ? (hooks[e] as unknown[]) : []).filter((g) => !ours(g));
        if (left.length) hooks[e] = left;
        else delete hooks[e];
      }
      if (Object.keys(hooks).length) doc.hooks = hooks;
      else delete doc.hooks;
    }
    if (Object.keys(doc).length) write(file, json(doc));
    else fs.rmSync(file);
  }
  return true;
}

/** Are Urd's hooks in place for this agent? */
export function moreInstalled(agent: MoreAgent): boolean {
  try {
    const text = fs.readFileSync(morePaths()[agent], "utf8");
    if (agent === "opencode") return text.includes(pathToFileURL(pluginPath()).href) && ours(fs.readFileSync(pluginPath(), "utf8"));
    if (agent === "codex") return text.includes(START) && ours(text);
    return ours(JSON.parse(text));
  } catch {
    return false;
  }
}
