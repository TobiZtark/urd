#!/usr/bin/env -S node --no-warnings
import { instructionFacts, startingInstructions } from "./instructions.js";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { DEFAULT_POLICY_YAML } from "./defaultPolicy.js";
import { endAll, type One } from "./running.js";
import { WAKE_WITHIN_S, commandHandler, hookStatus, httpHandler, installHook, installManagedHook, uninstallHook } from "./hookConfig.js";
import { describe, endpointFrom, request, type Endpoint } from "./client.js";
import type { LedgerEntry, VerifyResult } from "./ledger.js";
import { Ledger } from "./ledger.js";
import { DEFAULT_PORT, ledgerPath, policyPath, urdHome, userHome } from "./paths.js";
import { evaluate, loadPolicy, parsePolicy } from "./policy.js";
import { applySuggestions, SHADOW_DEFAULT_HOURS, type ShadowReport } from "./shadow.js";
import { agentsAsRoot, findUnconnected, listProcesses, runHint } from "./agents.js";
import { answerFor, withCommand, installMore, isMoreAgent, MORE_AGENTS, moreInstalled, normalize, telling, uninstallMore, type MoreAgent, type Normal } from "./moreAgents.js";
import { antigravityHookStatus, antigravityHooksPath, installAntigravityHooks, uninstallAntigravityHooks } from "./antigravity.js";
import { runMain, shellMain, writeShims } from "./urdShell.js";
import { lockFiles, lockStatus, secretsIn, unlockFiles } from "./lock.js";
import { crashGoodbye, recordCrash } from "./daemon/crashes.js";
import { checkCopy, listBackups, restoredMark, type RestoredNote } from "./daemon/backups.js";
import { startUrdService, stopUrdService, urdService } from "./daemon/service.js";
import { controlTokenPath, snapshotSummary, startDaemon, VERSION } from "./server.js";
import { APPROVAL_WAIT_MAX, APPROVAL_WAIT_MIN, loadE2EKey, readRelayConfig, relayConfigPath, e2eKeyPath, relayFetch, writeRelayConfig } from "./phoneLink.js";
import { verificationCode } from "./urd-crypto.js";
import { parseFingerprintKey } from "./webauthn.js";
import { projectFacts } from "./publishCheck.js";
import { agentLabel } from "./explain.js";
import { localCalls } from "./sessions.js";
import { finishCall, hiddenText, type Extra } from "./finish.js";
import { revealValue } from "./hiddenValues.js";
import type { LookoutStatus } from "./daemon/lookout.js";
import { lookoutInstalled, lookoutLib, lookoutNode, turnLookoutOff, turnLookoutOn } from "./lookout/service.js";
import { inBox, testBox } from "./box.js";
import { sandboxMissing, sandboxStatus, turnSandboxOff, turnSandboxOn } from "./claudeSandbox.js";
import { CHECK_TIME_LIMIT_MS } from "./limits.js";
import { RotatingFile } from "./daemon/rotatingFile.js";
import { enroll, FleetLink, fleetPath, machineKeyPath, readFleet } from "./fleet.js";
import { companyStopsPath } from "./daemon/company.js";
import { prepareUndo, runUndo } from "./undo.js";
import { runMcpProxy, wrapMcpConfig } from "./mcpProxy.js";
import { plantBait, readAdvisorConfig } from "./advisor.js";
import { CURSOR_PERMISSION_EVENTS, cursorHookStatus, cursorManagedPath, cursorUserPath, installCursorHooks, uninstallCursorHooks } from "./cursor.js";
import os from "node:os";
import QRCode from "qrcode";
import { collectSessionFacts } from "./session.js";
import {
  backupPaths,
  executeRestore,
  loadManifest,
  planRestore,
  linkedReason,
  touchedPaths,
  type SnapshotRecord,
  tidySnapshots,
} from "./snapshot.js";
import readline from "node:readline/promises";

const HELP = `Urd ${VERSION}: a local control layer for AI coding agents

Usage:
  sudo urd-setup                Install Urd as its own system user and connect your agents
  urd report                    Write a file with what's needed to look into a problem (read it before sending)
  urd init                      Write the default policy to ${policyPath()}
  urd daemon [--port N | --socket PATH]
                                Run the checker (normally started by launchd or systemd)
  urd install-hook [--port N]   Connect Claude Code to Urd (edits ~/.claude/settings.json)
  urd install-hook --command "CMD" [--managed]
                                Connect using a hook command, e.g. "urd hook --socket PATH".
                                --managed writes a root-owned Claude Code managed setting (needs sudo)
  urd hook [--socket PATH]      Used by Claude Code: checks one tool call read from stdin
  urd uninstall-hook            Disconnect Claude Code from Urd
  urd install-hook --cursor [--managed] [--command "CMD"]
                                Connect Cursor (--managed: its system-wide hooks file, needs sudo)
  urd uninstall-hook --cursor [--managed]
  urd check <tool> <value>      Test the policy, e.g.  urd check Bash "rm -rf build"
                                                       urd check Write ./.env
  urd log [-n N] [--all]        Show the latest N entries (--all also lists the "ran" notes)
  urd snapshots [-n N]          List the snapshots Urd has taken
  urd undo <entry> [--dry-run] [--exact] [--yes]
                                Put files back as they were before entry <entry> ran
  urd verify                    Check that the record hasn't been altered
  urd dashboard [--no-open]     Open a live view of what your agents did, in your browser
  urd bait add [FOLDER]         Plant decoy credentials; any agent touching them sets off an alarm
  urd reveal FILE NAME          Print a real value from a secrets file (agents see them hidden, and you're asked first)
  sudo urd sandbox on|off       Run agents' commands in the operating system's sandbox (--strict: nothing leaves it)
  sudo urd lookout on|off       Watch for agents Urd doesn't know (urd lookout: what it found)
  urd digest [--send]           What your agents did in the last 24 hours, in plain words
  urd advisor [--key-file F] [--hour H] [--off]
                                Daily digest settings (needs sudo); with an API key, Claude writes it
  urd run [--name N] AGENT ...  Start an agent that has no hooks (Codex, Aider, Gemini CLI…)
                                with Urd's checked shell: its commands are checked and recorded
  urd agents                    List agents that are running without Urd checking them
  urd mcp --name NAME -- CMD... Run an MCP server behind Urd: every tool call is checked first
  urd mcp wrap FILE             Put Urd in front of every local server in an MCP config file
  urd pair --relay URL          Pair your phone (needs sudo). Shows a QR code to scan
  urd unpair [--all]            Remove paired phones (needs sudo)
  sudo urd restore-record [latest|NAME]  List Urd's daily copies of its record, or bring one back if the record is damaged
  sudo urd rotate-keys --record|--phone  Replace the key that signs the record, or this computer's phone-link key
                                (that one unpairs your phones; pair again after)
  urd search WORDS [--csv]      Search the record: deleted, .env, agent:cursor blocked 7d, project:shop-api
                                --csv writes every match as a spreadsheet: urd search blocked 30d --csv > out.csv
  urd enroll URL TOKEN          Join this machine to your company's control centre (needs sudo)
  urd unenroll                  Leave the company (needs sudo)
  urd watch [add WORDS]         Saved searches: get an alert whenever an agent does this (sudo urd watch remove ID)
  sudo urd shadow on [--hours=48]  Quiet start: let everyday actions through and record them, then suggest a
                                policy that fits how you work. urd shadow (report), urd shadow off, sudo urd shadow apply
  sudo urd cook [HOURS|morning] Let an agent work in a project without asking you, until then. What can't be undone,
                                secrets, sending data out and publishing are saved for you, not run. --push lets it
                                push to main. urd cook --list, urd cook --end
  urd skipped                   What was saved for you. sudo urd skipped allow NUMBER, urd skipped clear
  sudo urd trust [15|30|60]     Stop asking about the agent session that asked last, for a while (secrets, sending
                                data out, publishing and admin access still ask). urd trust --list, urd trust --end
  urd diff ENTRY                What a file change changed (entry number from the record)
  urd notify [--test]           Show desktop notifications when an agent needs your approval (the
                                installer starts this for you); --test also tests your phone
  urd decisions [--slow|--denied|--problems] [--agent ID] [-n N] [--json]
                                Each decision with its timing: which agent was slow or denied, and why
  urd approval-wait [seconds]   How long to wait for your phone (needs sudo to change)
  urd away | here | auto        Send approvals to your phone, keep them in the terminal,
                                or switch automatically when you stop typing (default)
  urd freeze [--end]            Stop all agents now. --end: also end the commands they had already started
  sudo urd lock [FOLDER|FILE]   Lock secrets files so nothing can delete or change them (--list shows locks)
  sudo urd unlock FILE|FOLDER|--all
  urd stop --agent NAME | --project DIR | --session ID --agent NAME [--family] [--end]
  urd tree                      Which agent started which, in the last day
                                Stop just one agent, project or session
  urd resume [--id ID]          Let agents run again: all, or one stop (needs sudo)
  urd status                    Show the mode, paired phones and whether agents are stopped
  urd relay [--port N] [--data DIR] [--public-url URL] [--contact mailto:you@example.com]
                                Run the relay server (you normally deploy this, see fly.toml)
  urd doctor                    Check that everything is set up and safe
`;

/** Your home folder, also when running under sudo. */
function sudoUserHome(): string {
  const u = process.env.SUDO_USER;
  if (process.env.URD_USER_HOME || !u) return userHome();
  try {
    if (process.platform === "darwin") return execFileSync("dscl", [".", "-read", `/Users/${u}`, "NFSHomeDirectory"], { encoding: "utf8" }).split(/\s+/)[1]!;
    return execFileSync("getent", ["passwd", u], { encoding: "utf8" }).split(":")[5]!;
  } catch {
    return userHome();
  }
}

/** Record a root action in Urd's record (best effort: the action is done either way). */
async function noteToDaemon(args: string[], summary: string, detail: Record<string, unknown>): Promise<void> {
  try {
    const token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
    await request(endpointFrom(args), "POST", "/note", JSON.stringify({ token, summary, detail }), 3000);
  } catch {
    // Urd isn't running or this isn't an installed Urd: nothing to record in
  }
}

/** The hook command for this install: the installed urd and its socket, or this copy and its port. */
function defaultHookCommand(args: string[]): string {
  const bin = path.resolve(path.dirname(process.argv[1] ?? ""), "..", "..", "bin", "urd");
  const socket = flag(args, "--socket") ?? process.env.URD_SOCKET;
  if (socket && fs.existsSync(bin)) return `${bin} hook --socket ${socket}`;
  return `${process.execPath} --no-warnings ${process.argv[1]} hook --port ${port(args)}`;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function port(args: string[]): number {
  const raw = flag(args, "--port") ?? process.env.URD_PORT;
  const n = raw ? Number(raw) : DEFAULT_PORT;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid port: ${raw}`);
  return n;
}

const DECISION_LABEL: Record<string, string> = { pass: "ALLOW", ask: "ASK", deny: "BLOCK", ran: "RAN", recorded: "NOTE" };

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case "init": {
      const file = policyPath();
      if (fs.existsSync(file) && !args.includes("--force")) {
        console.log(`A policy already exists at ${file}. Use --force to replace it.`);
        return 1;
      }
      fs.mkdirSync(urdHome(), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, DEFAULT_POLICY_YAML, { mode: 0o644 });
      console.log(`Wrote the default policy to ${file}`);
      return 0;
    }

    case "daemon": {
      const socket = flag(args, "--socket") ?? process.env.URD_SOCKET;
      // Installed daemons keep their own log, rotated at 5 MB, with the decision log beside it.
      const logFile = flag(args, "--log-file");
      const out = logFile ? new RotatingFile(logFile) : null;
      // A crash: note why, tell the relay (so your phone hears if Urd doesn't come back), then exit.
      // Hooks block while Urd is down; the service manager starts it again.
      let crashing = false;
      process.on("uncaughtException", (err) => {
        if (crashing) process.exit(1);
        crashing = true;
        const line = `Urd crashed: ${(err as Error)?.stack ?? String(err)}`;
        try {
          if (out) out.write(`${new Date().toISOString()} ${line}`);
          else console.error(line);
        } catch {
          // exiting anyway
        }
        recordCrash(urdHome(), err);
        void crashGoodbye(urdHome()).finally(() => process.exit(1));
      });
      const d = await startDaemon({
        host: "127.0.0.1",
        port: port(args),
        socket,
        ledgerFile: ledgerPath(),
        // The account Urd was installed for (scripts/install-*.sh): other accounts can't read the record or stop agents.
        ...(args.includes("--allow-uid") ? { allowUids: [Number(flag(args, "--allow-uid"))] } : {}),
        ...(out ? { log: (l: string) => out.write(`${new Date().toISOString()} ${l}`), decisionLogFile: path.join(path.dirname(logFile!), "urd-decisions.jsonl") } : {}),
      });
      const stop = () => d.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return new Promise(() => {}); // run until stopped
    }

    case "install-hook": {
      const command = flag(args, "--command");
      if (args.includes("--system")) {
        // OpenCode, Codex, Copilot CLI and Gemini CLI, in the files only root can change.
        let failed = 0;
        for (const a of Object.keys(MORE_AGENTS) as MoreAgent[]) {
          try {
            console.log(`${MORE_AGENTS[a].label} now checks with Urd: ${installMore(a, command ?? defaultHookCommand(args))}`);
          } catch (e) {
            failed++;
            console.error(`${MORE_AGENTS[a].label} isn't connected: ${(e as Error).message}`);
          }
        }
        return failed ? 1 : 0;
      }
      if (args.includes("--antigravity")) {
        const r = installAntigravityHooks(command ?? defaultHookCommand(args));
        console.log(`Antigravity now checks commands, file reads, edits and MCP calls with Urd: ${r.file}`);
        return 0;
      }
      if (args.includes("--cursor")) {
        const managed = args.includes("--managed");
        const cmd = command ?? `${process.execPath} --no-warnings ${process.argv[1]} hook --port ${port(args)}`;
        const r = installCursorHooks(cmd, managed ? cursorManagedPath() : cursorUserPath(), managed);
        console.log(`Cursor now checks shell commands, file reads, edits and MCP calls with Urd: ${r.file}`);
        console.log(managed ? "It's Cursor's system-wide hooks file, so agents running as you can't remove it." : "If Urd isn't running, Cursor blocks those actions.");
        console.log("Restart Cursor to load the hooks.");
        return 0;
      }
      if (args.includes("--managed")) {
        if (!command) throw new Error("--managed needs --command");
        const r = installManagedHook(commandHandler(command));
        console.log(`Installed Urd's hook as a managed setting: ${r.file}`);
        console.log("Agents running as you can't remove it, and it applies to every Claude Code session on this machine.");
        return 0;
      }
      if (command) {
        const r = installHook(commandHandler(command));
        console.log(`Claude Code now checks every tool call with: ${command}`);
        console.log(`Updated ${r.file}${r.backup ? ` (backup: ${r.backup})` : ""}`);
        return 0;
      }
      const p = port(args);
      const r = installHook(httpHandler(p));
      console.log(`Claude Code now checks every tool call with Urd on port ${p}.`);
      console.log(`Updated ${r.file}${r.backup ? ` (backup: ${r.backup})` : ""}`);
      console.log(`If Urd isn't running, Claude Code will block tool calls. Start it with: urd daemon`);
      console.log(`Blocking on failure needs Claude Code 2.1.295 or later.`);
      return 0;
    }

    case "hook":
      return hookCommand(args);

    case "uninstall-hook": {
      if (args.includes("--system")) {
        for (const a of Object.keys(MORE_AGENTS) as MoreAgent[]) if (uninstallMore(a)) console.log(`Removed Urd from ${MORE_AGENTS[a].label}'s system settings`);
        return 0;
      }
      if (args.includes("--antigravity")) {
        const f = antigravityHooksPath();
        console.log(uninstallAntigravityHooks(f) ? `Removed Urd's hooks from ${f}` : `Urd's hooks were not in ${f}`);
        return 0;
      }
      if (args.includes("--cursor")) {
        const file = args.includes("--managed") ? cursorManagedPath() : cursorUserPath();
        console.log(uninstallCursorHooks(file) ? `Removed Urd's hooks from ${file}` : `Urd's hooks were not in ${file}`);
        return 0;
      }
      const r = uninstallHook();
      console.log(r.removed ? `Removed Urd's hook from ${r.file}${r.backup ? ` (backup: ${r.backup})` : ""}` : "Urd's hook was not installed.");
      return 0;
    }

    case "check": {
      const [tool, value] = args;
      if (!tool || value === undefined) {
        console.error('Usage: urd check <tool> <value>   e.g. urd check Bash "git push --force"');
        return 2;
      }
      const input = tool === "Bash" ? { command: value } : { file_path: value };
      const v = evaluate({ tool_name: tool, tool_input: input, cwd: process.cwd() }, loadPolicy());
      console.log(`${DECISION_LABEL[v.decision]} (${v.tier} risk): ${v.summary}`);
      for (const m of v.matches) console.log(`  - [${m.tier}] ${m.ruleId}: ${m.reason}`);
      return v.decision === "deny" ? 1 : 0;
    }

    case "log": {
      const n = Number(flag(args, "-n") ?? 20);
      const all = args.includes("--all");
      const rows = await fromDaemonOrFile<LedgerEntry[]>(
        args,
        `/log?n=${all ? n : n * 3}`,
        (j) => (j as { entries: LedgerEntry[] }).entries,
        (l) => l.recent(all ? n : n * 3),
      );
      // Results of tool calls are shown as a mark on the call itself, unless --all.
      const ranIds = new Set<string>();
      for (const r of rows) {
        const input = JSON.parse(r.input) as Record<string, unknown>;
        if (r.decision === "ran" && typeof input._tool_use_id === "string") ranIds.add(input._tool_use_id);
      }
      const shown = (all ? rows : rows.filter((r) => r.decision !== "ran")).slice(-n);
      if (shown.length === 0) console.log("The record is empty.");
      else {
        const hidden = all ? 0 : rows.filter((r) => r.decision === "ran" && r.seq >= shown[0]!.seq).length;
        console.log(
          `Entries #${shown[0]!.seq} to #${shown[shown.length - 1]!.seq}` +
            (hidden ? `, without ${hidden} "ran" note(s), shown as (ran) on each call; --all shows them` : "") +
            `. More: -n ${n * 5}\n`,
        );
      }
      for (const r of shown) {
        const input = JSON.parse(r.input) as Record<string, unknown>;
        const what = (input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.skill ?? input.url ?? input.pattern ??
          Object.values(input).find((v) => typeof v === "string") ?? "") as string;
        const label = DECISION_LABEL[r.decision] ?? r.decision;
        const ran = typeof input._tool_use_id === "string" && ranIds.has(input._tool_use_id) && r.decision !== "ran" ? " (ran)" : "";
        const isEvent = ["Snapshot", "SessionStart", "Undo", "Approval", "Freeze", "Resume", "Pairing", "Mode", "Secrets"].includes(r.tool);
        const detail = isEvent ? r.summary : `${String(what).slice(0, 80)}${ran}`;
        // Who sent it, according to the operating system: only worth showing when it wasn't an agent's hook.
        const caller = input._caller as { check?: string; pid?: number; program?: string } | null | undefined;
        const from =
          caller?.check === "other" ? `  [NOT FROM A HOOK: pid ${caller.pid}${caller.program ? `, ${caller.program.slice(0, 60)}` : ""}]`
          : caller?.check === "urd-client" ? "  [hook, agent not recognised]"
          : "";
        console.log(`#${r.seq} ${r.ts} ${label.padEnd(5)} ${r.tier.padEnd(8)} ${r.tool} ${detail}${from}`);
        if (r.tier !== "low" && !isEvent) console.log(`      ${r.summary}`);
      }
      return 0;
    }

    case "snapshots": {
      const n = Number(flag(args, "-n") ?? 20);
      const rows = await fromDaemonOrFile<LedgerEntry[]>(
        args,
        `/snapshots?n=${n}`,
        (j) => (j as { entries: LedgerEntry[] }).entries,
        (l) => l.snapshots(n),
      );
      if (rows.length === 0) console.log("No snapshots yet.");
      for (const r of rows) {
        const rec = JSON.parse(r.input) as SnapshotRecord;
        console.log(`for #${rec.for}  ${r.ts}  ${r.summary}`);
      }
      if (rows.length > 0) console.log("\nTo put files back: urd undo <entry number>   (add --dry-run to see what would change)");
      return 0;
    }

    case "undo":
      return undoCommand(args);

    case "verify": {
      const v = await fromDaemonOrFile<VerifyResult>(args, "/verify", (j) => j as VerifyResult, (l) => l.verify());
      if (v.ok) {
        console.log(`The record is intact: ${v.count} entries, latest hash ${v.head.slice(0, 16)}…`);
        if (v.signed > 0) console.log(`${v.signed} entries carry a valid signature from Urd's key ${v.keyId}.`);
        if (v.unsigned > 0) console.log(`${v.unsigned} older entries were written before signing was added.`);
        return 0;
      }
      if (!v.ok) {
        console.log(`The record has been altered:`);
        for (const p of v.problems) console.log(`  - ${p}`);
      } else {
        console.log(`The record is intact: ${v.count} entries, latest hash ${v.head.slice(0, 16)}…`);
        if (v.signed > 0) console.log(`${v.signed} entries carry a valid signature from Urd's key ${v.keyId}.`);
        if (v.unsigned > 0) console.log(`${v.unsigned} older entries were written before signing was added.`);
      }
      // Compare with the copy of the latest fingerprint kept on the relay: catches a record cut short.
      let anchorOk = true;
      try {
        const r = await request(endpointFrom(args), "GET", "/anchor-check", undefined, 20_000);
        const a = r.json as { configured?: boolean; anchor?: { seq: number; created: string } | null; matches?: boolean; problem?: string; error?: string };
        if (a.configured) {
          if (a.error) console.log(`Couldn't compare with the relay's copy: ${a.error}`);
          else if (!a.anchor) console.log("The relay has no copy of your record's fingerprint yet.");
          else if (a.matches) console.log(`Matches the fingerprint of entry #${a.anchor.seq} kept on the relay (${a.anchor.created}).`);
          else {
            anchorOk = false;
            console.log(`Does NOT match the relay's copy: ${a.problem}`);
          }
        }
      } catch {
        // daemon not running; the local check above still stands
      }
      return v.ok && anchorOk ? 0 : 1;
    }

    case "relay": {
      // Ratatoskr, the relay between computers and phones. Normally run on a server (see fly.toml).
      const { startRelay } = await import("./relay.js");
      const r = await startRelay({
        host: flag(args, "--host") ?? process.env.HOST ?? "0.0.0.0",
        port: Number(flag(args, "--port") ?? process.env.PORT ?? 8080),
        dataDir: flag(args, "--data") ?? process.env.URD_RELAY_DATA ?? "./relay-data",
        publicUrl: flag(args, "--public-url") ?? process.env.URD_RELAY_URL,
        contact: flag(args, "--contact") ?? process.env.URD_RELAY_CONTACT,
      });
      const stop = () => r.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return new Promise(() => {});
    }

    case "dashboard": {
      const { startDashboard } = await import("./dashboard.js");
      const d = await startDashboard(endpointFrom(args), Number(flag(args, "--port") ?? 0));
      console.log(`Urd's dashboard: ${d.url}`);
      console.log("Only this computer can open it, and only with this address. Press Ctrl+C to stop it.");
      if (!args.includes("--no-open")) {
        const opener = process.platform === "darwin" ? "open" : "xdg-open";
        try {
          (await import("node:child_process")).spawn(opener, [d.url], { stdio: "ignore", detached: true }).unref();
        } catch {
          // no browser opener; the address is printed above
        }
      }
      const stop = () => d.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return new Promise(() => {});
    }

    case "report": {
      // For beta testers: what's needed to look into a problem, in a file you read before sending.
      const lines: string[] = [];
      const say = (l = "") => lines.push(l);
      const run = (c: string, a: string[]) => {
        try {
          return execFileSync(c, a, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
        } catch (e) {
          return String((e as { stdout?: string }).stdout ?? "").trim() || `(failed: ${(e as Error).message.split("\n")[0]})`;
        }
      };
      say(`Urd report, ${new Date().toISOString()}`);
      say("Read this before sending it: it lists recent actions with file paths and project names. Commands' secrets are already masked.");
      say();
      say(`Urd ${VERSION}, Node ${process.version}, ${os.type()} ${os.release()} (${process.arch})`);
      say(`Claude Code: ${run("claude", ["--version"]).split("\n")[0]}`);
      say(`Antigravity CLI: ${run("agy", ["--version"]).split("\n")[0]}`);
      say();
      say("== urd doctor");
      say(run(process.execPath, ["--no-warnings", process.argv[1]!, "doctor", ...args]));
      say();
      const ep = endpointFrom(args);
      try {
        const st = (await request(ep, "GET", "/status", undefined, 3000)).json as Record<string, unknown>;
        say("== Status");
        say(`mode ${st.mode}, ${st.frozen ? "all agents stopped" : "running"}, ${(st.stops as unknown[] | undefined)?.length ?? 0} stop(s), ${(st.phones as unknown[] | undefined)?.length ?? 0} phone(s), ${(st.allowances as unknown[] | undefined)?.length ?? 0} always-allow rule(s)`);
        for (const u of (st.unconnected as Array<{ label: string }> | undefined) ?? []) say(`unchecked agent running: ${u.label}`);
        for (const u of (st.asRoot as Array<{ label: string }> | undefined) ?? []) say(`agent running as root: ${u.label}`);
        say();
        const log = (await request(ep, "GET", "/log?n=40", undefined, 3000)).json as { entries: Array<{ seq: number; ts: string; agent: string; tool: string; decision: string; tier: string; summary: string }> };
        say("== The last 40 entries (no command lines, only Urd's summaries)");
        for (const e of log.entries) say(`#${e.seq} ${e.ts} ${e.agent} ${e.tool} ${e.decision} ${e.tier} ${e.summary}`);
      } catch (e) {
        say(`Urd's daemon didn't answer: ${(e as Error).message}`);
      }
      say();
      try {
        const pol = loadPolicy();
        say("== Policy");
        say(`${pol.rules.length} custom rule(s): ${pol.rules.map((r) => r.id).join(", ") || "none"}; ${Object.keys(pol.detectorTiers).length} detector tiers set`);
      } catch (e) {
        say(`The policy doesn't load: ${(e as Error).message}`);
      }
      const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
      const out = path.resolve(`urd-report-${stamp}.txt`);
      fs.writeFileSync(out, lines.join("\n") + "\n", { mode: 0o600 });
      console.log(`Wrote ${out}\nRead it before you send it: it lists recent actions with file paths and project names.`);
      return 0;
    }

    case "install": {
      // The install script for this system, from wherever Urd was installed (npm, Homebrew, a folder).
      const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", process.platform === "darwin" ? "install-macos.sh" : "install-linux.sh");
      if (process.platform !== "darwin" && process.platform !== "linux") {
        console.error("Urd installs on macOS and Linux.");
        return 1;
      }
      // On a cloud machine there's no one's own account to sudo from: --user names it (Linux).
      const named = args.includes("--user");
      if (process.getuid?.() !== 0 || (!process.env.SUDO_USER && !named)) {
        console.error("Run it with sudo from your own account: sudo urd-setup\nOn a server or cloud machine (Linux): sudo urd-setup --user NAME [--enroll URL TOKEN]");
        return 1;
      }
      if (process.platform === "darwin" && args.some((a) => a !== "--shadow" && a !== "--no-shadow")) {
        console.error("--user and --enroll are for Linux. On a Mac: sudo urd-setup, then sudo urd enroll URL TOKEN");
        return 1;
      }
      const r = spawnSync("bash", [script, ...args], { stdio: "inherit", env: { ...process.env, URD_SETUP_NODE: process.execPath } });
      return r.status ?? 1;
    }

    case "lock":
    case "unlock": {
      // Kept by the operating system, so it holds against every program; only root can change it.
      if (process.getuid?.() !== 0) {
        console.error(`Locking and unlocking files needs root, so an agent can't undo a lock. Run: sudo urd ${cmd} ${args.join(" ")}`.trim());
        return 1;
      }
      const listFile = path.join(path.dirname(policyPath()), "locks.json");
      const targets = args.filter((a) => !a.startsWith("-"));
      if (cmd === "unlock") {
        const target = args.includes("--all") ? "all" : targets[0];
        if (!target) {
          console.error("Usage: sudo urd unlock FILE | FOLDER | --all");
          return 2;
        }
        const r = unlockFiles(target, listFile);
        for (const f of r.unlocked) console.log(`Unlocked ${f}`);
        for (const f of r.failed) console.error(`Couldn't unlock ${f.path}: ${f.error}`);
        if (!r.unlocked.length && !r.failed.length) console.log("Nothing locked there.");
        await noteToDaemon(args, `${r.unlocked.length} file(s) unlocked with sudo`, { unlocked: r.unlocked });
        return r.failed.length ? 1 : 0;
      }
      if (args.includes("--list")) {
        const st = lockStatus(listFile);
        if (!st.length) console.log("No files are locked. Lock a project's secrets files with: sudo urd lock FOLDER");
        for (const x of st) console.log(`${x.missing ? "gone  " : x.holds ? "locked" : "OPEN  "}  ${x.path}`);
        return 0;
      }
      const policy = loadPolicy();
      const home = sudoUserHome();
      const files = (targets.length ? targets : [process.cwd()]).flatMap((t) => secretsIn(t, policy.secretPaths, policy.notSecretPaths, home));
      if (!files.length) {
        console.log("No secrets files found there (by your policy's secrets list). To lock a particular file, name it: sudo urd lock path/to/file");
        return 0;
      }
      const r = lockFiles([...new Set(files)], listFile);
      for (const f of r.locked) console.log(`Locked ${f}`);
      for (const f of r.already) console.log(`Already locked ${f}`);
      for (const f of r.failed) console.error(`Couldn't lock ${f.path}: ${f.error}`);
      if (r.locked.length) {
        console.log("\nNothing can delete or change these now, including agents and you, until you run: sudo urd unlock FILE (or FOLDER)");
        console.log("They can still be read. Your apps keep working; to edit one, unlock it first.");
      }
      await noteToDaemon(args, `${r.locked.length} secrets file(s) locked with sudo`, { locked: r.locked });
      return r.failed.length ? 1 : 0;
    }

    case "shell":
      // What Urd's shims run. Every argument belongs to the shell, so the daemon comes from the environment.
      return shellMain(args, endpointFrom([]));

    case "run":
      return runMain(args, endpointFrom([]));

    case "install-shims": {
      // Used by the install scripts: root-owned shims next to Urd, so agents can't change them.
      const dir = args[0];
      const command = flag(args, "--command");
      if (!dir || !command) {
        console.error('Usage: urd install-shims DIR --command "/usr/local/lib/urd/bin/urd"');
        return 2;
      }
      writeShims(path.resolve(dir), command);
      console.log(`Urd's shell is ready in ${dir}. Start agents without hooks with: urd run AGENT`);
      return 0;
    }

    case "agents": {
      // Agents running on this computer that Urd isn't checking.
      const found = findUnconnected(listProcesses(), new Set());
      let runsNow: number[] = [];
      try {
        const r = await request(endpointFrom(args), "GET", "/status", undefined, 3000);
        runsNow = ((r.json as { runs?: Array<{ pid: number }> }).runs ?? []).map((x) => x.pid);
      } catch {
        // without the daemon, every agent counts as unconnected
      }
      const list = findUnconnected(listProcesses(), new Set(runsNow));
      if (!found.length) console.log("No agents without hooks are running.");
      for (const u of found) {
        const ok = !list.some((x) => x.pid === u.pid);
        console.log(ok ? `✓ ${u.label} (pid ${u.pid}) runs through Urd's checked shell` : `! ${u.label} (pid ${u.pid}) isn't checked by Urd. Quit it and start it with: ${runHint(u)}`);
      }
      return list.length ? 1 : 0;
    }

    case "mcp": {
      if (args[0] === "wrap") {
        const file = args[1];
        if (!file) {
          console.error("Usage: urd mcp wrap <config.json>   e.g. urd mcp wrap .mcp.json");
          return 2;
        }
        const urdCmd = (flag(args, "--urd") ?? "urd").split(" ");
        const r = wrapMcpConfig(path.resolve(file), urdCmd);
        if (r.wrapped.length) console.log(`Urd now checks every tool call to: ${r.wrapped.join(", ")}\nBackup: ${r.backup}`);
        else console.log("Nothing to change: every local server already goes through Urd.");
        if (r.skipped.length) console.log(`Not wrapped (reached over HTTP, so Urd can't sit in front of them): ${r.skipped.join(", ")}`);
        console.log("Restart the app that uses this file to apply it.");
        return 0;
      }
      const dash = args.indexOf("--");
      const command = dash >= 0 ? args.slice(dash + 1) : [];
      const name = flag(args.slice(0, dash < 0 ? args.length : dash), "--name") ?? path.basename(command[0] ?? "server");
      if (command.length === 0) {
        console.error('Usage: urd mcp --name NAME -- <server command...>   e.g. urd mcp --name files -- npx -y @modelcontextprotocol/server-filesystem ~/code');
        return 2;
      }
      return runMcpProxy({ ep: endpointFrom(args.slice(0, dash)), server: name, command });
    }

    case "bait": {
      const ep = endpointFrom(args);
      let token: string | undefined;
      try {
        token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
      } catch {
        // not root: fine for a new decoy
      }
      if (args[0] === "list") {
        const r = await request(ep, "POST", "/baits/list", JSON.stringify({ token }), 5000);
        if (r.status !== 200) {
          const n = ((await request(ep, "GET", "/baits", undefined, 5000)).json as { count?: number }).count ?? 0;
          console.log(`${n} decoy${n === 1 ? "" : "s"} planted. To see where: sudo urd bait list`);
          return 0;
        }
        const list = (r.json as { baits: Array<{ path: string; created: string }> }).baits;
        if (!list.length) console.log("No decoys planted. Add one with: urd bait add [project folder]");
        for (const b of list) console.log(`${b.path}  (planted ${b.created})`);
        return 0;
      }
      if (args[0] !== "add") {
        console.error("Usage: urd bait add [folder] [--from FILE]   Plant decoy credentials in a project (default: this folder).\n                                             --from plants the contents of FILE, such as a canary token\n       sudo urd bait list                    Where they are");
        return 2;
      }
      const from = flag(args, "--from");
      const dir = path.resolve(args.find((a, i) => i > 0 && !a.startsWith("-") && args[i - 1] !== "--from" && args[i - 1] !== "--socket" && args[i - 1] !== "--port") ?? process.cwd());
      let bait;
      try {
        bait = plantBait(dir, from ? { text: fs.readFileSync(from, "utf8") } : {});
      } catch (e) {
        console.error(`Couldn't plant a decoy in ${dir}: ${(e as Error).message}`);
        return 1;
      }
      const r = await request(ep, "POST", "/bait", JSON.stringify({ ...bait, token }), 5000);
      if (r.status !== 200) {
        fs.rmSync(bait.path, { force: true });
        console.error((r.json as { error?: string }).error ?? `Urd answered ${r.status}`);
        return 1;
      }
      console.log(`Planted decoy credentials at ${bait.path}`);
      console.log("They look like forgotten production keys, but no real task needs them. If an agent names the file, Urd blocks it; if a command's output shows them, Urd alerts you.");
      console.log("It's kept out of git. Don't open or use it yourself, or you'll set off the alarm. Everyday searches over hidden files can find it too.");
      return 0;
    }

    // Started by a snapshot, in the background. Not for people.
    case "tidy-snapshots":
      tidySnapshots(Number(args[0]) || 14, Number(args[1]) || Infinity);
      return 0;

    case "reveal": {
      // An agent that runs this is asked about by its hook, like reading the file itself.
      const [file, ...names] = args.filter((a) => !a.startsWith("--"));
      if (!file) {
        console.error("Usage: urd reveal FILE NAME [NAME...]   Print a real value from a secrets file. When an agent runs it, you're asked first.");
        return 1;
      }
      let text: string;
      try {
        text = fs.readFileSync(path.resolve(file), "utf8");
      } catch (e) {
        console.error(`Can't read ${file}: ${(e as Error).message}`);
        return 1;
      }
      if (!names.length) {
        process.stdout.write(text);
        return 0;
      }
      let missing = 0;
      for (const n of names) {
        const v = revealValue(text, n);
        if (v === null) {
          missing++;
          console.error(`${n} isn't in ${file}`);
        } else console.log(v);
      }
      return missing ? 1 : 0;
    }

    case "outside":
      console.error("These words only mean something at the very start of a command an agent runs: urd outside COMMAND. Nothing was run.");
      return 1;

    case "sandbox": {
      const want = args[0] ?? "status";
      const st = sandboxStatus();
      if (want === "status") {
        if (!st.on) {
          console.log("The sandbox is off. Turn it on with: sudo urd sandbox on");
          return 0;
        }
        console.log(`The sandbox is on${st.strict ? " (strict: nothing leaves it)" : ""}, for commands from:\n  Claude Code: its own sandbox, set by Urd in ${st.file}`);
        for (const a of (Object.keys(MORE_AGENTS) as MoreAgent[]).filter(moreInstalled)) console.log(`  ${MORE_AGENTS[a].label}: Urd's sandbox`);
        try {
          const list = ((await request(endpointFrom(args), "GET", "/status", undefined, 3000)).json as { leaving?: Array<{ agent: string; cwd: string; until: number; name: string }> }).leaving ?? [];
          if (list.length) console.log("\nMay run outside it without asking:");
          for (const l of list) console.log(`  ${l.name}: ${agentLabel(l.agent)} in ${l.cwd}, until ${new Date(l.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`);
        } catch {
          // the daemon isn't answering, or this account may not ask
        }
        console.log("\nTo check it, ask an agent to run: touch ~/sandbox-probe    It should fail, or ask to run outside the sandbox.");
        return 0;
      }
      if (want !== "on" && want !== "off") {
        console.error("Usage: urd sandbox [status]\n       sudo urd sandbox on [--strict]\n       sudo urd sandbox off");
        return 2;
      }
      if (process.getuid?.() !== 0 && !process.env.URD_MANAGED_SETTINGS) {
        console.error(`Changing the sandbox needs root, so an agent can't: sudo urd sandbox ${args.join(" ")}`);
        return 1;
      }
      if (want === "off") {
        console.log(turnSandboxOff() ? "The sandbox is off. Restart Claude Code." : "It wasn't on.");
        await noteToDaemon(args, "The sandbox turned off with sudo urd sandbox off", { sandbox: "off" });
        return 0;
      }
      const missing = sandboxMissing();
      if (missing) {
        console.error(`The sandbox can't run here: ${missing}.`);
        return 1;
      }
      const strict = args.includes("--strict");
      const file = turnSandboxOn(loadPolicy(), strict, sudoUserHome());
      await noteToDaemon(args, `The sandbox turned on${strict ? " (strict)" : ""} with sudo urd sandbox on`, { sandbox: strict ? "strict" : "on" });
      const others = (Object.keys(MORE_AGENTS) as MoreAgent[]).filter(moreInstalled).map((a) => MORE_AGENTS[a].label);
      console.log(`Shell commands from Claude Code${others.length ? `, ${others.join(", ")}` : ""} now run in the operating system's sandbox (${file}). Restart Claude Code.

  They can change files in the project, in temporary folders and in package caches, and nothing else.
  They can't read your cloud logins or SSH keys${strict ? ", or any secrets file in your policy, .env included" : ""}.
  Claude Code opens package registries, and asks you once about any other site.${others.length ? ` ${others.length === 1 ? `${others[0]}'s commands` : "The others' commands"} can use the network.` : ""}
  ${strict ? "Nothing runs outside it. Git over SSH and apps that read .env won't work from these agents." : "When an agent wants to run something outside it, Urd asks you: once a day for each program in each project."}
  Cursor and Antigravity have their own sandbox, set in each. When one says a command will run outside it, Urd asks you.

If something you need stops working: sudo urd sandbox off`);
      return 0;
    }

    case "digest": {
      const ep = endpointFrom(args);
      if (args.includes("--send")) {
        const r = (await request(ep, "POST", "/digest/send", "{}", 60_000)).json as { text: string };
        console.log(r.text + "\n\n(Sent to your phone.)");
        return 0;
      }
      const r = (await request(ep, "GET", "/digest", undefined, 60_000)).json as { text: string; by: string };
      console.log(r.text);
      console.log(`\n(${r.by === "claude" ? "Written by Claude from masked summaries" : "Written by Urd"}. Your phone gets this every morning; send it now with: urd digest --send)`);
      return 0;
    }

    case "advisor": {
      // Settings for the daily digest, kept where only Urd's own user can read them.
      const dir = urdHome();
      if (!needsWriteAccess(dir, "Setting up the advisor")) return 1;
      const file = path.join(dir, "advisor.json");
      const cfg = readAdvisorConfig(dir);
      if (args.includes("--off")) {
        delete cfg.apiKey;
        console.log("The digest will be written by Urd itself; nothing is sent to the Anthropic API.");
      }
      const keyFile = flag(args, "--key-file");
      if (keyFile) {
        const key = fs.readFileSync(keyFile, "utf8").trim();
        if (!/^sk-ant-[\w-]{20,}$/.test(key)) {
          console.error("That file doesn't hold an Anthropic API key (it should start with sk-ant-).");
          return 1;
        }
        cfg.apiKey = key;
        console.log("API key saved (not shown). Claude will write your daily digest from masked summaries only:");
        console.log("plain-language descriptions, outcomes and project names. Never commands, file contents or secrets.");
        console.log(`You can now delete ${keyFile}.`);
      }
      const hour = flag(args, "--hour");
      if (hour !== undefined) {
        const h = Number(hour);
        if (!Number.isInteger(h) || h < 0 || h > 23) throw new Error("--hour must be 0 to 23");
        cfg.hour = h;
      }
      const model = flag(args, "--model");
      if (model) cfg.model = model;
      if (!keyFile && !args.includes("--off") && hour === undefined && !model) {
        console.log(`Digest: every day at ${cfg.hour ?? 8}:00, written by ${cfg.apiKey ? `Claude (${cfg.model ?? "claude-haiku-5-5"})` : "Urd"}.`);
        console.log("Options: sudo urd advisor --key-file FILE   use Claude to write it (put your API key in a file first)");
        console.log("         sudo urd advisor --hour 7          change the time");
        console.log("         sudo urd advisor --off             stop using the API");
        return 0;
      }
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
      handOver(dir, [file]);
      return 0;
    }

    case "ping": {
      // Used by the install scripts: succeed once the daemon answers, optionally with a given version.
      const want = flag(args, "--version");
      try {
        const h = (await request(endpointFrom(args), "GET", "/health", undefined, 2000)).json as { version?: string };
        if (want && h.version !== want) return 1;
        console.log(`Urd ${h.version} is running`);
        return 0;
      } catch {
        return 1;
      }
    }

    case "pair":
      return pairCommand(args);

    case "unpair":
      return unpairCommand(args);

    case "restore-record":
      return restoreRecordCommand(args);

    case "rotate-keys":
      return rotateKeysCommand(args);

    case "approval-wait":
      return approvalWaitCommand(args);

    case "away":
    case "here":
    case "auto": {
      // Keeping approvals in the terminal loosens things, so it needs root, like resuming.
      let token: string | undefined;
      if (cmd !== "away") {
        try {
          token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
        } catch {
          console.error(`Keeping approvals off your phone needs root, so an agent can't do it. Run: sudo urd ${cmd}   (or change it from your phone)`);
          return 1;
        }
      }
      const r = await request(endpointFrom(args), "POST", "/mode", JSON.stringify({ mode: cmd, token }), 5000);
      if (r.status !== 200) throw new Error((r.json as { error?: string }).error ?? `Urd answered ${r.status}`);
      const away = (r.json as { away: boolean }).away;
      console.log(
        cmd === "away" ? "Away: approvals go to your phone."
        : cmd === "here" ? "Here: approvals stay in the terminal."
        : `Auto: approvals go to your phone after a while without a prompt from you (right now: ${away ? "phone" : "terminal"}).`,
      );
      return 0;
    }

    case "stop": {
      // Stop part of the agents. Anyone can: it only makes things safer.
      const agent = flag(args, "--agent");
      const project = flag(args, "--project");
      const session = flag(args, "--session");
      const family = args.includes("--family");
      const scope = session ? (family ? "family" : "session") : project ? "project" : agent ? "agent" : null;
      if (!scope || (family && !session)) {
        console.error("Usage: urd stop --agent claude-code | --project FOLDER | --session ID --agent NAME [--family]\n       --family also stops every agent that session started, now or later (see urd tree)\n       (urd freeze stops everything)");
        return 2;
      }
      const r = await request(endpointFrom(args), "POST", "/stop", JSON.stringify({ scope, agent, session, cwd: project ? path.resolve(project) : undefined, end: args.includes("--end") }), 10_000);
      if (r.status !== 200) throw new Error((r.json as { error?: string }).error ?? `Urd answered ${r.status}`);
      const stop = (r.json as { stop: { id: string; label: string } }).stop;
      console.log(`Stopped ${stop.label}. Everything else keeps working.`);
      await sayRunning(endpointFrom(args), (r.json as { ended?: Ended }).ended);
      console.log(`Let it run again from your phone, or with: sudo urd resume --id ${stop.id}`);
      return 0;
    }

    case "tree": {
      const r = await request(endpointFrom(args), "GET", "/lineage", undefined, 5000);
      if (r.status !== 200) throw new Error((r.json as { error?: string }).error ?? `Urd answered ${r.status}`);
      const trees = (r.json as { trees: TreeView[] }).trees;
      const withKids = trees.filter((t) => t.children.length);
      if (!withKids.length) {
        console.log(trees.length ? `${trees.length} session(s) in the last day, and none of them started another agent.` : "No agent sessions in the last day.");
        return 0;
      }
      const line = (t: TreeView, pre: string, last: boolean, top: boolean): void => {
        const when = new Date(t.firstSeen).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        console.log(`${top ? "" : pre + (last ? "└─ " : "├─ ")}${t.label}  session ${t.session.slice(0, 8)}, from ${when}${t.stopped ? "  (stopped)" : ""}`);
        t.children.forEach((c, i) => line(c, top ? "" : pre + (last ? "   " : "│  "), i === t.children.length - 1, false));
      };
      for (const t of withKids) {
        line(t, "", true, true);
        console.log(`   Stop all of it: urd stop --family --agent ${t.agent} --session ${t.session}\n`);
      }
      const alone = trees.length - withKids.length;
      if (alone) console.log(`And ${alone} session(s) that didn't start another agent.`);
      return 0;
    }

    case "freeze": {
      const r = await request(endpointFrom(args), "POST", "/freeze", JSON.stringify({ end: args.includes("--end") }), 10_000);
      console.log((r.json as { already?: boolean }).already ? "Agents were already stopped." : "All agents are stopped. Nothing new runs until: sudo urd resume");
      await sayRunning(endpointFrom(args), (r.json as { ended?: Ended }).ended);
      return 0;
    }

    case "resume": {
      let token: string;
      try {
        token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
      } catch {
        console.error("Resuming needs root, so an agent can't resume itself. Run: sudo urd resume");
        return 1;
      }
      const r = await request(endpointFrom(args), "POST", "/resume", JSON.stringify({ token, id: flag(args, "--id") }), 5000);
      if (r.status !== 200) throw new Error((r.json as { error?: string }).error ?? `Urd answered ${r.status}`);
      console.log(
        (r.json as { already?: boolean }).already
          ? "Agents weren't stopped, so nothing changed."
          : "Agents can run again. They don't pick up where they left off: send your agent a new prompt to continue.",
      );
      const co = (r.json as { company?: { name: string; stops: Array<{ label: string; by: string; note: string }>; fix: string[] } }).company;
      for (const x of co?.stops ?? []) console.log(`Still stopped by ${co!.name}: ${x.label} (${x.by}${x.note ? `: "${x.note}"` : ""}). Only ${co!.name} can lift this, in its Urd control centre.`);
      if (co?.fix.length) console.log(`Still stopped until you do what ${co.name} requires. Run: ${co.fix.join(", then ")}`);
      return 0;
    }

    case "status": {
      const r = await request(endpointFrom(args), "GET", "/status", undefined, 5000);
      const st = r.json as {
        mode: string; away: boolean; frozen: boolean; frozenBy: string | null; frozenAt: string | null;
        idleMinutes: number; relay: string | null; phones: Array<{ name: string; paired: string }>;
      };
      console.log(st.frozen ? `Agents: ALL STOPPED by ${st.frozenBy} at ${st.frozenAt}` : "Agents: running");
      const extra = st as unknown as { stops?: Array<{ id: string; label: string; by: string }>; allowances?: Array<{ id: string; explain: string; agent: string; project: string }> };
      const co = (st as unknown as { company?: { name: string; stops: Array<{ label: string; by: string }>; missing: Array<{ say: string; fix: string }>; blocking: boolean } | null }).company;
      for (const x of co?.stops ?? []) console.log(`Stopped by ${co!.name}: ${x.label} (${x.by}; only ${co!.name} can lift this)`);
      for (const m of co?.missing ?? []) console.log(`${co!.name} requires ${m.say}${co!.blocking ? ", and agents don't run until it is" : ""}: ${m.fix}`);
      for (const x of extra.stops ?? []) console.log(`Stopped: ${x.label} (by ${x.by}; sudo urd resume --id ${x.id})`);
      for (const a of extra.allowances ?? []) console.log(`Always allowed: ${a.explain} (${a.agent} in ${a.project})`);
      const sh = (st as unknown as { shadow?: { until: number; quiet: number } | null }).shadow;
      if (sh) console.log(`Shadow mode: on until ${new Date(sh.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}, ${sh.quiet} action${sh.quiet === 1 ? "" : "s"} let through so far (urd shadow)`);
      console.log(`Mode: ${st.mode}${st.mode === "auto" ? ` (away after ${st.idleMinutes} min without a prompt)` : ""}; approvals now go to ${st.away && st.phones.length ? "your phone" : "the terminal"}`);
      if (st.phones.length === 0) console.log("Phone: none paired (sudo urd pair --relay URL)");
      for (const p of st.phones) console.log(`Phone: ${p.name}, paired ${p.paired}, via ${st.relay}${(p as { signed?: boolean }).signed ? ", answers fingerprint-signed" : ""}`);
      return 0;
    }

    case "doctor":
      return doctor(args);

    case "decisions":
      return decisionsCommand(args);

    case "notify":
      return notifyCommand(args);

    case "search":
      return searchCommand(args);

    case "watch":
      return watchCommand(args);

    case "lookout":
      return lookoutCommand(args);

    case "trust":
      return trustCommand(args);

    case "cook":
    case "work": // its name in 0.31.0
      return workCommand(args);

    case "skipped":
      return skippedCommand(args);

    case "shadow":
      return shadowCommand(args);

    case "diff":
      return diffCommand(args);

    case "enroll":
      return enrollCommand(args);

    case "unenroll":
      return unenrollCommand();

    // Does nothing: urd doctor times it to measure how long each hook call takes to start.
    case "noop":
      return 0;

    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;

    case "--version":
    case "version":
      console.log(VERSION);
      return 0;

    default:
      console.error(`Unknown command: ${cmd}\n\n${HELP}`);
      return 2;
  }
}

/** Ask the daemon (works when the record belongs to Urd's own user); otherwise read the file. */
async function fromDaemonOrFile<T>(
  args: string[],
  urlPath: string,
  fromJson: (j: unknown) => T,
  fromLedger: (l: Ledger) => T,
): Promise<T> {
  try {
    const r = await request(endpointFrom(args), "GET", urlPath, undefined, 3000);
    if (r.status === 200) return fromJson(r.json);
  } catch {
    // daemon not running: fall back to the file
  }
  const ledger = new Ledger(ledgerPath(), { keyDir: urdHome() });
  try {
    return fromLedger(ledger);
  } finally {
    ledger.close();
  }
}

// ---------------------------------------------------------------------------
// urd hook: what Claude Code runs for every hook event
// ---------------------------------------------------------------------------

/**
 * How long this hook may take, in milliseconds. Claude Code and Cursor stop waiting for a hook
 * at its time limit and then run the call anyway, so Urd must answer (and, if it can't, refuse)
 * before that. Hooks installed by Urd say their limit with --deadline; without it, assume
 * Claude Code's old 30-second hook.
 */
function hookDeadlineMs(args: string[]): number {
  const s = Number(flag(args, "--deadline"));
  return (Number.isFinite(s) && s > 5 ? s : 25) * 1000;
}

async function hookCommand(args: string[]): Promise<number> {
  if (flag(args, "--agent") === "cursor") return cursorHookCommand(args);
  if (flag(args, "--agent") === "antigravity") return antigravityHookCommand(args);
  const more = flag(args, "--agent");
  if (isMoreAgent(more)) return moreHookCommand(more, args);
  const ep = endpointFrom(args);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // leave it to the daemon to reject
  }
  const event = typeof input.hook_event_name === "string" ? input.hook_event_name : "PreToolUse";
  if (args.includes("--wait")) return waitToWake(ep, input);

  if (event !== "PreToolUse") {
    // Recording events must never get in the way of the user's work.
    try {
      if (event === "PostToolUse" || event === "PostToolUseFailure") {
        // Urd looks through the output for decoy keys. Very long output: the start and the end.
        const t = input.tool_response === undefined ? "" : JSON.stringify(input.tool_response);
        if (t.length > 600_000) input.tool_response = { cut: true, start: t.slice(0, 300_000), end: t.slice(-300_000) };
        delete input.tool_input;
      }
      if (event === "SessionStart") {
        input.urd_session = collectSessionFacts(typeof input.cwd === "string" ? input.cwd : undefined);
        input.urd_instructions = startingInstructions(typeof input.cwd === "string" ? input.cwd : undefined);
      }
      const r = await request(ep, "POST", "/hook/claude-code", JSON.stringify(input), 10_000);
      if (r.status === 200 && r.json && typeof r.json === "object" && Object.keys(r.json).length > 0) {
        process.stdout.write(JSON.stringify(r.json));
      }
    } catch (e) {
      if (event === "SessionStart") {
        process.stdout.write(
          JSON.stringify({ systemMessage: `Urd is not answering (${(e as Error).message}), so every tool call will be blocked. Check it with: urd doctor` }),
        );
      }
    }
    return 0;
  }

  // PreToolUse: any failure blocks the call (exit 2).
  // Before a publish, list what the package would contain (only you can read your project).
  const deadline = hookDeadlineMs(args);
  const startedAt = Date.now();
  const command = (input.tool_input as { command?: unknown } | undefined)?.command;
  if (input.tool_name === "Bash" && typeof command === "string") {
    Object.assign(input, projectFacts(command, typeof input.cwd === "string" ? input.cwd : process.cwd()));
  }
  // A write to package.json: the scripts it has now, so only new install scripts are asked about.
  const target = (input.tool_input as { file_path?: unknown } | undefined)?.file_path;
  input.urd_instructions = instructionFacts(String(input.tool_name), input.tool_input as Record<string, unknown> | undefined, typeof input.cwd === "string" ? input.cwd : process.cwd());
  if (typeof target === "string" && path.basename(target) === "package.json" && /^(Write|Edit|MultiEdit)$/.test(String(input.tool_name))) {
    try {
      const abs = path.resolve(typeof input.cwd === "string" ? input.cwd : process.cwd(), target);
      input.urd_existing_scripts = (JSON.parse(fs.readFileSync(abs, "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
    } catch {
      input.urd_existing_scripts = fs.existsSync(String(target)) ? null : {};
    }
  }
  // A whole-file write: the file as it is now, so the person deciding sees what changes, not just
  // the new text. Small text files only; the daemon never shows a secrets file's contents.
  if (input.tool_name === "Write" && typeof target === "string") {
    try {
      const abs = path.resolve(typeof input.cwd === "string" ? input.cwd : process.cwd(), target);
      const st = fs.statSync(abs);
      if (st.isFile() && st.size <= 256 * 1024) {
        const text = fs.readFileSync(abs, "utf8");
        if (!text.includes("\u0000")) input.urd_before = text;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") input.urd_before = null;
    }
  }
  // Tell the daemon how long it has, leaving time to answer.
  input.urd_deadline_ms = deadline - (Date.now() - startedAt) - 2000;
  const body = Object.keys(input).length ? JSON.stringify(input) : raw;
  let response: Record<string, unknown>;
  try {
    const r = await request(ep, "POST", "/hook/claude-code", body, Math.max(1000, deadline - (Date.now() - startedAt) - 1000));
    if (r.status !== 200) throw new Error(`Urd answered ${r.status}`);
    response = (r.json ?? {}) as Record<string, unknown>;
  } catch (e) {
    process.stderr.write(`Blocked: Urd could not check this call (${(e as Error).message}). Is the Urd daemon running?\n`);
    return 2;
  }

  const extra = response.urd as Extra | undefined;
  delete response.urd;
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const f = await finishCall(ep, extra, { ...(input as object), cwd, command: typeof command === "string" ? command : undefined }, (l) => process.stderr.write(l + "\n"));
  const out = response.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
  const hidden = hiddenText(extra);
  if (hidden && out?.permissionDecision === "deny") out.permissionDecisionReason = hidden;
  if (f.stop && out?.permissionDecision === "allow") {
    response = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: f.stop } };
  } else if (f.noCopy && out?.permissionDecision === "ask") {
    out.permissionDecisionReason = `${out.permissionDecisionReason} But Urd couldn't save the copy (${f.noCopy}), so it can't be undone.`;
  }
  if (Object.keys(response).length > 0) process.stdout.write(JSON.stringify(response));
  return 0;
}

/**
 * What Antigravity runs for each hook event. Its docs don't say whether a failed hook blocks the
 * tool, so this always answers: when Urd can't be reached, the answer is deny.
 */
async function antigravityHookCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    // the daemon rejects it below
  }
  const checks = input.hookEventName === "PreToolUse";
  const deadline = hookDeadlineMs(args);
  const startedAt = Date.now();
  const tc = input.toolCall as { name?: string; args?: Record<string, unknown> } | undefined;
  const cwd = (typeof input.cwd === "string" && input.cwd) || (input.workspacePaths as string[] | undefined)?.[0] || process.cwd();
  if (tc?.name === "run_command" && typeof tc.args?.CommandLine === "string") {
    Object.assign(input, projectFacts(tc.args.CommandLine, cwd));
  }
  let response: Record<string, unknown>;
  try {
    input.urd_deadline_ms = deadline - (Date.now() - startedAt) - 2000;
    const r = await request(ep, "POST", "/hook/antigravity", JSON.stringify(input), checks ? Math.max(1000, deadline - (Date.now() - startedAt) - 1000) : 10_000);
    if (r.status !== 200) throw new Error(`Urd answered ${r.status}`);
    response = (r.json ?? {}) as Record<string, unknown>;
  } catch (e) {
    if (!checks) return process.stdout.write(input.hookEventName === "Stop" ? '{"decision":"stop"}' : ""), 0;
    process.stdout.write(JSON.stringify({ decision: "deny", reason: `Blocked: Urd could not check this (${(e as Error).message}). Is the Urd daemon running? Check with: urd doctor` }));
    return 0;
  }
  const extra = response.urd as Extra | undefined;
  delete response.urd;
  const f = await finishCall(ep, extra, { ...(input as object), cwd, command: tc?.name === "run_command" && typeof tc.args?.CommandLine === "string" ? tc.args.CommandLine : undefined }, (l) => process.stderr.write(l + "\n"));
  const hidden = hiddenText(extra);
  if (hidden && response.decision === "deny") response.reason = hidden;
  if (f.stop && response.decision === "auto_approve") response = { decision: "deny", reason: f.stop };
  if (input.hookEventName === "Stop") process.stdout.write(JSON.stringify(response.decision ? response : { decision: "stop" }));
  if (checks) process.stdout.write(JSON.stringify(response.decision ? response : { decision: "deny", reason: "Urd gave no answer" }));
  return 0;
}

/** What OpenCode, Codex, Copilot CLI and Gemini CLI run for each event. Anything that goes wrong before a call is a no. */
async function moreHookCommand(agent: MoreAgent, args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const startedAt = Date.now();
  const deadline = hookDeadlineMs(args);
  const say = (decision: string | undefined, reason: string) => process.stdout.write(JSON.stringify(answerFor(agent, decision, reason)));
  if (args.includes("--wait")) {
    try {
      return await waitToWake(ep, JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>, agent);
    } catch {
      return 0;
    }
  }
  let later: string | null = null;
  const withNews = (a: Record<string, unknown>) => (later === null ? a : telling(agent, "PreToolUse", a, later));
  let n: Normal;
  try {
    n = normalize(agent, JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>, flag(args, "--event"));
  } catch {
    n = { event: "PreToolUse", calls: [] };
  }
  if (n.event !== "PreToolUse") {
    const r = n.event ? await request(ep, "POST", "/hook/more", JSON.stringify({ agent, event: n.event, session: n.session, cwd: n.cwd, call: n.calls[0], response: n.response, own: n.own, quiet: n.quiet }), 10_000).catch(() => null) : null;
    const later = (r?.json as { later?: unknown } | undefined)?.later;
    const answer = answerFor(agent, undefined, "");
    process.stdout.write(JSON.stringify(typeof later === "string" ? telling(agent, n.event, answer, later) : answer));
    return 0;
  }
  if (!n.calls.length) {
    say("deny", "Blocked: Urd couldn't read what this would do");
    return 0;
  }
  // Several files in one patch: every one has to be fine.
  let allowed: string | null = null;
  // The command to run instead: in the sandbox, or without the words that asked to leave it.
  let instead: string | null = null;
  for (const call of n.calls) {
    const cwd = call.cwd ?? process.cwd();
    const command = call.tool_name === "Bash" && typeof call.tool_input.command === "string" ? call.tool_input.command : undefined;
    const body = call as unknown as Record<string, unknown>;
    if (command !== undefined) Object.assign(body, projectFacts(command, cwd));
    body.urd_instructions = instructionFacts(call.tool_name, call.tool_input, cwd);
    const target = call.tool_input.file_path;
    if (typeof target === "string" && /^(Write|Edit)$/.test(call.tool_name)) {
      const abs = path.resolve(cwd, target);
      try {
        const st = fs.statSync(abs);
        const text = st.isFile() && st.size <= 256 * 1024 ? fs.readFileSync(abs, "utf8") : null;
        if (call.tool_name === "Write" && text !== null && !text.includes("\u0000")) body.urd_before = text;
        if (path.basename(abs) === "package.json" && text !== null) body.urd_existing_scripts = (JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {};
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          if (call.tool_name === "Write") body.urd_before = null;
          if (path.basename(abs) === "package.json") body.urd_existing_scripts = {};
        } else if (path.basename(abs) === "package.json") body.urd_existing_scripts = null;
      }
    }
    body.urd_deadline_ms = deadline - (Date.now() - startedAt) - 2000;
    let response: Record<string, unknown>;
    try {
      const r = await request(ep, "POST", "/hook/more", JSON.stringify({ agent, event: "PreToolUse", call: body }), Math.max(1000, deadline - (Date.now() - startedAt) - 1000));
      if (r.status !== 200) throw new Error(`Urd answered ${r.status}`);
      response = (r.json ?? {}) as Record<string, unknown>;
    } catch (e) {
      say("deny", `Blocked: Urd could not check this (${(e as Error).message}). Is the Urd daemon running? Check with: urd doctor`);
      return 0;
    }
    if (typeof response.later === "string") later = response.later;
    const extra = response.urd as Extra | undefined;
    const f = await finishCall(ep, extra, { ...(body as object), cwd, command }, (l) => process.stderr.write(l + "\n"));
    const out = response.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
    let decision = response.continue === false ? "deny" : out?.permissionDecision;
    let reason = out?.permissionDecisionReason ?? (typeof response.stopReason === "string" ? response.stopReason : "");
    if (decision === "deny") reason = hiddenText(extra) ?? reason;
    if (decision === "allow" && f.stop) [decision, reason] = ["deny", f.stop];
    else if (decision === "ask" && f.noCopy) reason += ` But Urd couldn't save the copy (${f.noCopy}), so it can't be undone.`;
    if (command !== undefined && extra?.box) instead = inBox(command, extra.box.root, extra.box.strict);
    else if (command !== undefined && extra?.plain) instead = command;
    if (decision === "deny" || decision === "ask") {
      const answer = answerFor(agent, decision, reason);
      process.stdout.write(JSON.stringify(withNews(decision === "ask" && MORE_AGENTS[agent].canAsk && instead !== null ? withCommand(agent, answer, n.args ?? {}, instead) : answer)));
      return 0;
    }
    if (decision === "allow") allowed = reason;
    else if (n.calls.length > 1) allowed = null;
  }
  const answer = answerFor(agent, allowed === null ? undefined : "allow", allowed ?? "");
  process.stdout.write(JSON.stringify(withNews(instead === null ? answer : withCommand(agent, answer, n.args ?? {}, instead))));
  return 0;
}

/**
 * What Claude Code, and Urd's OpenCode plugin, leave running after a session stops with something
 * waiting for you. When you say yes, it ends with code 2, which means "wake the session", and what it
 * prints is what the agent hears. Every other way it ends does nothing.
 */
async function waitToWake(ep: ReturnType<typeof endpointFrom>, input: Record<string, unknown>, agent = "claude-code"): Promise<number> {
  const call = { agent, session_id: input.session_id, cwd: input.cwd, agent_id: input.agent_id, ...(input.cursor_version !== undefined ? { cursor_version: input.cursor_version } : {}) };
  // The hook that runs just before a session stops may have told it already: let that one go first.
  await new Promise((r) => setTimeout(r, 1500));
  // Nobody left to wake once Claude Code has gone: the programs that started this one.
  const above = upToClaude(process.pid);
  const gone = () => process.ppid !== above[0] || above.some((p) => !alive(p));
  const until = Date.now() + WAKE_WITHIN_S * 1000 - 60_000;
  for (let failed = 0; Date.now() < until && failed < 60; ) {
    if (gone()) return 0;
    try {
      const r = (await request(ep, "POST", "/hook/claude-code/wait", JSON.stringify({ ...call, wait_ms: 20_000 }), 40_000)).json as { text?: string; done?: boolean };
      failed = 0;
      if (r.done) return 0;
      if (typeof r.text === "string" && r.text) {
        if (gone()) return 0;
        process.stderr.write(r.text + "\n");
        return 2;
      }
    } catch {
      // Urd is restarting, or stopped.
      failed++;
      await new Promise((x) => setTimeout(x, 5000));
    }
  }
  return 0;
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
/** The programs above this one, nearest first: any shell that ran it, then Claude Code itself. */
function upToClaude(pid: number): number[] {
  const up = new Map<number, { by: number; name: string }>();
  try {
    for (const l of execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 5000 }).split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
      if (m) up.set(Number(m[1]), { by: Number(m[2]), name: path.basename(m[3]!.trim()).replace(/^-/, "") });
    }
  } catch {
    return [process.ppid];
  }
  const out: number[] = [];
  for (let p = up.get(pid)?.by ?? process.ppid; p > 1 && out.length < 6; p = up.get(p)?.by ?? 0) {
    out.push(p);
    if (!/^(ba|z|da|k|fi|tc|c)?sh$|^urd$|^env$/.test(up.get(p)?.name ?? "")) break;
  }
  return out.length ? out : [process.ppid];
}

/** What Cursor runs for each hook event. Check events fail closed (exit 2); notes never get in the way. */
async function cursorHookCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    // the daemon rejects it below
  }
  const event = String(input.hook_event_name ?? "");
  const checks = CURSOR_PERMISSION_EVENTS.has(event);
  const deadline = hookDeadlineMs(args);
  const startedAt = Date.now();
  const cwd = (typeof input.cwd === "string" && input.cwd) || (input.workspace_roots as string[] | undefined)?.[0] || process.cwd();
  if (event === "beforeShellExecution" && typeof input.command === "string") {
    Object.assign(input, projectFacts(input.command, cwd));
  }
  let response: Record<string, unknown>;
  try {
    input.urd_deadline_ms = deadline - (Date.now() - startedAt) - 2000;
    const r = await request(ep, "POST", "/hook/cursor", JSON.stringify(input), checks ? Math.max(1000, deadline - (Date.now() - startedAt) - 1000) : 10_000);
    if (r.status !== 200) throw new Error(`Urd answered ${r.status}`);
    response = (r.json ?? {}) as Record<string, unknown>;
  } catch (e) {
    if (!checks) return 0;
    const msg = `Blocked: Urd could not check this (${(e as Error).message}). Is the Urd daemon running? Check with: urd doctor`;
    process.stdout.write(JSON.stringify({ permission: "deny", user_message: msg, agent_message: msg }));
    return 2;
  }
  const extra = response.urd as Extra | undefined;
  delete response.urd;
  const f = await finishCall(ep, extra, { ...(input as object), cwd, command: event === "beforeShellExecution" && typeof input.command === "string" ? input.command : undefined }, (l) => process.stderr.write(l + "\n"));
  const hidden = hiddenText(extra);
  if (hidden && response.permission === "deny") response.agent_message = hidden;
  if (f.stop && response.permission === "allow") response = { permission: "deny", user_message: f.stop, agent_message: f.stop };
  // Cursor treats empty output from a fail-closed hook as a failure, so always answer with JSON.
  process.stdout.write(JSON.stringify(response));
  return 0;
}

// ---------------------------------------------------------------------------
// urd undo
// ---------------------------------------------------------------------------

async function findSnapshotEntry(args: string[], seq: number): Promise<LedgerEntry | null> {
  try {
    const r = await request(endpointFrom(args), "GET", `/snapshot?for=${seq}`, undefined, 3000);
    if (r.status === 200) return (r.json as { entry: LedgerEntry }).entry;
    if (r.status === 404) return null;
  } catch {
    // daemon not running: read the file
  }
  const ledger = new Ledger(ledgerPath(), { keyDir: urdHome() });
  try {
    return ledger.findSnapshot(seq);
  } finally {
    ledger.close();
  }
}

function listPaths(title: string, paths: string[], max = 15): void {
  if (paths.length === 0) return;
  console.log(`  ${title} (${paths.length}):`);
  for (const p of paths.slice(0, max)) console.log(`    ${p}`);
  if (paths.length > max) console.log(`    … and ${paths.length - max} more`);
}

async function undoCommand(args: string[]): Promise<number> {
  const seq = Number(args.find((a) => /^#?\d+$/.test(a))?.replace("#", ""));
  if (!Number.isInteger(seq) || seq < 1) {
    console.error("Usage: urd undo <entry number> [--dry-run] [--exact] [--include-others] [--yes]\nFind entry numbers with: urd log   or   urd snapshots");
    return 2;
  }
  const dryRun = args.includes("--dry-run");
  const exact = args.includes("--exact");
  const ep = endpointFrom(args);
  const p = await prepareUndo(ep, seq, { includeOthers: args.includes("--include-others") });
  if (!p.ok) {
    console.error(p.message);
    return 1;
  }
  if (p.tampered) {
    console.error(`The snapshot for #${seq} doesn't match the fingerprint in Urd's record: it was changed after it was taken. Nothing was restored.`);
    return 1;
  }
  const plan = p.plan;
  console.log(`Undo #${seq}: put files in ${plan.root} back as they were at ${p.created}\n`);
  if (plan.damaged.length > 0) {
    listPaths("Snapshot copies that don't match their record (nothing will be restored)", plan.damaged);
    return 1;
  }
  if (plan.linked.length > 0) {
    console.error(`Urd won't do this: ${linkedReason(plan)}.`);
    return 1;
  }
  if (plan.unchecked.length > 0) console.log("  Careful: an older Urd took this snapshot without a fingerprint for each file, so if its copies were changed since, Urd can't tell.\n");
  listPaths("Changed since, will be restored", plan.restore);
  listPaths("Deleted since, will be brought back", plan.recreate);
  listPaths("Created by the agent, will be removed", plan.remove);
  if (exact) listPaths("Created after the snapshot, will be removed (--exact)", plan.newer);
  else listPaths("Created after the snapshot, left in place (add --exact to remove them)", plan.newer);
  listPaths("Secrets files that are gone: Urd doesn't copy these, so it can't bring them back (snapshots.keepSecrets in the policy changes that)", plan.leftOut.filter((f) => !fs.existsSync(path.join(plan.root, f))));
  listPaths("Edited since by another agent session, left as they are (add --include-others to restore them too)", p.kept.map((o) => `${o.file}  (${agentLabel(o.agent)}, #${o.seq})`));
  const work = touchedPaths(plan, exact);
  if (work.length === 0) {
    console.log("  Nothing to do: the files already match the snapshot.");
    return 0;
  }
  console.log(`  Unchanged: ${plan.unchanged}`);
  if (dryRun) {
    console.log("\nDry run: nothing was changed.");
    return 0;
  }
  if (!args.includes("--yes")) {
    if (!process.stdin.isTTY) {
      console.error("\nAdd --yes to confirm when not running in a terminal.");
      return 2;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(`\nRestore ${work.length} file(s)? [y/N] `)).trim().toLowerCase();
    rl.close();
    if (answer !== "y" && answer !== "yes") {
      console.log("Cancelled. Nothing was changed.");
      return 1;
    }
  }
  const r = await runUndo(ep, p, exact, "the command line", { uncheckedOk: true });
  console.log(`\nDone: ${r.files} file(s) put back.`);
  if (r.undoSeq !== null) console.log(`Changed your mind? Reverse it with: urd undo ${r.undoSeq}`);
  else console.error("Warning: Urd isn't running, so this undo couldn't be recorded or reversed later.");
  return 0;
}

/** From this version, Claude Code honours onFailure: "block" on command hooks. */
const HOOK_FAILS_CLOSED_SINCE = "2.1.295";

function claudeCodeVersion(): string | null {
  try {
    return /\d+\.\d+\.\d+/.exec(execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }))?.[0] ?? null;
  } catch {
    return null;
  }
}

function olderThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! < y![i]!;
  return false;
}

async function doctor(args: string[]): Promise<number> {
  let problems = 0;
  const ok = (m: string) => console.log(`  ok    ${m}`);
  const warn = (m: string) => console.log(`  warn  ${m}`);
  const bad = (m: string) => {
    problems++;
    console.log(`  FAIL  ${m}`);
  };

  console.log("Urd doctor\n");
  const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
  if (major > 22 || (major === 22 && minor >= 13)) ok(`Node ${process.versions.node}`);
  else bad(`Node ${process.versions.node} is too old; Urd needs 22.13 or later`);

  try {
    const p = loadPolicy();
    ok(`Policy loads (${p.source}, ${p.rules.length} custom rules)`);
  } catch (e) {
    bad(`Policy has an error: ${(e as Error).message}`);
  }

  let record: VerifyResult | null = null;
  try {
    const r = await request(endpointFrom(args), "GET", "/verify", undefined, 3000);
    if (r.status === 200) record = r.json as VerifyResult;
  } catch {
    // daemon not answering; try the file directly
  }
  if (!record && fs.existsSync(ledgerPath())) {
    const l = new Ledger(ledgerPath());
    record = l.verify();
    l.close();
  }
  if (!record) warn("No record found yet; it is created on the first checked call");
  else if (record.ok) ok(`Record is intact (${record.count} entries)`);
  else bad(`Record has been altered: ${record.problems[0]}`);

  const ep = endpointFrom(args);
  let health: unknown = null;
  try {
    const r = await request(ep, "GET", "/health", undefined, 2000);
    health = r.json;
    const h = r.json as { version: string; callerMethod?: string | null; policyError: string | null; checkMs?: { recent: number; median: number; slowest: number } | null };
    ok(`Daemon is running on ${describe(ep)} (version ${h.version})`);
    if (ep.socket && h.callerMethod === null) bad("Urd can't tell which program is calling it: this computer has neither of the programs it asks with. Stopping agents and the dashboard are refused until it can");
    else if (h.callerMethod && h.callerMethod !== "perl") ok(`Perl isn't on this computer; Urd asks ${h.callerMethod} which program is calling it instead`);
    if (h.policyError) bad(`Daemon kept an older policy because the file has an error: ${h.policyError}`);
    if (h.checkMs) {
      const t = h.checkMs;
      const line = `Checks take ${t.median} ms typically, ${t.slowest} ms at most (last ${t.recent} calls)`;
      if (t.slowest >= CHECK_TIME_LIMIT_MS) warn(`${line}; at least one hit the ${CHECK_TIME_LIMIT_MS / 1000}-second limit and was asked about instead. urd log shows which`);
      else if (t.median > 100) warn(`${line}; slower than expected. A pattern in your own policy may be slow`);
      else ok(line);
    }
  } catch {
    bad(`Daemon is not answering on ${describe(ep)}; Claude Code will block tool calls until it runs`);
  }
  if (!ep.socket) {
    warn("Using a TCP port: if Urd stops, another program could take the port. Production installs use a socket.");
  }

  // Each tool call starts a new urd process, twice (before and after). Time one.
  const startTimes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ["--no-warnings", process.argv[1]!, "noop"], { stdio: "ignore", timeout: 10_000 });
    if (r.status === 0) startTimes.push(Date.now() - t0);
  }
  if (startTimes.length) {
    const ms = Math.min(...startTimes);
    const line = `Each hook call takes about ${ms} ms to start (twice per tool call)`;
    if (ms > 250) warn(`${line}; that's slow enough for agents to feel. A busy or old Mac, or antivirus scanning Node, can cause it`);
    else ok(line);
  }

  // Desktop notifications come from `urd notify` running in your login session.
  // The daemon knows when a notifier last asked it for notices (every 15 to 25 seconds while one runs).
  const lastNotifier = (health as { notifier?: number | null } | null)?.notifier ?? null;
  const notifier = (lastNotifier !== null && Date.now() - lastNotifier < 60_000) || listProcesses().some((p) => (/\bnotify\b/.test(p.args) && /urd|cli\.js/.test(p.args) && !/--test/.test(p.args)) || /Urd Notifications/.test(p.args));
  if (notifier) ok(`Desktop notifications are on: you'll see one when an agent needs your approval${process.platform === "darwin" ? ". Nothing showing? Run: urd notify --test" : ""}`);
  else warn("Desktop notifications are off. Run the install script again, or start them with: urd notify &");

  const hs = hookStatus();
  if (!hs.installed) bad("Claude Code is not connected; run: urd install-hook");
  else if (!hs.failsClosed) bad(`Claude Code is connected but would let a call through if the hook itself fails (${hs.target}). Run the install script again`);
  else ok(`Claude Code is connected and blocks calls if Urd is down (${hs.target}${hs.timeout ? `, waits ${hs.timeout}s` : ""})`);
  // Without this, a crash of the hook itself lets the call through.
  const cc = claudeCodeVersion();
  if (cc && hs.installed) {
    if (olderThan(cc, HOOK_FAILS_CLOSED_SINCE)) bad(`Claude Code ${cc} runs a tool call anyway when the hook itself crashes or can't start. Update it to ${HOOK_FAILS_CLOSED_SINCE} or later: claude update`);
    else ok(`Claude Code ${cc} blocks a tool call if the hook itself fails`);
  }
  // Claude Code's own session files, against the record.
  if (health && hs.installed) {
    try {
      const local = localCalls(24);
      const r = await request(ep, "POST", "/unseen", JSON.stringify({ calls: local.calls }), 20_000);
      if (r.status === 200) {
        const u = r.json as { checked: number; unseen: Array<{ at: string; tool: string; project: string }> };
        if (u.unseen.length) {
          const last = u.unseen[u.unseen.length - 1]!;
          bad(`Claude Code ran ${u.unseen.length} action(s) here in the last day that never reached Urd, the latest ${last.tool} in ${last.project} at ${new Date(last.at).toLocaleString()}. Restart Claude Code, and check disableAllHooks isn't set`);
        } else if (u.checked) ok(`Every action Claude Code ran here in the last day reached Urd (${u.checked})`);
        else if (local.sessions) warn(`Claude Code was opened here in the last day, but ran nothing on this computer. If you were working in it, that was a cloud session, which Urd can't check: choose Local when you start one`);
      }
    } catch {
      // an older daemon, or files that can't be read
    }
  }
  if (lookoutInstalled()) {
    const l = await request(ep, "GET", "/status", undefined, 3000).then((r) => (r.json as { lookout?: LookoutStatus }).lookout, () => undefined);
    if (!l?.on) bad("The lookout is turned on but isn't answering. Start it again: sudo urd lookout on");
    else if (!l.files.on) warn("The lookout is on, but can't see who opens your decoys and keys. See: urd lookout");
    else ok("The lookout is watching for unknown agents, and for programs that open your decoys and keys");
  }
  const sb = sandboxStatus();
  if (sb.on) {
    const missing = sandboxMissing();
    if (missing) bad(`Claude Code's sandbox is turned on, but can't run: ${missing}`);
    else {
      ok(`Claude Code's commands run in the operating system's sandbox${sb.strict ? " (strict)" : "; leaving it asks you"}`);
      const others = (Object.keys(MORE_AGENTS) as MoreAgent[]).filter(moreInstalled).map((a) => MORE_AGENTS[a].label);
      if (others.length && process.getuid?.() !== 0) {
        const t = testBox();
        if (t.works) ok(`So do commands from ${others.join(", ")}, in Urd's own`);
        else bad(`Urd's own sandbox, for ${others.join(", ")}, doesn't hold here: ${t.why}`);
      }
    }
  } else if (hs.installed) warn("The sandbox is off, so a program that does something its command doesn't show can change any of your files. Turn it on with: sudo urd sandbox on");
  const cs = cursorHookStatus();
  if (cs.installed) {
    if (cs.failsClosed) ok(`Cursor is connected and blocks actions if Urd is down (${cs.file})`);
    else bad(`Cursor is connected but would let actions through if Urd is down (${cs.file})`);
    if (!cs.managed) warn("Cursor's hooks are in your own ~/.cursor/hooks.json, which an agent could change. Production installs use the system-wide file.");
  } else if (fs.existsSync("/Applications/Cursor.app") || fs.existsSync(path.join(os.homedir(), ".cursor"))) {
    warn("Cursor is installed but not connected to Urd; run the install script again, or: urd install-hook --cursor");
  }
  if (hs.installed && hs.current === false) {
    bad(hs.managed
      ? `The hook is from an older Urd (Claude Code waits only ${hs.timeout ?? "?"}s for it). Update it by running the install script again, or: sudo urd install-hook --managed --command "${path.resolve(path.dirname(process.argv[1]!), "../..")}/bin/urd hook --socket ${ep.socket ?? "SOCKET"}"`
      : "The hook is from an older Urd; update it with: urd install-hook");
  }
  try {
    const st = (await request(ep, "GET", "/status", undefined, 2000)).json as {
      frozen?: boolean;
      phones?: unknown[];
      relay?: string | null;
      relayHealth?: { ok: boolean; downSince: number | null; error: string | null } | null;
      approvalWaitSeconds?: number;
      phonePush?: Array<{ id: string; name: string; push: boolean }> | null;
    };
    const hh = (await request(ep, "GET", "/health", undefined, 2000)).json as { fleet?: { org: string; controlUrl: string; ok: boolean; lastOk: number | null; error: string | null; revoked: boolean; recordAcked: number | null; recordSeq: number; recordError: string | null; companyPolicy?: { version: number; latest: number; error: string | null; approvals?: string; publishedBy?: string; publishedAt?: string } | null } | null };
    const f = hh.fleet;
    if (f) {
      if (f.revoked) bad(`${f.org} removed this machine from its control centre (${f.controlUrl}). Ask an admin, or leave with: sudo urd unenroll`);
      else if (f.ok) ok(`Joined to ${f.org}; last check-in with ${f.controlUrl} worked`);
      else if (f.error) bad(`Joined to ${f.org}, but checking in with ${f.controlUrl} failed: ${f.error}`);
      else ok(`Joined to ${f.org} (${f.controlUrl}); first check-in shortly`);
      if (f.recordError) bad(`Sending the record to ${f.org} failed: ${f.recordError}`);
      else if (f.recordAcked !== null && f.recordSeq - f.recordAcked > 1000) warn(`${f.recordSeq - f.recordAcked} record entries are still to be sent to ${f.org}; they go in batches`);
      else if (f.recordAcked !== null) ok(`${f.org} has this machine's record up to entry ${f.recordAcked} of ${f.recordSeq}`);
      const cp = f.companyPolicy;
      if (cp?.error) bad(`${f.org}'s company policy: ${cp.error}${cp.version ? ` (still applying v${cp.version})` : ""}`);
      else if (cp?.version) ok(`${f.org}'s company policy v${cp.version} applied${cp.publishedBy ? `, published by ${cp.publishedBy}` : ""}; your own policy can add to it, not loosen it`);
      if (cp?.approvals === "approvers") ok(`Actions that need a yes go to ${f.org}'s approvers in its control centre, not to you or your phone`);
    }
    const co = (st as unknown as { company?: { name: string; stops: Array<{ label: string; by: string; note?: string }>; missing: Array<{ say: string; fix: string }>; blocking: boolean; cook: boolean | number; shadow: boolean } | null }).company;
    for (const x of co?.stops ?? []) warn(`${co!.name} has stopped ${x.label} (${x.by}${x.note ? `: "${x.note}"` : ""}). Only ${co!.name} can lift this`);
    for (const m of co?.missing ?? []) (co!.blocking ? bad : warn)(`${co!.name} requires ${m.say}${co!.blocking ? ", and agents don't run here until it is" : ""}. Run: ${m.fix}`);
    if (co && (co.cook !== true || !co.shadow)) ok(`${co.name}'s rules: Let it cook ${co.cook === false ? "is off" : co.cook === true ? "is allowed" : `lasts at most ${co.cook} hours`}${co.shadow ? "" : ", shadow mode is off"}`);
    if (st.frozen) warn("All agents are stopped (frozen). Resume with: sudo urd resume");
    if (st.phones?.length) ok(`${st.phones.length} phone(s) paired through ${st.relay}; Urd waits ${st.approvalWaitSeconds ?? 120}s for an answer`);
    for (const p of (st.phones ?? []) as Array<{ id?: string; name: string; paired?: string; signed?: boolean; signsText?: boolean }>) {
      if (p.signed) ok(`${p.name}: every Approve is signed with its fingerprint key${p.signsText ? ", over the exact text it showed," : ""} and checked here`);
      else {
        const twin = (st.phones as Array<{ name: string; signed?: boolean }>).some((x) => x.signed && x.name === p.name);
        const when = p.paired ? `, paired ${p.paired.slice(0, 10)}` : "";
        warn(twin
          ? `${p.name}${when}: an earlier pairing that can still approve, without a fingerprint signature. If it's the phone you paired again, remove it: sudo urd unpair ${p.id ?? ""}`
          : `${p.name}${when}: its answers aren't fingerprint-signed, so a changed relay could answer for it. Pair it again (sudo urd pair) to turn that on. (The fingerprint switch in the phone app only checks on the phone)`);
      }
    }
    if ((st.phones ?? []).length === 1) warn("Only one phone is paired. If you lose it, you can still use sudo urd resume, but pairing a second device keeps approvals working");
    for (const p of st.phonePush ?? []) {
      if (p.push) ok(`${p.name} can get notifications (test with: urd notify --test)`);
      else bad(`${p.name} can't get notifications, so approvals won't make it buzz. Open the Urd page on it and tap "Turn on notifications"`);
    }
    if (st.relay) {
      let reached = st.relayHealth?.ok !== false;
      let why = st.relayHealth?.error ?? "";
      try {
        const r = await fetch(new URL("/health", st.relay), { signal: AbortSignal.timeout(5000) });
        reached = r.ok;
        if (!r.ok) why = `it answered ${r.status}`;
      } catch (e) {
        reached = false;
        why = (e as Error).message;
      }
      if (reached) ok(`The relay answers (${st.relay})`);
      else bad(`The relay isn't answering (${st.relay}: ${why}). While it's down, approvals can't reach your phone and are denied. If it's on a Fly.io trial, the trial stops it every few minutes`);
    }
    else if (st.phones) warn("No phone paired, so approvals only appear in the terminal. Pair one with: sudo urd pair --relay URL");
  } catch {
    // reported above
  }
  if (hs.installed && !hs.managed) {
    warn("The hook is in your own settings file, which a script run by an agent could change. Production installs use managed settings.");
  }

  try {
    const st = fs.statSync(urdHome());
    if (typeof process.getuid === "function" && st.uid === process.getuid()) {
      warn(`Development mode: ${urdHome()} belongs to you, so an agent running as you could change it.`);
      warn("For real protection, install Urd as its own system user: see scripts/install-macos.sh");
    } else {
      ok(`${urdHome()} belongs to a separate user, out of the agent's reach`);
    }
  } catch {
    warn(`${urdHome()} does not exist yet; run: urd init`);
  }

  // Files locked with sudo urd lock: still locked?
  for (const x of lockStatus(path.join(path.dirname(policyPath()), "locks.json"))) {
    if (x.missing) warn(`${x.path} was locked, but it's gone`);
    else if (!x.holds) bad(`${x.path} was locked, but the lock has been removed. Lock it again: sudo urd lock ${x.path}`);
  }
  const locks = lockStatus(path.join(path.dirname(policyPath()), "locks.json")).filter((x) => x.holds).length;
  if (locks) ok(`${locks} secrets file(s) locked against changes and deletion`);

  // Root can switch Urd off. If sudo needs no password, any agent can get root without asking you
  // (Urd still asks about each sudo command an agent runs through a hook or Urd's shell).
  if (process.getuid?.() !== 0) {
    try {
      const out = execFileSync("sudo", ["-n", "-l"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      if (/NOPASSWD:\s*ALL/.test(out)) bad("sudo works without a password for you, so a program could get root (and switch Urd off) without you. Remove NOPASSWD from your sudoers file");
      else if (/NOPASSWD/.test(out)) warn("Some commands run with sudo without a password; check they can't be used to get a root shell (sudo -n -l)");
    } catch {
      ok("sudo needs your password");
    }
  }

  // Agents with no hooks: Urd can't see what they do unless they run through its shell.
  let runsNow: number[] = [];
  try {
    const r = await request(ep, "GET", "/status", undefined, 2000);
    runsNow = ((r.json as { runs?: Array<{ pid: number }> }).runs ?? []).map((x) => x.pid);
  } catch {
    // reported above
  }
  const ag = antigravityHookStatus();
  if (ag.installed && ag.enabled) ok(`Antigravity is connected through its hooks (${ag.file})`);
  else if (ag.outdated) bad(`Urd's Antigravity hook in ${ag.file} is in a format Antigravity ignores; run the install script again, or: urd install-hook --antigravity`);
  else if (ag.installed) bad(`Urd's Antigravity hook is switched off in ${ag.file}; run: urd install-hook --antigravity`);
  const more = (Object.keys(MORE_AGENTS) as MoreAgent[]).filter(moreInstalled).map((a) => MORE_AGENTS[a].label);
  if (more.length) ok(`Connected through system settings that agents can't change: ${more.join(", ")}`);
  const unchecked = findUnconnected(listProcesses(), new Set(runsNow)).filter((u) => !(u.agent === "antigravity" && ag.installed && ag.enabled) && !(isMoreAgent(u.agent) && moreInstalled(u.agent)));
  for (const r of agentsAsRoot(listProcesses())) bad(`${r.label} is running as root (pid ${r.pid}). With root, an agent can switch Urd off; start it as yourself, without sudo`);
  if (!unchecked.length) ok("No agent is running without Urd checking it");
  for (const u of unchecked) warn(`${u.label} is running, and Urd isn't checking it. Quit it and start it with: ${runHint(u)}`);

  console.log(problems === 0 ? "\nAll checks passed." : `\n${problems} problem(s) found.`);
  return problems === 0 ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (e) => {
    console.error(`urd: ${(e as Error).message}`);
    process.exitCode = 1;
  },
);

// ---------------------------------------------------------------------------
// urd pair / unpair
// ---------------------------------------------------------------------------

/** Files Urd's daemon reads must belong to Urd's user, even when root wrote them. */
function handOver(dir: string, files: string[]): void {
  if (process.getuid?.() !== 0) return;
  const st = fs.statSync(dir);
  for (const f of files) if (fs.existsSync(f)) fs.chownSync(f, st.uid, st.gid);
}

function needsWriteAccess(dir: string, what: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    console.error(`${what} needs sudo, so an agent running as you can't do it. Run: sudo urd ${what === "Pairing" ? "pair" : "unpair"}`);
    return false;
  }
}

async function pairCommand(args: string[]): Promise<number> {
  const dir = urdHome();
  if (!needsWriteAccess(dir, "Pairing")) return 1;
  const existing = readRelayConfig(dir);
  const relay = (flag(args, "--relay") ?? process.env.URD_RELAY ?? existing?.relay)?.replace(/\/+$/, "");
  if (!relay) {
    console.error("Usage: sudo urd pair --relay https://your-relay.example\nThe relay forwards encrypted messages between this computer and your phone.");
    return 2;
  }
  if (!/^https:\/\//.test(relay) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(relay)) {
    console.error("The relay must use https:// (phones only allow notifications from secure sites).");
    return 2;
  }
  const key = await loadE2EKey(dir, true);
  if (!key) throw new Error(`Couldn't read ${e2eKeyPath(dir)}`);

  let cfg = existing && existing.relay === relay ? existing : null;
  if (!cfg) {
    const r = await relayFetch(relay, null, "POST", "/v1/devices", { pubkey: key.pub, name: os.hostname().slice(0, 60) });
    cfg = { relay, deviceId: String(r.deviceId), deviceToken: String(r.deviceToken), phones: [] };
    writeRelayConfig(dir, cfg);
    handOver(dir, [relayConfigPath(dir), e2eKeyPath(dir)]);
    if (existing) console.log(`Switched to a new relay; phones paired through ${existing.relay} were removed.`);
  }

  const p = await relayFetch(relay, cfg.deviceToken, "POST", "/v1/device/pairings", {});
  const url = String(p.url);
  console.log("Scan this with your phone's camera, or open the link on your phone:\n");
  console.log(await QRCode.toString(url, { type: "terminal", small: true }));
  console.log(`  ${url}\n`);
  console.log("Waiting for your phone (the code works for 10 minutes)...");

  type Joined = { phoneId: string; phonePubkey: string; phoneName: string; phoneFp?: unknown };
  const waitForPhone = async (): Promise<Joined | null> => {
    const deadline = Date.now() + 10 * 60_000 + 5000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const st = await relayFetch(relay, cfg.deviceToken, "GET", `/v1/device/pairings/${String(p.code)}`);
      if (st.status === "expired") return null;
      if (st.status === "joined") return st as unknown as Joined;
    }
    return null;
  };
  const joined = await waitForPhone();
  if (!joined) {
    console.error("The pairing code expired. Run urd pair again.");
    return 1;
  }

  const fp = parseFingerprintKey(joined.phoneFp);
  const code = await verificationCode(key.pub, joined.phonePubkey, fp?.key ?? "");
  console.log(`\nA phone joined ("${joined.phoneName}"). Your phone should show this code:\n\n      ${code}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Does your phone show the same code? [y/N] ")).trim().toLowerCase();
  rl.close();
  if (answer !== "y" && answer !== "yes") {
    console.log("Not paired. If the codes differed, someone may have tried to get in between; the phone was not trusted.");
    return 1;
  }
  // Each pairing is a new entry. Pairing the same phone again would leave its old one trusted, and
  // unsigned if that's what you're fixing.
  const older = (readRelayConfig(dir) ?? cfg).phones.filter((x) => x.id !== joined.phoneId && x.name === (joined.phoneName || "Phone"));
  let replace = false;
  if (older.length) {
    replace = await confirm(`\n${older.length === 1 ? "An earlier pairing" : `${older.length} earlier pairings`} of "${older[0]!.name}" (${older.map((x) => x.paired.slice(0, 10)).join(", ")}) can still approve. Is this the same phone? Yes removes the earlier one. [y/N] `);
    if (!replace) console.log("Kept. If you don't use it any more, remove it: sudo urd unpair");
  }
  const fresh = readRelayConfig(dir) ?? cfg;
  fresh.phones = [
    ...fresh.phones.filter((x) => x.id !== joined.phoneId && !(replace && older.some((o) => o.id === x.id))),
    { id: joined.phoneId, pubkey: joined.phonePubkey, name: joined.phoneName || "Phone", paired: new Date().toISOString(), ...(fp ? { fp } : {}) },
  ];
  writeRelayConfig(dir, fresh);
  handOver(dir, [relayConfigPath(dir)]);
  console.log(`Paired. On your phone, tap "They match", then turn on notifications.`);
  console.log(fp
    ? "Every Approve from this phone needs your fingerprint or face, and Urd checks the signature here."
    : "This phone paired without a fingerprint key, so its answers aren't fingerprint-signed. The phone's screen said why.");
  console.log("Approvals go to your phone when you're away (see: urd status).");
  return 0;
}

/** Show a desktop notification. Text goes in as arguments, never into a script. */
function desktopNotify(title: string, subtitle: string, text: string): boolean {
  if (process.platform === "darwin") {
    const r = spawnSync("osascript", [
      "-e", "on run argv",
      "-e", 'display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv) sound name "Glass"',
      "-e", "end run",
      title, subtitle, text,
    ], { stdio: "ignore", timeout: 10_000 });
    return r.status === 0;
  }
  const r = spawnSync("notify-send", ["--app-name=Urd", "--urgency=critical", title, subtitle ? `${subtitle}\n${text}` : text], { stdio: "ignore", timeout: 10_000 });
  return r.status === 0;
}

/**
 * Desktop notifications for things that need you: an agent waiting for your approval, and alerts.
 * Runs in your login session (the installer starts it), since the daemon's own user can't show any.
 */
/** The title, subtitle and text a desktop notification shows for a notice. */
function noticeWords(n: { kind: string; where?: string; agent: string; project: string; text: string }): [string, string, string] | null {
  const who = n.agent ? `${agentLabel(n.agent)}${n.project ? ` in ${n.project}` : ""}` : "";
  if (n.kind === "approval") return [n.where === "phone" ? "Urd: approve on your phone" : n.where === "company" ? "Urd: waiting for your company's approvers" : "Urd: an agent needs your approval", who, n.text];
  if (n.kind === "alert") return ["Urd alert", who, n.text];
  if (n.kind === "test") return ["Urd", "Test", n.text];
  return null;
}

/** Every so often the daemon asks the notifier, which runs as you, to compare Claude Code's session files with the record. */
async function checkSessions(ep: Endpoint, r: unknown): Promise<void> {
  if (!(r as { checkSessions?: boolean }).checkSessions) return;
  try {
    // Not the last minute: a call just made may still be on its way into the record.
    const calls = localCalls(24).calls.filter((c) => Date.now() - Date.parse(c.at) > 60_000);
    await request(ep, "POST", "/unseen", JSON.stringify({ calls, alert: true }), 20_000);
  } catch {
    // never gets in the way of notifications
  }
}

/** You chose "Stop, and end what's running" on your phone. Urd runs as its own user, so this does it, as you. */
const endWhatsAsked = async (r: unknown): Promise<void> => {
  const ones = (r as { end?: One[] }).end;
  if (Array.isArray(ones) && ones.length) await endAll(ones.slice(0, 2000));
};
interface Ended { found: number; ones?: One[]; error?: string }
/** After a stop: end what was already running, if asked, and say what still is. */
async function sayRunning(ep: ReturnType<typeof endpointFrom>, ended?: Ended): Promise<void> {
  if (ended?.ones?.length) await endAll(ended.ones);
  const left = ((await request(ep, "GET", "/running", undefined, 10_000)).json as { running?: Array<{ explain: string; agent: string; project: string }> }).running ?? [];
  if (ended?.found) console.log(left.length ? `Ended ${Math.max(0, ended.found - left.length)} of ${ended.found} commands that were running.` : `Ended ${ended.found === 1 ? "the command that was" : `${ended.found} commands that were`} running. Work it was in the middle of may be half done.`);
  else if (ended) console.log("Nothing they had started was still running.");
  if (!left.length) return;
  console.log(`Still running, because ${left.length === 1 ? "it had" : "they had"} already started:`);
  for (const x of left) console.log(`  ${x.explain} (${agentLabel(x.agent)} in ${x.project})`);
  if (!ended) console.log("End what's running too: urd freeze --end, or urd stop … --end");
}

async function notifyCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  // For the Mac notifier app: wait a little for new notices and print them, one per line, for it to
  // show. The first line is the newest notice's number, to pass back as --after next time.
  if (args.includes("--once")) {
    const after = Number(args[args.indexOf("--after") + 1] ?? -1);
    if (!Number.isFinite(after) || after < 0) {
      console.log(((await request(ep, "GET", "/notices", undefined, 5000)).json as { last: number }).last);
      return 0;
    }
    const r = (await request(ep, "GET", `/notices?after=${after}&wait=15`, undefined, 25_000)).json as { notices: Array<{ id: number; kind: string; where?: string; agent: string; project: string; text: string }>; last: number };
    await endWhatsAsked(r);
    await checkSessions(ep, r);
    const lines = [String(r.last < after ? 0 : Math.max(after, r.last))];
    const clean = (t: string) => t.replace(/[\t\r\n]+/g, " ").slice(0, 300);
    for (const n of r.notices) {
      const w = noticeWords(n);
      if (w) lines.push(w.map(clean).join("\t"));
    }
    console.log(lines.join("\n"));
    return 0;
  }
  if (args.includes("--test")) {
    const r = (await request(ep, "POST", "/notices/test", "{}", 20_000)).json as { phone: { phones: number; sent: number } | { error: string } | null; notifier?: number | null };
    if (process.platform === "darwin") {
      // The notifier app shows it, as "Urd Notifications", the way real ones arrive.
      const seen = r.notifier && Date.now() - r.notifier < 60_000;
      console.log(seen ? "Sent a test notification to this computer. It comes from \"Urd Notifications\"." : "Urd's notifier app isn't running, so nothing will show on this computer. Run the install script again.");
      if (seen) console.log("Nothing showed? Open System Settings → Notifications → Urd Notifications and turn on Allow notifications. Also check Focus (Do Not Disturb) is off.");
    } else {
      const shown = desktopNotify("Urd", "Test", "Notifications from Urd reach this computer.");
      console.log(shown ? "Sent a test notification to this computer." : "Couldn't show a notification on this computer.");
    }
    if (!r.phone) console.log("No phone is paired.");
    else if ("error" in r.phone) console.log(`Couldn't send a test to your phone: ${r.phone.error}`);
    else if (r.phone.sent === r.phone.phones) console.log(`Sent a test notification to ${r.phone.sent} phone(s). If it doesn't arrive, check the phone's notification settings for your browser.`);
    else console.log(`Sent to ${r.phone.sent} of ${r.phone.phones} phone(s). On the others, open the Urd page and tap "Turn on notifications".`);
    return 0;
  }
  let after: number | null = null;
  let quietUntil = 0;
  let failures = 0;
  for (;;) {
    try {
      if (after === null) {
        after = ((await request(ep, "GET", "/notices", undefined, 5000)).json as { last: number }).last;
        continue;
      }
      const r = (await request(ep, "GET", `/notices?after=${after}&wait=25`, undefined, 40_000)).json as {
        notices: Array<{ id: number; kind: string; where?: string; agent: string; project: string; text: string; seq?: number }>;
        last: number;
      };
      // A restarted daemon counts from 1 again.
      if (r.last < after) after = 0;
      await endWhatsAsked(r);
      await checkSessions(ep, r);
      failures = 0;
      for (const n of r.notices) {
        after = Math.max(after, n.id);
        const w = noticeWords(n);
        if (w) desktopNotify(...w);
      }
      failures = 0;
    } catch {
      // The daemon is restarting or not running: try again shortly. If it stays down for
      // a minute (not just an update restarting it), say so, once every half hour.
      failures++;
      if (failures >= 12 && Date.now() > quietUntil) {
        desktopNotify("Urd isn't answering", "", "Agents' calls are blocked until it's back. Run urd doctor to see why.");
        quietUntil = Date.now() + 30 * 60_000;
      }
      after = null;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/** Join this machine to a company's control centre: sudo urd enroll URL TOKEN */
async function enrollCommand(args: string[]): Promise<number> {
  const [url, token] = args.filter((a) => !a.startsWith("--"));
  if (!url || !token) {
    console.error("Usage: sudo urd enroll <control centre address> <token>. Get the whole command from your company's control centre, under Add a machine.");
    return 1;
  }
  const dir = urdHome();
  // Joining a company changes who manages this machine's Urd: only root, never an agent.
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    console.error("Joining a company needs sudo, so an agent running as you can't do it. Run: sudo urd enroll …");
    return 1;
  }
  const already = readFleet(dir);
  if (already) {
    console.error(`This machine is already joined to ${already.org.name} (${already.controlUrl}). To move it, first run: sudo urd unenroll`);
    return 1;
  }
  try {
    const cfg = await enroll(dir, url, token, VERSION);
    handOver(dir, [fleetPath(dir), machineKeyPath(dir)]);
    console.log(`Joined ${cfg.org.name}. This machine will check in with ${cfg.controlUrl} every ${cfg.heartbeatSeconds} seconds.`);
    console.log("Restart Urd to start: sudo launchctl kickstart -k system/dev.urd.daemon   (Linux: sudo systemctl restart urd)");
    return 0;
  } catch (e) {
    console.error(`Couldn't join: ${(e as Error).message}`);
    return 1;
  }
}

/** Leave the company: this machine stops checking in. Its record stays here. */
async function unenrollCommand(): Promise<number> {
  const dir = urdHome();
  const cfg = readFleet(dir);
  if (!cfg) return console.log("This machine isn't joined to a company."), 0;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    console.error("Leaving a company needs sudo. Run: sudo urd unenroll");
    return 1;
  }
  // Said by this machine, signed, while it still can: the company shouldn't have to notice it went quiet.
  const told = await new FleetLink(dir, cfg, VERSION).leave();
  fs.rmSync(fleetPath(dir), { force: true });
  fs.rmSync(machineKeyPath(dir), { force: true });
  fs.rmSync(companyStopsPath(dir), { force: true });
  console.log(`Left ${cfg.org.name}. ${told ? "Its admins have been told." : "Its control centre couldn't be reached to say so; it will show this machine as quiet."} Restart Urd for it to stop checking in: ${process.platform === "darwin" ? "sudo launchctl kickstart -k system/dev.urd.daemon" : "sudo systemctl restart urd"}`);
  return 0;
}

type WorkInfo = { work: Array<{ id: string; agent: string; project: string; cwd: string; until: number; push: boolean; approved: number; waiting: number }>; waiting: Array<{ seq: number; at: number; agent: string; project: string; explain: string; why: string; what: string; times: number; canApprove: boolean }>; recent: Array<{ agent: string; cwd: string; project: string; at: number }> };

/** Let an agent work in a project for a stretch, without being asked: sudo urd cook 8 */
async function workCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  const words = args.filter((a) => !a.startsWith("--"));
  const when = (t: number) => new Date(t).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const info = (await request(ep, "GET", "/work", undefined, 5000)).json as WorkInfo;
  if (args.includes("--end")) {
    const r = (await request(ep, "POST", "/work/end", JSON.stringify({ id: words[0] ?? "all" }), 5000)).json as { ended: number };
    console.log(r.ended ? "Ended. Urd asks as usual again." : "Nothing to end.");
    return 0;
  }
  if (args.includes("--list") || (!words.length && info.work.length)) {
    if (!info.work.length) console.log("No agent is working without asking right now. Start with: sudo urd cook 8");
    for (const w of info.work) console.log(`${w.id}  ${agentLabel(w.agent)} in ${w.cwd}, until ${when(w.until)}${w.push ? ", may push to main" : ""}. ${w.approved} approved without asking, ${w.waiting} saved for you.`);
    if (info.work.length) console.log("\nEnd it: urd cook --end   What was saved for you: urd skipped");
    return 0;
  }
  // 8, 1.5 or morning (the next 8 o'clock).
  const word = words[0] ?? "8";
  let minutes = Math.round(Number(word.replace(/h(ours?)?$/i, "")) * 60);
  if (word === "morning") {
    const t = new Date();
    t.setHours(8, 0, 0, 0);
    if (t.getTime() - Date.now() < 30 * 60_000) t.setDate(t.getDate() + 1);
    minutes = Math.min(960, Math.round((t.getTime() - Date.now()) / 60_000));
  }
  if (!(minutes >= 30 && minutes <= 960)) return console.error("Say for how long: sudo urd cook 8 (half an hour to 16 hours), or: sudo urd cook morning"), 2;
  if (!info.recent.length) return console.error("No agent has done anything since Urd started, so there's no project to pick. Give the agent something to do, then run this again."), 1;
  let token: string;
  try {
    token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
  } catch {
    console.error(`This means Urd stops asking you for a while, so it needs root: sudo urd cook ${word}   (or use your phone)`);
    return 1;
  }
  let pick = info.recent[0]!;
  if (info.recent.length > 1) {
    info.recent.forEach((r, i) => console.log(`${i + 1}. ${agentLabel(r.agent)} in ${r.cwd}`));
    const n = Number((await ask(`Which one? [1] `)).trim() || "1");
    if (!info.recent[n - 1]) return console.log("Nothing changed."), 0;
    pick = info.recent[n - 1]!;
  }
  const push = args.includes("--push");
  console.log(`\nLet ${agentLabel(pick.agent)} cook in ${pick.cwd} until ${when(Date.now() + minutes * 60_000)} without asking you?`);
  console.log(`Goes ahead: deleting files inside the project (Urd copies it first), running outside the sandbox, stopping Node.js programs${push ? ", pushing to main" : ""}.`);
  console.log(`Saved for you instead: passwords and keys, sending data out, publishing, admin access, wiping databases, force pushes${push ? "" : ", pushing to main (add --push to allow it)"}.`);
  if (!(await confirm("Let it cook? [y/N] "))) return console.log("Nothing changed."), 0;
  const r = (await request(ep, "POST", "/work/start", JSON.stringify({ token, agent: pick.agent, cwd: pick.cwd, minutes, push }), 5000)).json as { work?: { until: number }; error?: string };
  if (!r.work) return console.error(r.error ?? "Couldn't start it."), 1;
  console.log(`On until ${when(r.work.until)}. End it any time: urd cook --end`);
  return 0;
}

/** What was saved for you while an agent worked. */
async function skippedCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  const words = args.filter((a) => !a.startsWith("--"));
  if (words[0] === "clear") {
    const r = (await request(ep, "POST", "/work/dismiss", JSON.stringify({ id: words[1] ?? "all" }), 5000)).json as { dismissed: number };
    console.log(r.dismissed ? `Cleared ${r.dismissed}. They won't run, and stay in the record.` : "Nothing to clear.");
    return 0;
  }
  if (words[0] === "allow") {
    let token: string;
    try {
      token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
    } catch {
      console.error(`Approving needs root: sudo urd skipped allow ${words[1] ?? "NUMBER"}   (or use your phone)`);
      return 1;
    }
    const r = (await request(ep, "POST", "/work/allow", JSON.stringify({ token, seq: Number(String(words[1] ?? "").replace(/^#/, "")) }), 5000)).json as { approved?: { explain: string; hears?: boolean }; tool?: boolean; error?: string };
    if (!r.approved) return console.error(r.error ?? "Couldn't approve it."), 1;
    console.log(`Approved: ${r.approved.explain.replace(/\.$/, "")}. ${r.tool ? "Agents can use that tool from now on." : "It can run once in the next 2 hours."} ${r.approved.hears ? "Urd tells the agent." : "Tell the agent to try it again."}`);
    return 0;
  }
  const info = (await request(ep, "GET", "/work", undefined, 5000)).json as WorkInfo;
  if (!info.waiting.length) return console.log("Nothing is waiting for you."), 0;
  for (const s of info.waiting) {
    console.log(`#${s.seq}  ${s.explain}   (${agentLabel(s.agent)} in ${s.project}, ${new Date(s.at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}${s.times > 1 ? `, tried ${s.times} times` : ""})`);
    console.log(`      ${s.what.replace(/\s+/g, " ").slice(0, 160)}`);
    console.log(`      ${s.why}${s.canApprove ? "" : ". It has to be asked about when it happens"}`);
  }
  console.log("\nSay yes to one: sudo urd skipped allow NUMBER   Clear the list: urd skipped clear");
  return 0;
}

/** Trust an agent session for a while, so it stops asking about everyday risky actions. */
async function trustCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  const words = args.filter((a) => !a.startsWith("--"));
  const until = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (args.includes("--list") || args.includes("--end")) {
    if (args.includes("--end")) {
      const r = (await request(ep, "POST", "/trust/end", JSON.stringify({ id: words[0] ?? "all" }), 5000)).json as { ended: number };
      console.log(r.ended ? `Ended ${r.ended} trust${r.ended === 1 ? "" : "s"}. You'll get a summary of what was approved.` : "Nothing to end.");
      return 0;
    }
    const r = (await request(ep, "GET", "/trusts", undefined, 5000)).json as { trusts: Array<{ id: string; agent: string; project: string; until: number; used: number; limit: number; by: string }> };
    if (!r.trusts.length) return console.log("No session is trusted right now."), 0;
    for (const t of r.trusts) console.log(`${t.id}  ${agentLabel(t.agent)} in ${t.project}, until ${until(t.until)}, ${t.used} of ${t.limit} actions used (${t.by})`);
    console.log("\nEnd one: urd trust --end ID   (or all: urd trust --end)");
    return 0;
  }
  const minutes = Number(words[0] ?? 30);
  if (![15, 30, 60].includes(minutes)) return console.error("Trust lasts 15, 30 or 60 minutes: sudo urd trust 30"), 2;
  const seq = args.find((a) => a.startsWith("--entry="))?.slice(8);
  const c = (await request(ep, "POST", "/trust/start", JSON.stringify({ check: true, seq: seq ? Number(seq) : undefined }), 5000)).json as { candidate?: { agent: string; project: string; lastAsked: string; seq: number }; error?: string };
  if (!c.candidate) return console.error(c.error ?? "No session to trust."), 1;
  let token: string;
  try {
    token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
  } catch {
    console.error("Trusting a session means Urd stops asking about its actions, so it needs root: sudo urd trust " + minutes + "   (or use your phone)");
    return 1;
  }
  console.log(`Trust ${agentLabel(c.candidate.agent)} in ${c.candidate.project} for ${minutes} minutes?`);
  console.log(`It last asked about #${c.candidate.seq}: ${c.candidate.lastAsked}`);
  console.log("It covers this session only, up to 40 actions. Secrets, sending data out, publishing and admin access still ask.");
  if (!(await confirm("Trust it? [y/N] "))) return console.log("Nothing changed."), 0;
  const r = (await request(ep, "POST", "/trust/start", JSON.stringify({ token, minutes, seq: c.candidate.seq }), 5000)).json as { trust?: { id: string; until: number }; error?: string };
  if (!r.trust) return console.error(r.error ?? "Couldn't start it."), 1;
  console.log(`Trusted until ${until(r.trust.until)} (${r.trust.id}). End it any time: urd trust --end ${r.trust.id}`);
  return 0;
}

/** Shadow mode: start it, end it, see what it found, and apply what it suggests. */
async function shadowCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  const sub = args.find((a) => !a.startsWith("--")) ?? "report";
  const when = (t: number) => new Date(t).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  const token = (): string | null => {
    try {
      return fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
    } catch {
      return null;
    }
  };

  if (sub === "on") {
    const hours = Number(args.find((a) => a.startsWith("--hours="))?.slice(8) ?? SHADOW_DEFAULT_HOURS);
    const t = token();
    if (!t) return console.error("Shadow mode means Urd stops asking about everyday actions, so it needs root: sudo urd shadow on"), 1;
    if (!args.includes("--yes")) {
      console.log(`Shadow mode for ${hours} hours: everyday actions that would ask you (rm -rf in a project, git clean, find -delete,`);
      console.log("writing outside the project...) get no question from Urd; your agent's own prompts still apply. They're recorded and snapshotted, so urd undo still works.");
      console.log("Critical actions are still blocked. Secrets, sending data out, publishing, admin rights, pushes to protected");
      console.log("branches, force pushes, wiping databases and cloud deletes still ask, every time.");
      console.log("When it ends, Urd suggests policy changes based on what it saw.");
      if (!(await confirm("Turn it on? [y/N] "))) return console.log("Nothing changed."), 0;
    }
    const r = (await request(ep, "POST", "/shadow/start", JSON.stringify({ token: t, hours }), 5000)).json as { shadow?: { until: number }; error?: string };
    if (!r.shadow) return console.error(r.error ?? "Couldn't turn it on."), 1;
    console.log(`Shadow mode is on until ${when(r.shadow.until)}. See what it's found any time: urd shadow   End it early: urd shadow off`);
    return 0;
  }

  if (sub === "off") {
    const r = (await request(ep, "POST", "/shadow/end", "{}", 5000)).json as { ended: boolean; report: ShadowReport };
    if (!r.ended) return console.log("Shadow mode isn't on."), 0;
    console.log("Shadow mode is off: Urd asks as usual again.\n");
    printShadowReport(r.report);
    return 0;
  }

  const r = (await request(ep, "GET", "/shadow", undefined, 5000)).json as ShadowReport;
  if (sub === "report" || sub === "status") {
    if (!r.state) return console.log("Shadow mode hasn't been used yet. Start it with: sudo urd shadow on"), 0;
    console.log(r.on ? `Shadow mode is on until ${when(r.state.until)}.\n` : `Shadow mode ended ${when(r.state.ended?.at ?? r.state.until)} (${r.state.ended?.why ?? "time's up"}).\n`);
    printShadowReport(r);
    return 0;
  }

  if (sub === "apply") {
    if (!r.suggestions.length) return console.log("Nothing to apply: shadow mode didn't suggest any changes."), 0;
    const file = policyPath();
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      text = DEFAULT_POLICY_YAML;
    }
    const next = applySuggestions(text, r.suggestions);
    try {
      parsePolicy(next, file);
    } catch (e) {
      return console.error(`The new policy didn't check out, so nothing changed: ${(e as Error).message}`), 1;
    }
    console.log(`These checks will record and snapshot instead of asking (in ${file}):`);
    for (const s of r.suggestions) console.log(`  ${s.rule}: ${s.from} -> ${s.to}   (${s.why})`);
    if (!args.includes("--yes") && !(await confirm("Apply? [y/N] "))) return console.log("Nothing changed."), 0;
    try {
      if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.before-shadow`);
      fs.writeFileSync(file, next);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "EACCES" || err.code === "EPERM") return console.error("The policy belongs to root: sudo urd shadow apply"), 1;
      throw e;
    }
    console.log(`Applied. The old policy is kept at ${file}.before-shadow. Urd uses the new one from the next action.`);
    return 0;
  }

  console.error("Usage: urd shadow [on [--hours=48] | off | report | apply]");
  return 2;
}

function printShadowReport(r: ShadowReport): void {
  const s = r.state!;
  const blocked = Object.values(s.blocked).reduce((a, b) => a + b, 0);
  const asked = Object.values(s.asked).reduce((a, b) => a + b, 0);
  console.log(`Checked ${s.checked} action${s.checked === 1 ? "" : "s"}. ${r.wouldHaveAsked} would have asked you and were let through; ${asked} still asked; ${blocked} were blocked.`);
  const quiet = Object.entries(s.quiet).sort((a, b) => b[1].count - a[1].count);
  if (quiet.length) {
    console.log("\nLet through (would have asked):");
    for (const [rule, t] of quiet) console.log(`  ${String(t.count).padStart(4)}  ${rule}   e.g. #${t.examples[0]?.seq}: ${t.examples[0]?.explain ?? ""}`);
  }
  const still = Object.entries(s.asked).sort((a, b) => b[1] - a[1]);
  if (still.length) {
    console.log("\nStill asked (never quietened):");
    for (const [rule, n] of still) console.log(`  ${String(n).padStart(4)}  ${rule}`);
  }
  if (r.suggestions.length) {
    console.log("\nSuggested: record and snapshot these instead of asking (you can still undo them):");
    for (const x of r.suggestions) console.log(`  ${x.rule}: ${x.from} -> ${x.to}   (${x.why})`);
    console.log("\nApply with: sudo urd shadow apply");
  } else if (r.wouldHaveAsked) {
    console.log("\nNo changes suggested yet: nothing came up often enough (5 times, in 2 or more sessions).");
  }
  if (r.keep.length) console.log(`Kept as questions, because they're rare: ${r.keep.map((k) => k.rule).join(", ")}`);
}

const confirm = async (question: string): Promise<boolean> => process.stdin.isTTY === true && /^y(es)?$/i.test(await ask(question));

async function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  process.stdout.write(question);
  return new Promise((resolve) => {
    process.stdin.setEncoding("utf8");
    process.stdin.once("data", (d) => {
      process.stdin.pause();
      resolve(String(d).trim());
    });
    process.stdin.resume(); // a second question: the first one left input paused
  });
}

/** What a file change changed, as a coloured diff. */
async function diffCommand(args: string[]): Promise<number> {
  const seq = Number(args.find((a) => /^#?\d+$/.test(a))?.replace("#", ""));
  if (!seq) return console.error("Usage: urd diff ENTRY   (the entry number, from urd log or the dashboard)"), 2;
  const r = await request(endpointFrom(args), "GET", `/diff?seq=${seq}`, undefined, 5000);
  const j = r.json as { diff?: { file: string; summary: string; lines: string[]; more: number; hidden?: string; note?: string }; error?: string };
  if (!j.diff) return console.error(j.error ?? "No changes for that entry."), 1;
  const tty = process.stdout.isTTY;
  const paint = (code: string, t: string) => (tty ? `\x1b[${code}m${t}\x1b[0m` : t);
  console.log(paint("1", `${j.diff.file}`) + `  ${j.diff.summary}`);
  if (j.diff.hidden) return console.log(j.diff.hidden), 0;
  if (j.diff.note) console.log(paint("2", j.diff.note));
  for (const l of j.diff.lines) {
    if (l === "@") console.log(paint("36", "…"));
    else if (l[0] === "+") console.log(paint("32", l));
    else if (l[0] === "-") console.log(paint("31", l));
    else console.log(l);
  }
  if (j.diff.more) console.log(paint("2", `…and ${j.diff.more} more lines`));
  return 0;
}

/** What the lookout can't see, and what to do about it. */
function lookoutFiles(f: { on: boolean; why?: string }): string {
  if (f.on) return "It can see which programs open your decoys and keys.";
  if (f.why === "permission")
    return `It can't see who opens your decoys and keys yet: macOS needs your permission for that.
  1. Open System Settings, Privacy & Security, Full Disk Access.
  2. Press +, then Cmd+Shift+G, and paste: ${lookoutNode()}
  3. Turn it on in the list. The lookout notices within a minute.`;
  if (f.why === "missing") return process.platform === "linux" ? "It can't see who opens your decoys and keys: install fatrace (sudo apt install fatrace), and it starts by itself." : "It can't see who opens your decoys and keys: that needs macOS 13 or later.";
  return "It can't see who opens your decoys and keys right now. It tries again every half minute.";
}

/** The lookout: watches for agents Urd doesn't know, with administrator rights. Off until you turn it on. */
async function lookoutCommand(args: string[]): Promise<number> {
  const want = args[0] && !args[0].startsWith("-") ? args[0] : "status";
  const root = process.getuid?.() === 0;
  const usage = "Usage: urd lookout\n       sudo urd lookout on\n       sudo urd lookout off\n       sudo urd lookout stop ID      close a program it found\n       sudo urd lookout allow ID     you know it: no more alerts\n       sudo urd lookout forget ID    alert about it again";
  if (want !== "status" && !root) {
    console.error(["on", "off", "stop", "allow", "forget"].includes(want) ? `That needs root, so an agent can't: sudo urd lookout ${args.join(" ")}` : usage);
    return ["on", "off", "stop", "allow", "forget"].includes(want) ? 1 : 2;
  }
  const status = async () => ((await request(endpointFrom(args), "GET", "/status", undefined, 3000)).json as { lookout?: LookoutStatus }).lookout;
  if (want === "on") {
    const socket = process.env.URD_SOCKET;
    if (!socket || !fs.existsSync(path.join(lookoutLib, "node"))) {
      console.error("The lookout works with an installed Urd. Install it first: see docs/quick-start.md");
      return 1;
    }
    const update = args.includes("--update");
    try {
      turnLookoutOn({ lib: lookoutLib, node: lookoutNode(), socket, home: sudoUserHome(), urdUid: fs.statSync(path.dirname(socket)).uid, log: "/var/log/urd-lookout.log" });
    } catch (e) {
      console.error(`Couldn't start the lookout: ${(e as Error).message}`);
      return 1;
    }
    if (update) return 0;
    await noteToDaemon(args, "The lookout turned on with sudo urd lookout on", { lookout: "on" });
    let st: LookoutStatus | undefined;
    for (let i = 0; i < 12 && !(st?.on && (st.files.on || st.files.why !== "stopped")); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      st = await status().catch(() => undefined);
    }
    if (!st?.on) {
      console.error("The lookout was installed but hasn't reported yet. Look at: /var/log/urd-lookout.log");
      return 1;
    }
    console.log(`The lookout is on. It's a small separate program with administrator rights, and it:
  tells you when a program talks to an AI service and runs commands, and isn't an agent Urd checks
  tells you when a program opens a decoy, or opens your keys without being one that normally does
  closes a program when you say so, from your phone with your fingerprint, or with sudo

It notices things just after they happen; it can't prevent them. It never closes anything by itself.
${lookoutFiles(st.files)}

Turn it off with: sudo urd lookout off`);
    return 0;
  }
  if (want === "off") {
    const was = turnLookoutOff();
    if (was) await noteToDaemon(args, "The lookout turned off with sudo urd lookout off", { lookout: "off" });
    console.log(was ? `The lookout is off and removed.${process.platform === "darwin" ? " If you gave it Full Disk Access, you can remove \"node\" from that list in System Settings too." : ""}` : "It wasn't on.");
    return 0;
  }
  if (want === "stop" || want === "allow" || want === "forget") {
    const id = args[1];
    if (!id) {
      console.error(usage);
      return 2;
    }
    const token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
    const r = await request(endpointFrom(args), "POST", `/lookout/${want}`, JSON.stringify({ id, token }), 5000);
    const j = r.json as { error?: string; name?: string; removed?: number };
    if (r.status !== 200) {
      console.error(j.error ?? "Urd didn't answer");
      return 1;
    }
    console.log(want === "stop" ? `Stopping ${j.name}. The result is in the record: urd log` : want === "allow" ? `${j.name} won't raise this alert again.` : j.removed ? "Removed. It will raise an alert again." : "Nothing with that ID.");
    return 0;
  }
  if (want !== "status") {
    console.error(usage);
    return 2;
  }
  const st = await status().catch(() => undefined);
  if (!st?.on) {
    console.log(lookoutInstalled() ? "The lookout is turned on, but isn't answering. Start it again with: sudo urd lookout on" : "The lookout is off, so nothing watches for agents that aren't connected to Urd. Turn it on with: sudo urd lookout on");
    return lookoutInstalled() ? 1 : 0;
  }
  console.log(`The lookout is on.\n${lookoutFiles(st.files)}`);
  console.log(st.programs.length ? "\nPrograms it found:" : "\nIt hasn't found any unknown agents.");
  for (const p of st.programs) console.log(`  ${p.name}: ${p.what}${p.startedBy ? `. Started by ${p.startedBy}` : ""}\n    ${p.stoppable ? `close it: sudo urd lookout stop ${p.run}    ` : ""}it's fine: sudo urd lookout allow ${p.key}`);
  if (st.fine.length) console.log("\nYou said these are fine:");
  for (const f of st.fine) console.log(`  ${f.name}    alert me again: sudo urd lookout forget ${f.key}`);
  return 0;
}

/** Saved searches that alert you: urd watch add .env project:shop-api */
async function watchCommand(args: string[]): Promise<number> {
  const ep = endpointFrom(args);
  // Words, without --port/--socket and their values, wherever they are.
  const words = args.filter((a, i) => !a.startsWith("--") && !["--port", "--socket"].includes(args[i - 1] ?? ""));
  const sub = words[0];
  const rest = words.slice(1).join(" ").trim();
  if (sub === "add") {
    if (!rest) return console.error("What to watch for? For example: urd watch add .env project:shop-api"), 1;
    const r = await request(ep, "POST", "/watches/add", JSON.stringify({ query: rest }), 5000);
    const j = r.json as { watch?: { id: string; label: string }; error?: string };
    if (!j.watch) return console.error(j.error ?? "Couldn't save it."), 1;
    console.log(`Saved (${j.watch.id}). You'll get an alert on your phone and this computer whenever an agent does this: ${j.watch.label}`);
    return 0;
  }
  if (sub === "remove") {
    // Switching an alert off loosens things, so it needs root, like resuming agents.
    let token: string;
    try {
      token = fs.readFileSync(controlTokenPath(urdHome()), "utf8").trim();
    } catch {
      console.error(`Removing a saved search switches an alert off, so it needs root: sudo urd watch remove ${rest || "ID"}   (or remove it from your phone)`);
      return 1;
    }
    if (!rest) return console.error("Which one? See their IDs with: urd watch"), 1;
    const r = (await request(ep, "POST", "/watches/remove", JSON.stringify({ id: rest, token }), 5000)).json as { removed?: number; error?: string };
    if (r.error) return console.error(r.error), 1;
    console.log(r.removed ? `Removed ${r.removed} saved search(es).` : `No saved search has the ID ${rest}.`);
    return 0;
  }
  const r = (await request(ep, "GET", "/watches", undefined, 5000)).json as { watches: Array<{ id: string; query: string; label: string; created: string }> };
  if (!r.watches.length) {
    console.log("No saved searches. Add one to get an alert whenever an agent does something, for example:");
    console.log("  urd watch add .env project:shop-api");
    console.log("  urd watch add deleted agent:cursor");
    return 0;
  }
  for (const w of r.watches) console.log(`${w.id}  ${w.label}   (${w.query})`);
  console.log("\nAdd: urd watch add WORDS   Remove: sudo urd watch remove ID");
  return 0;
}

/** Search the record in everyday words: urd search deleted agent:cursor 7d */
async function searchCommand(args: string[]): Promise<number> {
  const q = args.filter((a, i) => !a.startsWith("--") && !["--port", "--socket", "-n"].includes(args[i - 1] ?? "") && a !== "-n").join(" ").trim();
  if (!q) {
    console.log('Search the record: urd search WORDS   for example:  urd search deleted 7d   urd search agent:cursor blocked .env');
    console.log("Filters: agent:NAME project:FOLDER blocked asked high today yesterday 7d. Everyday words work too: deleted, secrets, root, pushed.");
    return 0;
  }
  if (args.includes("--csv")) {
    // Every match (up to 10,000), for a spreadsheet: urd search blocked 30d --csv > report.csv
    const x = (await request(endpointFrom(args), "GET", `/export?${new URLSearchParams({ q, ...(args.includes("--notes") ? { notes: "1" } : {}) })}`, undefined, 60_000)).json as {
      entries: Array<Record<string, unknown>>;
      truncated: boolean;
    };
    const cols = ["seq", "ts", "agent", "project", "folder", "session", "tool", "what", "explain", "tier", "decision", "rules", "from", "hash"];
    const cell = (v: unknown) => {
      const t = v === null || v === undefined ? "" : String(v);
      const safe = /^[=+\-@\t\r]/.test(t) ? "'" + t : t;
      return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    process.stdout.write([cols.join(","), ...x.entries.map((e) => cols.map((c) => cell(e[c])).join(","))].join("\r\n") + "\r\n");
    if (x.truncated) console.error("Only the newest 10,000 entries were exported.");
    return 0;
  }
  const n = Math.min(Math.max(Number(flag(args, "-n") ?? 30) || 30, 1), 200);
  const p = new URLSearchParams({ q, limit: String(n) });
  if (args.includes("--notes")) p.set("notes", "1");
  const r = (await request(endpointFrom(args), "GET", `/page?${p}`, undefined, 15_000)).json as {
    entries: Array<LedgerEntry & { explain: string | null }>;
    understood?: string[];
    indexing?: boolean;
  };
  console.log(`Searching for ${r.understood?.length ? r.understood.join(" · ") : `"${q}"`}${r.indexing ? " (older entries are still being indexed)" : ""}\n`);
  if (!r.entries.length) {
    console.log("Nothing found.");
    return 0;
  }
  for (const e of r.entries) {
    const input = JSON.parse(e.input) as Record<string, unknown>;
    const what = (input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.url ?? "") as string;
    const label = DECISION_LABEL[e.decision] ?? e.decision;
    const where = e.cwd ? ` in ${path.basename(e.cwd)}` : "";
    console.log(`#${e.seq} ${new Date(e.ts).toLocaleString()}  ${agentLabel(e.agent)}${where}  ${label}  ${e.tool} ${String(what).slice(0, 100)}`);
    if (e.explain) console.log(`      ${e.explain}`);
  }
  if (r.entries.length === n) console.log(`\nShowing the newest ${n}. More: -n ${Math.min(n * 4, 200)}`);
  return 0;
}

/** Read the decision log: who was slow or denied, and why. */
async function decisionsCommand(args: string[]): Promise<number> {
  let file = flag(args, "--file");
  if (!file) {
    try {
      file = ((await request(endpointFrom(args), "GET", "/health", undefined, 2000)).json as { decisionLog?: string }).decisionLog;
    } catch {
      // daemon not answering
    }
  }
  file ??= path.join(urdHome(), "decisions.jsonl");
  const files = [`${file}.1`, file].filter((f) => fs.existsSync(f));
  if (!files.length) {
    console.log(`No decisions logged yet (${file}).`);
    return 0;
  }
  let lines: string[];
  try {
    lines = files.flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean));
  } catch (e) {
    console.error(`Can't read ${file}: ${(e as Error).message}. It belongs to Urd's own user; try: sudo urd decisions`);
    return 1;
  }
  type D = { at: string; seq: number; agent: string; project: string; tool: string; tier: string; decision: string; by: string; rules: string[]; checkMs: number | null; totalMs: number; problem?: string };
  let ds = lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as D];
    } catch {
      return [];
    }
  });
  if (args.includes("--slow")) ds = ds.filter((d) => (d.checkMs ?? 0) >= 500 || (d.by !== "phone" && d.totalMs >= 1000));
  if (args.includes("--denied")) ds = ds.filter((d) => d.decision === "deny");
  if (args.includes("--problems")) ds = ds.filter((d) => d.problem);
  const agentFilter = flag(args, "--agent");
  if (agentFilter) ds = ds.filter((d) => d.agent === agentFilter);
  const n = Number(flag(args, "-n") ?? 30);
  ds = ds.slice(-Math.max(1, n));
  if (!ds.length) {
    console.log("Nothing matches.");
    return 0;
  }
  if (args.includes("--json")) {
    for (const d of ds) console.log(JSON.stringify(d));
    return 0;
  }
  for (const d of ds) {
    const when = new Date(d.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const timing = `check ${d.checkMs ?? "-"} ms, answered in ${d.totalMs} ms`;
    const why = d.rules.length ? ` [${d.rules.join(", ")}]` : "";
    console.log(`#${d.seq}  ${when}  ${d.agent} in ${d.project}: ${d.tool} → ${d.decision} (${d.tier}, by ${d.by})${why}  ${timing}${d.problem ? `  PROBLEM: ${d.problem}` : ""}`);
  }
  return 0;
}

async function approvalWaitCommand(args: string[]): Promise<number> {
  const dir = urdHome();
  const cfg = readRelayConfig(dir);
  const value = args.find((a) => !a.startsWith("--"));
  if (value === undefined) {
    console.log(`Urd waits ${cfg?.approvalWaitSeconds ?? 120} seconds for an answer from your phone.`);
    console.log(`Change it with: sudo urd approval-wait <seconds>   (${APPROVAL_WAIT_MIN} to ${APPROVAL_WAIT_MAX})`);
    return 0;
  }
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < APPROVAL_WAIT_MIN || seconds > APPROVAL_WAIT_MAX) {
    console.error(`Give a whole number of seconds from ${APPROVAL_WAIT_MIN} to ${APPROVAL_WAIT_MAX}. Claude Code waits 180 seconds for Urd, so Urd answers before that.`);
    return 1;
  }
  if (!cfg) {
    console.error("No phone is paired yet. Pair one first: sudo urd pair --relay URL");
    return 1;
  }
  if (!needsWriteAccess(dir, "Changing the approval wait")) return 1;
  writeRelayConfig(dir, { ...cfg, approvalWaitSeconds: seconds });
  handOver(dir, [relayConfigPath(dir)]);
  console.log(`Urd now waits ${seconds} seconds for your phone before denying.`);
  return 0;
}

async function unpairCommand(args: string[]): Promise<number> {
  const dir = urdHome();
  if (!needsWriteAccess(dir, "Unpairing")) return 1;
  const cfg = readRelayConfig(dir);
  if (!cfg || cfg.phones.length === 0) {
    console.log("No phone is paired.");
    return 0;
  }
  const which = args.find((a) => !a.startsWith("--"));
  const keep = args.includes("--all") ? [] : cfg.phones.filter((p) => which !== undefined && p.id !== which && p.name !== which);
  if (!args.includes("--all") && which === undefined) {
    console.log("Paired phones:");
    for (const p of cfg.phones) console.log(`  ${p.id}  ${p.name}  (paired ${p.paired})`);
    console.log("Remove one with: sudo urd unpair <id>   or all with: sudo urd unpair --all");
    return 0;
  }
  const removed = cfg.phones.length - keep.length;
  writeRelayConfig(dir, { ...cfg, phones: keep });
  handOver(dir, [relayConfigPath(dir)]);
  console.log(removed ? `Removed ${removed} phone(s). They can no longer approve or stop agents.` : `No phone matches "${which}".`);
  return 0;
}

// ---------------------------------------------------------------------------
// urd restore-record / rotate-keys
// ---------------------------------------------------------------------------

function rootOnly(what: string, cmd: string): boolean {
  try {
    fs.accessSync(urdHome(), fs.constants.W_OK);
    return true;
  } catch {
    console.error(`${what} needs sudo, so an agent running as you can't do it. Run: sudo urd ${cmd}`);
    return false;
  }
}

async function restoreRecordCommand(args: string[]): Promise<number> {
  const dir = urdHome();
  if (!rootOnly("Restoring the record", "restore-record")) return 1;
  const copies = listBackups(dir);
  const which = args.find((a) => !a.startsWith("--"));
  if (!copies.length) {
    console.log("Urd has no copies of its record yet. It makes the first a minute after it starts, then one a day.");
    return which ? 1 : 0;
  }
  if (!which) {
    console.log("Urd's checked copies of its record (newest last):");
    for (const c of copies) console.log(`  ${c.name}  ${new Date(c.at).toLocaleString()}  ${c.entries} entries`);
    console.log("\nIf the record is damaged (urd verify says so), bring back a copy with: sudo urd restore-record latest   (or a name above)");
    return 0;
  }
  const pick = which === "latest" ? copies.at(-1)! : copies.find((c) => c.name === which || c.name === `${which}.db`);
  if (!pick) {
    console.error(`No copy named "${which}". See them with: sudo urd restore-record`);
    return 1;
  }
  const check = checkCopy(pick.file, dir, path.join(dir, "backups"));
  if (!check.ok) {
    console.error(`That copy doesn't check out (${check.problems[0]}), so it wasn't restored. Try an earlier one.`);
    return 1;
  }
  const svc = urdService();
  if (!svc && !args.includes("--stopped")) {
    console.error("Urd isn't running as an installed service here. Stop it yourself, then run this again with --stopped.");
    return 1;
  }
  console.log(`This brings back the copy from ${new Date(pick.at).toLocaleString()} (${pick.entries} entries).`);
  console.log("Urd stops for a few seconds (agents are blocked meanwhile). The current record is set aside, not deleted.");
  if (!args.includes("--yes") && !(await confirm("Go ahead? [y/N] "))) {
    console.log("Nothing changed.");
    return 1;
  }
  if (svc) {
    try {
      await stopUrdService(svc);
    } catch (e) {
      await startUrdService(svc).catch(() => {});
      throw e;
    }
  }
  const live = ledgerPath();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let setAside: string | null = null;
  let setAsideEntries: number | null = null;
  try {
    if (fs.existsSync(live)) {
      setAside = path.join(path.dirname(live), `record-set-aside-${stamp}.db`);
      for (const ext of ["", "-wal", "-shm"]) if (fs.existsSync(live + ext)) fs.renameSync(live + ext, setAside + ext);
      try {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(setAside, { readOnly: true });
        setAsideEntries = Number((db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }).n);
        db.close();
      } catch {
        setAsideEntries = null; // too damaged to count
      }
    }
    fs.copyFileSync(pick.file, live);
    fs.chmodSync(live, 0o600);
    const note: RestoredNote = { at: new Date().toISOString(), from: pick.at, entries: pick.entries, setAside, setAsideEntries };
    fs.writeFileSync(restoredMark(dir), JSON.stringify(note) + "\n", { mode: 0o600 });
    handOver(dir, [live, restoredMark(dir), ...(setAside ? [setAside, setAside + "-wal", setAside + "-shm"] : [])]);
  } finally {
    if (svc) await startUrdService(svc);
  }
  console.log(`Restored. Urd's record now has the ${pick.entries} entries from that copy${setAside ? `; the record as it was is in ${setAside}` : ""}.`);
  console.log("The restore is written in the record and sent to your phone. urd verify will show the gap against the last fingerprint on your relay.");
  return 0;
}

async function rotateKeysCommand(args: string[]): Promise<number> {
  const record = args.includes("--record") || args.includes("--all");
  const phone = args.includes("--phone") || args.includes("--all");
  if (!record && !phone) {
    console.log("Usage: sudo urd rotate-keys --record   replace the key that signs Urd's record");
    console.log("       sudo urd rotate-keys --phone    replace this computer's phone-link key (unpairs your phones)");
    console.log("       sudo urd rotate-keys --all");
    return 2;
  }
  const dir = urdHome();
  if (!rootOnly("Replacing Urd's keys", `rotate-keys ${record && phone ? "--all" : record ? "--record" : "--phone"}`)) return 1;
  if (record) {
    // The daemon holds the record key, so it makes the new one.
    const token = fs.readFileSync(controlTokenPath(dir), "utf8").trim();
    const r = await request(endpointFrom(args), "POST", "/keys/rotate", JSON.stringify({ token }), 10_000);
    if (r.status !== 200) throw new Error((r.json as { error?: string }).error ?? `Urd answered ${r.status}`);
    const j = r.json as { from: string; to: string; upToSeq: number };
    console.log(`The record is now signed with a new key (${j.from} → ${j.to}). Entries up to #${j.upToSeq} keep their old signatures, and urd verify still checks them.`);
  }
  if (phone) {
    const cfg = readRelayConfig(dir);
    if (phone && cfg && cfg.phones.length && !args.includes("--yes") && !(await confirm(`This unpairs ${cfg.phones.length} phone(s); you pair again after. Go ahead? [y/N] `))) {
      console.log("Phone key not changed.");
      return record ? 0 : 1;
    }
    fs.rmSync(relayConfigPath(dir), { force: true });
    fs.rmSync(e2eKeyPath(dir), { force: true });
    console.log("This computer's phone-link key and its relay login are gone, and your phones are unpaired.");
    console.log(`Pair again (a new key is made then): sudo urd pair${cfg ? ` --relay ${cfg.relay}` : ""}`);
  }
  return 0;
}

interface TreeView {
  agent: string;
  session: string;
  label: string;
  firstSeen: number;
  stopped: boolean;
  children: TreeView[];
}
