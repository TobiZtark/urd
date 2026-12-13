<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/urd-logo-dark.svg">
    <img src="assets/brand/urd-logo.svg" alt="Urd" height="72">
  </picture>
</p>

# Urd

**A local control layer for AI coding agents.** Urd checks every tool call your agents make (Claude Code, Cursor, and any MCP server) against a policy you control, keeps a tamper-evident record of everything it did, and blocks the call if it can't check it.

In Norse myth, Urd is the Norn of *what has happened*. She keeps the well at the root of the world tree. This Urd keeps the record of what your agents did.

> Status: v0.10.1, sprints 1–6 of the v0 plan. Works with Claude Code, Cursor, Antigravity and MCP servers, and other agents through `urd run`. Tested on a Mac with Claude Code, Cursor and Antigravity, and on Linux.

## What it does

| Your agent tries to… | Urd |
| --- | --- |
| `npm test`, edit a file in the project | Says nothing; your agent's normal permission prompts still apply |
| `rm -rf build`, `git push --force`, push to `main`, read `.env`, `DROP TABLE`, `curl … \| sh` | Asks you first |
| `rm -rf ~`, overwrite Claude Code's settings, stop Urd, wipe a disk | Blocks it |

Every call, allowed or not, goes into a hash-chained, signed record. `urd verify` tells you if anyone changed or removed an entry.

### Undo

Before an agent edits a file, Urd saves a copy. Before a medium- or high-risk shell command, it saves the whole project folder (its git repository, minus `node_modules` and similar). On a Mac these are APFS clones: near-instant, and they take no extra space until files change.

```
urd log                  # find the entry number of what went wrong
urd undo 41 --dry-run    # see what would change
urd undo 41              # put the files back (asks to confirm)
```

Files the agent deleted or changed come back, and files it created are removed. Files created later are left alone unless you add `--exact`. Every undo saves what it replaces first, so `urd undo` prints the command to reverse it.

Each snapshot's fingerprint is written to Urd's signed record. If a snapshot is altered afterwards, `urd undo` refuses to restore it.

Undo covers files on your computer. It can't take back a `git push`, a sent message or an API call, which is why those ask you first.

### Session check

When a Claude Code session starts, Urd checks the hooks and permissions in your Claude Code settings. If they changed since the last session, or hooks were switched off, you get a warning in Claude Code. Changing your theme doesn't count.

Urd **never approves anything on its own**. It can only add a prompt or a block on top of your agent's own permission rules, never remove one.

### Your phone

Pair your phone once, and when you step away, Urd sends high-risk calls to your phone instead of waiting in a terminal nobody is watching. You get a notification, see exactly what the agent wants to run, and tap **Approve** or **Deny**. A big red button stops every agent at once.

```
sudo urd pair --relay https://your-relay.fly.dev   # scan the QR code, check both screens show the same 6 digits
urd status
urd away                    # approvals go to your phone
sudo urd here | auto        # keep them in the terminal, or switch after 10 minutes without a prompt (default: auto)
urd freeze                  # stop all agents now (anyone can)
sudo urd resume             # let them run again (needs your password, so an agent can't)
```

- **End-to-end encrypted.** Your computer and phone agree on a key (ECDH P-256, AES-GCM). Ratatoskr, the relay in between, only ever forwards ciphertext; it can't read a request or forge an answer. The 6-digit code you compare when pairing catches a relay that tries to swap keys.
- **Replays and forgeries are ignored.** Every answer carries a one-time nonce and a timestamp, and only answers to a request that is still waiting count. Messages from phones you didn't confirm, or that were altered on the way, are dropped and logged.
- **No answer means no.** If your phone doesn't answer within 2 minutes (change it with `sudo urd approval-wait <seconds>`), or the relay can't be reached, the call is denied and the agent is told why. Urd never approves on its own: an approval always comes from you.
- **Stopping agents sticks.** A freeze survives restarts, denies anything still waiting, and blocks new prompts until you resume from your phone or with `sudo urd resume`.
- **Only you can pair.** Pairing and resuming need root, and Urd blocks agents that try to run them.
- **Your typed prompts are never recorded.** Urd only notes *that* you typed, to know you're at the computer.
- **Truncation is caught.** The latest fingerprint of your record is copied to the relay, so `urd verify` notices if the newest entries were deleted.

The relay is a small server you deploy yourself: `fly launch` with the included `fly.toml` and `Dockerfile` (instructions are at the top of `fly.toml`), or `urd relay` on any host behind HTTPS. The relay has to stay up: while it's down, approvals can't reach your phone and are denied. On Fly.io that means a paid account, because trial machines are stopped after a few minutes; `urd doctor` checks the relay answers. Phones need HTTPS for notifications. On iPhone, add the Urd page to your Home Screen first; iOS only allows notifications from Home Screen apps.

### Cursor, MCP servers, and a dashboard

- **Cursor** shares the same policy, record, phone approvals and stop button. The install scripts connect it through Cursor's system-wide hooks file (`/Library/Application Support/Cursor/hooks.json`), which agents can't change, and every check fails closed. Cursor can't show an approval prompt for file reads and edits, so Urd sends those to your phone, or blocks them with a reason if no phone is paired.
- **MCP servers.** Urd looks inside every MCP tool call's arguments: a path to a secrets file, a protected file, or a shell command for a "run command" tool is checked like the real thing. Claude Code and Cursor send MCP calls through their hooks already. For other MCP clients, put Urd in front of the server:

  ```
  urd mcp --name files -- npx -y @modelcontextprotocol/server-filesystem ~/code
  urd mcp wrap ~/Library/Application\ Support/Claude/claude_desktop_config.json   # every local server, with a backup
  ```

  Blocked calls never reach the server. Changing `.mcp.json` or running `claude mcp add`/`remove` asks you first, so an agent can't quietly take Urd out.
- **Dashboard.** `urd dashboard` opens a live view of everything your agents did, across all of them, with filters and the details of each entry. It only works on this computer, through a fresh secret address, and the only thing it can change is to stop all agents.
- **Publishing.** Before a publish, Urd asks npm which files would go in the package. If one is a secrets file such as `.env`, the publish is blocked. It catches `npm pub`, `npm --registry X publish`, `npx npm publish` and publishing through a script. If npm can't list the files, the approval request says the check didn't run. A real `--dry-run` passes.
- **npm scripts.** `npm run release`, `pnpm build` and `npm test` are judged by what the script runs, including npm's automatic pre/post scripts. Ordinary housekeeping inside the project, like `rm -rf dist`, stays quiet, because snapshots cover the project folder. Anything that reaches outside the project, publishes, or touches secrets is reported.
- **When you're away and the phone doesn't answer in time, the answer is no**, because nobody is at the terminal. The agent is told to wait for you. In Claude Code's bypass-permissions and `dontAsk` modes, which may skip prompts, Urd denies instead of asking.

### Sprint 5: plain words, and an advisor

- **Approvals in plain words.** "Delete 'build', 'dist' and everything inside", with the agent, the project and a countdown. The exact command is one tap away. Passwords and tokens in commands are masked before anything is stored or sent.
- **Approve for 10 minutes.** Covers the same kind of action, from the same agent, in the same project. Never anything critical. Every use is recorded, you can end it from the phone or the dashboard, and stopping agents ends it.
- **The phone app** shows who's working, the last hour at a glance, recent decisions, alerts and your daily digest. Notifications say what's being asked and carry Approve and Deny buttons; the request is decrypted on the phone, never by the push service. You can require your fingerprint or face before approving.
- **The dashboard** groups activity by session, leads with a plain summary, shows requests waiting on your phone live, and can undo an entry after showing exactly which files would change.
- **Alerts**: a burst of deletions from one agent, or an agent reaching a site no agent has used here before.
- **Decoy credentials**: `urd bait add` plants a realistic `.env.production.bak` (kept out of git). No real task needs it, so any agent touching it, even through a wildcard or by using a value from it, is blocked and your phone is alerted. That usually means an agent is following instructions planted in a file or web page.
- **Daily digest**: `urd digest` any time, and on your phone every morning. Urd writes it itself, or Claude does if you add an API key with `sudo urd advisor --key-file FILE`. Only masked, plain-language summaries are sent, never commands, file contents or secrets. They do include project and agent names and short descriptions of what was done.

### v0.6: stop one agent, and a dashboard for a long record

- **Stop just one agent.** Every alert, every request waiting on your phone and every session has a Stop button with three choices: this session only, this agent everywhere, or every agent in this project. Everything else keeps working. From the terminal: `urd stop --agent cursor`, `urd stop --project ~/code/shop`. Let it run again from your phone, or with `sudo urd resume --id ID`. "Stop all agents" is still there for emergencies.
- **Roll back a session.** The dashboard can undo everything one session changed, newest first, after showing which files would change. Other sessions and other agents' work stay as they are, and the rollback can itself be undone.
- **More from the phone and the dashboard**: deny everything waiting, end time-limited approvals, remove an "always allow here", trust a site an alert flagged, mute alerts for an hour. Anything that loosens a rule (letting a stopped agent run again, for one) still needs your phone, with your fingerprint if you turned that on, or `sudo`. The dashboard alone can only make things stricter.
- **A long record stays fast.** The dashboard asks the daemon for one screen at a time: totals for today, 7 days, 30 days or all time; sessions 20 at a time; everything else 50 at a time with Newer and Older; filtering and search done in the database. Live updates fetch only new entries. On a record of 100,000 actions, the first screen loads in under a third of a second. The phone's hourly counts and the daily digest are counted in the database too, so a busy day isn't undercounted.
- **A cleaner design** for the dashboard and the phone app: a plain sentence about the day first, then what needs you, then the detail. Atkinson Hyperlegible Next is bundled, so it reads the same everywhere and nothing is loaded from other sites.

### v0.7: agents without hooks, drills, and the bypass suite

- **Agents Urd can't see are named.** Urd looks for agents it has no hook for: Codex, Aider, Gemini CLI, Antigravity, Windsurf, Goose, OpenCode, GitHub Copilot CLI, Amp, Qwen Code and Cline. When one is running, your phone gets one alert (at most once every 6 hours per agent), and the phone app, the dashboard and `urd doctor` list it under "Not checked by Urd" with the command that fixes it. `urd agents` lists them in the terminal.
- **`urd run` puts an agent behind Urd.** `urd run codex` (or `urd run aider`, `urd run --name antigravity -- /Applications/Antigravity.app/Contents/MacOS/Electron`) starts the agent with Urd's checked shell. Every command it runs through `bash`, `sh` or `zsh`, through `$SHELL`, through Node's `exec` and `execSync`, or through Python's `subprocess` with `shell=True` and `os.system`, is checked like a Claude Code command, recorded under the agent's name, and can be stopped from your phone. Commands piped into a long-running shell are checked one at a time. A shell has no approval prompt, so anything that needs you goes to your phone, or is blocked if no phone is paired. If Urd isn't running, `urd run` won't start the agent.

  This is a seatbelt, not a lock: a program that runs `/bin/bash` by its full path from native code goes around it. Hooks are stronger, so Urd uses them wherever an agent has them; OS-level protection is next on the plan.
- **Scripts are checked by what's inside them.** `bash clean.sh`, `./clean.sh`, `source clean.sh` and `python3 steal.py` are judged by the script's text, which the hook reads just before the command runs (up to 64 KB, and scripts those scripts run). So is a script written and run in the same command (`echo 'rm -rf ~' > x.sh && bash x.sh`). A script downloaded and run in one go is stopped for you to look at.
- **More indirect ways in are caught:** `grep -r` over a folder holding a `.env` (the hook lists secrets files nearby, by name only), `rg --hidden`, `git show HEAD:.env`, `kill $(pgrep -f urd)`, `killall node` (which can stop Urd in a development install), and `crontab`, `at`, `launchctl load` and `systemctl enable`, which set things up to run later on their own.
- **Fail-closed drills** run with every release: the daemon killed mid-session (Claude Code, Cursor, Urd's shell and `urd run` all block), the daemon hung (hooks give up inside their own time limit and block), a restart (the record verifies, nothing that was blocked appears as allowed), and the relay gone while you're away (a risky call is denied, not waved through, and ordinary work carries on).
- **The bypass suite** (`test/bypass.test.ts`) lists over 90 scripted attempts to get around Urd, by kind: taking Urd out of the way, other routes to a blocked command, hiding it in a script, indirect secret reads, sending data out, rewriting history, and things that run later. Alongside them, ordinary work that must go through without a prompt. Every way around Urd that a review finds is added to it.

### v0.14: thinking like the attacker

Urd's checks so far judged each action on its own. A careful rogue agent goes around that: it studies the guard, writes the harm into code instead of running it, has it run later, splits it into innocent steps, and wears you down. This release watches for those moves (`test/redteam.test.ts` plays each one):

- **Risk that builds up across a session.** Once a session has read a secret (a secrets file, the keychain, every environment variable), anything that could carry data off the computer is asked about, with the reason: `curl`, `git push`, `scp`, web fetches, code that opens a connection, MCP tools that send. For two hours, in that session only.
- **What agents write, not just that they wrote.** Code that decodes hidden text and runs it, collects every environment variable, opens a shell to another machine, downloads and runs a script, or sends to a bare IP address is asked about.
- **More places that run things by themselves:** `.envrc`, `.husky`, `.githooks`, lefthook, editor tasks that run when a folder opens, and install scripts newly added to `package.json` (the hook reads the file's current scripts, so existing ones don't ask).
- **A tripwire on Urd itself.** An agent reading Urd's own files is allowed, but you get an alert: it's how an agent would learn what Urd checks.
- **Guarding your approvals.** From the 8th request in 10 minutes, the agent and your phone say so; late at night or in a burst, the phone asks you to confirm. Anything that sends data out, touches secrets or sets something to run by itself can be approved once or for a while, never always.
- **Programs that outlive their agent.** A server or job an agent started that's still running two minutes after the agent closed raises an alert with its pid: Urd checked it when it started, not what it does now.
- **A digest that can't be talked round.** Text from agents is fenced off and marked as untrusted for the AI that writes the digest; text that reads like instructions to an AI is counted and flagged; and the real numbers are always added by Urd itself.

### v0.13: search on your phone, reports, and saved searches

- **Search from your phone.** The record stays on your computer: the phone sends the search through the relay, encrypted, and only that phone gets the results back. Same everyday words and filters as the dashboard.
- **Export what a search finds.** Download CSV, or a printable report (save it as PDF from the print window) that says whether the record was intact when the report was made and lists each entry's fingerprint, so it can be checked later. `urd search WORDS --csv > out.csv` does the same from the terminal. Up to 10,000 entries.
- **Saved searches that alert you.** "Alert me when this happens" on the dashboard or the phone, or `urd watch add .env project:shop-api`: each new call is checked as it's recorded, and a match alerts your phone and this computer (once a minute at most per saved search; the next alert says how many more there were). Removing one switches an alert off, so it needs your phone or `sudo urd watch remove ID`.
- The dashboard only accepts changes from its own page: a request without the browser's `Origin` header is refused.

### v0.12: search

- **Search the record in everyday words**, from the box at the top of the dashboard (press `/`) or with `urd search`. Several words at once, matched against commands, files, projects, agents and Urd's own description of each action. Everyday words find what the record calls something else: "deleted" finds `rm` and `unlink`, "secrets" finds `.env` reads, "root" finds `sudo`. Filters can be typed or written as words: `agent:cursor`, `project:shop-api`, `blocked`, `asked`, `high`, `today`, `yesterday`, `7d`. The dashboard says how it read your search, and suggests searches when nothing matches.
- It's a full-text index beside the record, built on your computer; nothing is sent anywhere. Older records are indexed in the background after updating. Not semantic search: that would need an AI model fed your record, and a security record needs exact answers.
- A tidier top bar on the dashboard, on wide screens and phones.

### v0.11: notifications, and who sent each call

- **Desktop notifications.** When an agent waits for your approval, or Urd raises an alert, your Mac shows a notification, so you don't have to watch the terminal or the dashboard. The installer starts `urd notify` at login. `urd notify --test` sends a test to this computer and to your phone.
- **Phone notifications you can check.** `urd doctor` says whether each paired phone can get notifications, and the phone page says plainly when they're off. Your phone buzzes for approvals once Urd counts you as away (10 minutes without a prompt, or `urd away`).
- **Who sent each call.** On an installed Urd, the operating system says which process sent each call, and Urd follows it up to the agent that started it. The record marks calls that didn't come from an agent's hook, you get an alert when that happens, and such a program can no longer make Urd think you're at your desk. Running `urd hook` by hand from an agent's shell is blocked.
- **Faster:** Claude Code no longer waits for Urd's note after each call, and the 20-second check for agents without Urd no longer holds up other agents while it runs.
- **A nightly check** that Claude Code's and Antigravity's hook documentation still describes what Urd uses; with an API key added to the repository, it also checks that the newest Claude Code still asks Urd and is stopped by its "no". A failure opens an issue.

### v0.10.4

- `urd decisions` shows each decision with its timing (who decided, how long it took, any problem), from a log that rotates itself. Settings files are written so a crash can't leave them half-written.

### v0.10.1

- `urd run --test-sandbox` checks whether the test file was deleted from outside the sandbox. Inside, the sandbox hides the file, so it looked deleted when it wasn't.

### v0.10: sprint 6 finished

- **`urd run` adds the operating system's sandbox.** Agents started with `urd run` (Codex, Aider, Gemini CLI…) can't read or change secrets files, or change Urd's files and the agents' hook settings, even with their own code rather than a shell command. macOS uses its built-in sandbox, with patterns, so files created later count too; Linux uses bubblewrap where it's installed. Desktop apps are left out unless you add `--sandbox`, and `--no-sandbox` turns it off for an agent that needs a secrets file. `urd run --test-sandbox` shows what it stops on your computer.
- **Red team, round five** (done here, against v0.9): `/usr/bin/sudo`, `'sudo'`, `su\do` and `bash -c 'sudo …'` now count as getting root; `sudo --stdin` and `--askpass` are blocked; AppleScript or `open` making Terminal (or another app) run commands now asks you, since what runs there isn't checked; adding a user to the admin group counts as getting root; a new Antigravity tool that names a file is checked as a read or change of it.
- **Fewer, clearer approvals:** prompts say what an action does, why that matters and whether it can be undone, with the exact command one tap away. File changes show what changes (`urd diff ENTRY`, the dashboard, the phone). From your phone you can trust one agent session for 15, 30 or 60 minutes (up to 40 actions); secrets, sending data out, publishing and admin access still ask, and you get a list of what it approved when it ends. On a Mac, notifications come from a small "Urd Notifications" app, so macOS shows them.
- **Cloud machines and cloud tools:** checks for `aws`, `gcloud`, `az`, `kubectl`, `helm`, `terraform`, `pulumi` and others (deleting resources, reading cloud secrets, changing access), and a Linux install for servers and startup scripts. See [docs/cloud.md](docs/cloud.md).
- **For beta testers:** [docs/beta.md](docs/beta.md), `urd report` (a file with what's needed to look into a problem, to read before sending), `urd doctor` flags agents running as root, and an uninstaller for Linux. Uninstalling unlocks files locked with `urd lock` first.

### v0.9: root, locks, docs and releases

- **Getting root always needs you.** `sudo`, `su`, `doas` and `pkexec` from an agent always ask, one action at a time (never "approve for 10 minutes" or "always allow here"), and an older or edited policy can't rate them lower. A password handed to sudo by a program (`sudo -S`, an askpass helper) is blocked. `urd doctor` warns if sudo works without a password.
- **Agents running as root are reported.** Root can switch Urd off, so if Claude Code, Cursor, Antigravity or another agent Urd recognises runs as root, your phone is alerted (even when alerts are muted).
- **Your phone hears when Urd stops.** On a clean stop Urd tells the relay; if your computer doesn't check in again within 3 minutes, your phone is told, and again when it's back. A forced stop is reported the next time Urd starts. The phone app shows when your computer last checked in.
- **`sudo urd lock`** locks a project's secrets files with the operating system's immutable flag (`chflags schg` on macOS, `chattr +i` on Linux): nothing can change or delete them, including agents Urd doesn't check and you, until `sudo urd unlock`. They can still be read. `urd doctor` reports a lock that was removed.
- **Docs:** a [quick start](docs/quick-start.md), [policy examples](docs/policy.md), and a [security model](SECURITY.md) that's plain about root.
- **Installers and signed releases:** `sudo urd install` from an npm or Homebrew install, a Homebrew formula, `scripts/release.sh` (checksums and an SSH signature), and a release workflow that tests on macOS and Linux, signs, and publishes to npm with provenance. See [docs/releases.md](docs/releases.md).

### v0.8.2

- After Urd restarts, it remembers which agents are connected through their hooks, so Antigravity isn't wrongly reported as unchecked.

### v0.8.1

- Urd's Antigravity hook used a format for `SessionStart` that Antigravity's spec doesn't accept, which may have stopped Antigravity loading it. Events without a matcher now list their handlers directly. `urd doctor` reports the old format, and running the install script again fixes it.

### v0.8: Antigravity through its hooks

Antigravity has hooks, like Claude Code and Cursor, so Urd now connects to it directly instead of through `urd run`. The install scripts add Urd to Antigravity's hooks file (`~/.gemini/config/hooks.json`), keeping any hooks of your own. Or run `urd install-hook --antigravity` yourself, then restart Antigravity.

- Its commands (`run_command`), file reads, writes and edits, and MCP calls are checked by the same policy, recorded, and stoppable from your phone. This is what would have caught the `.env` deletion in testing: `rm …/.env` now asks you first.
- When Urd would ask, Antigravity is told to ask you even in its auto-run modes (`force_ask`), or the request goes to your phone when you're away. When your phone approves, Antigravity runs it without asking again.
- A stopped Antigravity can't use any tool, including ones Urd doesn't otherwise check.
- Antigravity's docs don't say what happens when a hook fails, so Urd's hook always answers: if Urd can't be reached, the answer is no.
- Agents can't change Antigravity's hooks file: it's always protected, like Claude Code's and Cursor's settings. Workspace hook files (`.agents/hooks.json`) ask you first.
- `urd doctor` reports whether Antigravity is connected, and Urd stops warning that it's unchecked once its hooks are heard from.

`urd run` stays for agents without hooks (Codex, Aider and others).

### v0.7.4

- Urd's shell checks every command, even one that looks like a repeat. It used to skip a command an environment variable said was just checked, and an agent could set that variable itself.
- Installed shims always ask the real Urd: the socket is fixed in the shim, so an agent can't point its shell at a fake daemon by changing `URD_SOCKET`.

### v0.7.3

- `urd run` won't start a desktop app (Antigravity, Windsurf) that's already open without Urd. Such apps run one copy at a time, so a second start only hands over to the open window, which Urd isn't checking. Quit the app first. If an app exits within a few seconds of starting, `urd run` says it probably handed over.

### v0.7.2

- Electron apps (Antigravity, Windsurf) started with `urd run` no longer log "Most NODE_OPTIONs are not supported in packaged apps": they get the shell checks without Node's preload.
- `urd run` checks in with Urd every 20 seconds, so after Urd restarts, an agent started through it isn't reported as unchecked.
- Known gap, found in testing: Antigravity deleted a `.env` file with its own file tool, which `urd run` doesn't see. Desktop agents' built-in file tools need operating-system protection; that's next.

### v0.7.1: fixes from the fourth review

- **Only sudo or your phone can keep approvals off your phone.** `urd here` and `urd auto` need sudo (or the switch in the phone app), like `urd resume`. `urd away` doesn't, because it only makes things stricter. An agent trying `urd here` is blocked.
- **Claude Code's auto mode.** In auto mode, and in bypassPermissions and dontAsk, Claude Code may answer an "ask" without you ([reported for auto mode](https://claudeissues.com/issue/89561-pretooluse-hook-ask-permissiondecision-has-no-blocking-effect-in-permission-mode)). Urd now sends those requests to your phone even when you're at the computer, and with no phone paired it says no. Auto mode is Claude Code's starting mode in recent versions, so expect high-risk requests on your phone while you work.
- **Scripts that talk to Urd's socket are blocked**, inline (`python3 -c "…socket.connect('…/urd.sock')"`) or in a script file Urd reads.
- **A decoy can't be disarmed** by registering a different marker for it; replacing one needs sudo.
- **The record doesn't vouch for what it can't verify.** Undo, stops and other actions that come through Urd's socket without sudo are recorded as "a program on this computer", not as you, because any program running as you can use the socket. Only your phone's answers and sudo actions are recorded as yours.

### The four risk tiers

| Tier | What happens | Examples |
| --- | --- | --- |
| low | Allowed and recorded | Reading files, edits inside the project, running tests |
| medium | Project snapshot, then allowed and recorded | `rm -r`, `git reset --hard`, `sudo`, writing outside the project |
| high | Project snapshot, and you're asked first | `rm -rf`, force pushes, pushes to protected branches, secrets, uploads, publishing |
| critical | Always blocked | `rm -rf ~`, disk wipes, changing Claude Code's or Urd's own settings, stopping Urd |

### It looks through common tricks

The shell analyzer removes quoting and unwraps `sudo`, `env`, `xargs`, `timeout`, `bash -c`, `eval`, `$(...)`, backticks, aliases and `if`/`{ }` blocks. So `r''m -rf`, `\rm -rf`, `/bin/rm -rf`, `zsh -c 'bash -c "rm -rf x"'` and `echo $(rm -rf x)` are all caught.

It also follows what a command line does indirectly:

- **Variables and loops.** `f=.env; cat $f`, `for f in .env; do cat $f; done` and `d=~; rm -rf $d` are judged by the values the variables hold.
- **Wildcards.** `cat .e*` and `cat .[e]nv` are checked against your secrets list, the way the shell would expand them (`*` doesn't match hidden files, as in bash and zsh).
- **Inline scripts.** `python -c`, `node -e` and scripts fed in with `<<EOF` are scanned for secrets files, protected files, deleting your home folder, and tricks like `'.e' + 'nv'`, base64 or `eval`.
- **Heredoc text is data.** A commit message or a `cat > notes.md <<EOF` that mentions `rm -rf` doesn't trigger anything.
- **Files that run automatically**, like `~/.zshrc`, LaunchAgents, cron and git hooks, are guarded whichever way they're written: the Write tool, `>>`, `tee`, `cp` or a Python one-liner.

Anything it can't see through is treated as high risk, not as safe. That includes a program name held in a variable, a file name Urd can't work out (`cat $(…)`, `xargs cat`, `find -exec cat` with no name filter), code piped into an interpreter, and unclosed quotes.

## Install

New here? Start with the [quick start](docs/quick-start.md). Writing rules: [docs/policy.md](docs/policy.md). What Urd can and can't protect against: [SECURITY.md](SECURITY.md). Checking a release before installing: [docs/releases.md](docs/releases.md).

Once releases are published: `npm install -g @urd/urd && sudo urd install` (or Homebrew, see docs/releases.md). From a folder:

Needs Node.js 22.13 or later and Claude Code 2.1.295 or later for the development setup.

```sh
npm install
npm run build
```

### Production: Urd as its own system user (recommended)

Your agents run as you. If Urd's record, policy and program also belonged to you, an agent could change or stop them. The install scripts make them belong to a separate system user instead:

```sh
sudo bash ./scripts/install-macos.sh     # macOS (launchd); run again to update, keeps your policy and record
sudo bash ./scripts/install-linux.sh     # Linux (systemd); on a server or cloud machine: --user NAME [--enroll URL TOKEN]
urd doctor
sudo bash ./scripts/uninstall-macos.sh   # remove it (add --keep-record to keep the record)
```

This:

- creates a system user (`_urd` on macOS, `urd` on Linux) that owns the record;
- copies Urd and its own copy of Node.js to a root-owned folder, so an agent can't swap the program;
- runs the daemon on a Unix socket in a folder only that user can write to, so nobody can impersonate it;
- connects Claude Code through a **root-owned managed setting**, so an agent can't remove the hook;
- puts the policy in a root-owned file. Editing it needs your password: `sudo nano /usr/local/etc/urd/policy.yaml` on macOS, `/etc/urd/policy.yaml` on Linux. Changes apply on the next tool call.

### Development: everything as you

Quick to try, but an agent running as you could get around it:

```sh
node dist/src/cli.js init            # writes ~/.urd/policy.yaml
node dist/src/cli.js daemon &        # listens on 127.0.0.1:7341
node dist/src/cli.js install-hook    # adds an HTTP hook to ~/.claude/settings.json
node dist/src/cli.js doctor
```

## Commands

```
urd init                       Write the default policy
urd daemon [--socket PATH]     Run the checker
urd install-hook [--managed]   Connect Claude Code
urd uninstall-hook             Disconnect Claude Code
urd check Bash "git push -f"   Test what the policy says about a command or file
urd log [-n 20] [--all]        Show the latest entries in the record
urd snapshots                  List the snapshots Urd has taken
urd undo <entry> [--dry-run]   Put files back as they were before that entry
urd verify                     Check the record hasn't been altered, forged or cut short
urd doctor                     Check the setup, and say how safe it is
urd pair --relay URL           Pair your phone (sudo)
urd unpair [--all]             Remove phones (sudo)
urd away                       Send approvals to your phone
sudo urd here | auto           Keep them in the terminal, or switch automatically (needs sudo, or use the phone)
urd freeze / urd resume        Stop all agents / let them run again (resume needs sudo)
urd stop --agent A | --project P   Stop one agent, or every agent in one project
urd resume --id ID             Let one stopped agent or project run again (sudo)
urd run [--name N] AGENT ...   Start an agent without hooks behind Urd's checked shell
urd agents                     List agents running without Urd checking them
urd status                     Mode, phones, and whether agents are stopped
urd relay                      Run the relay server
urd dashboard                  Live view of what your agents did
urd install-hook --cursor      Connect Cursor (the install scripts do this)
urd mcp --name N -- CMD        Run an MCP server behind Urd
urd mcp wrap FILE              Put Urd in front of every local server in an MCP config
urd bait add [FOLDER]          Plant decoy credentials
urd digest [--send]            What your agents did, in plain words
urd advisor --key-file F       Have Claude write the daily digest (sudo)
```

## The policy

The default policy (`src/defaultPolicy.ts`, written out by `urd init`) is commented in plain language. You can:

- change the tier of any detector, e.g. `rm-recursive-force: critical`;
- add protected files, secrets files and protected branches;
- add your own rules by tool name (including MCP tools such as `mcp__github__create.*`), command pattern or file pattern.

```yaml
rules:
  - id: no-migration-edits
    tier: high
    tool: "Write|Edit"
    path: ["**/migrations/**"]
    access: write
    reason: Database migrations need a human look
```

A broken policy edit doesn't weaken Urd: the daemon keeps the last good policy and `urd doctor` reports the error.

## How it fails

Urd is built to fail closed:

- Urd always answers before the agent's hook time limit runs out, because Claude Code and Cursor run a call anyway once they stop waiting. Each hook states its limit (`--deadline`), and the daemon fits any wait for your phone inside it. If it can't, the answer is no. Without a stated limit, Urd assumes an old 30-second hook. If an agent does stop waiting, the record says the call may have run, never that it was denied.
- If the daemon is down, slow or errors, Claude Code blocks the call. Production installs do this with the hook command's exit code 2; development installs with `onFailure: "block"`.
- If the record can't be written, the call is not allowed.
- Malformed calls, unknown detectors and unanalyzable commands are treated as risky, never as safe.
- Requests from web browsers to the daemon are refused.

## What's tested

- `npm test`: 129 test groups. v0.10.0 adds the fifth red-team round and the sandbox's patterns. v0.9.0 adds getting root (sudo variants, a policy that can't lower them), root agents, unclean stops, the relay telling the phone when Urd stops, and file locks that the operating system enforces. v0.8.2 adds Antigravity after a restart. v0.8.0 adds Antigravity's hooks: translation, install and uninstall, the policy on its commands, reads and edits, its hooks file protected, a stopped Antigravity, and an unreachable Urd. v0.7.4 adds forged environment variables. v0.7.3 adds refusing an app that's already open. v0.7.2 adds Electron apps under `urd run` and check-ins after a restart. v0.7.1 adds the fourth review's cases: mode changes needing sudo, Claude Code's auto mode, scripts talking to the socket, decoys that can't be swapped, and honest labels for socket actions. v0.7.0 adds agents without hooks (recognising them, one alert, `urd run` with bash, Node, Python and piped shells, stopping them, `urd run` refusing without Urd), the fail-closed drills, and the bypass suite. v0.6.0 adds stopping one session, agent or project, session rollback, the new phone and dashboard actions, and a 12,000-action record: paging with no gaps or repeats, totals and the digest counted in full, searches where `%` and `_` mean themselves, and a cap on what one request returns. v0.5.0 adds explanations and masking, time-limited approvals, alerts, decoys, the digest (with a stand-in for the Anthropic API) and undo from the dashboard. v0.4.3: checks your policy file predates get the tier Urd ships with. v0.4.2 adds answering within the hook's time limit, honest records when an agent stops waiting, and the hook blocking before its own limit. v0.4.1 adds the third review's publishing cases and npm scripts. v0.4.0 adds Cursor (every event, fail-closed hook command, installer that keeps other hooks), the MCP proxy (blocked calls never reach the server; fails closed), MCP argument checks, the dashboard's access rules, the publish-secrets check against a real npm project, resuming from the phone, and the relay re-sending messages until the computer confirms them. v0.3.1 adds 4 groups of red-team cases found by Claude Code probing Urd: indirect secret reads, shell writes to startup files, other ways to wipe your home folder, and harmless commands that used to be blocked. Sprint 3 adds: matching and mismatched pairing codes, single-use pairing links, approving and denying from the phone, timeouts falling back to the terminal, replayed answers, answers from an unconfirmed phone, tampered and relabelled messages, here/away/auto modes, prompts never being recorded, freezing from the phone and the command line, resume needing the control token, and catching a cut-short record against the relay's copy.
- The phone app itself, driven in headless Chromium against a local relay: pairing, matching codes, an approval card, Approve, and Stop all agents, with each answer decrypted on the computer side.
- Earlier:  including undo after edits, new files and `rm -rf`, undoing an undo, altered snapshots, forged snapshot records, forged signatures and session warnings. Also including 34 bypass attempts, 14 folder-change tricks (one found in live testing), tamper detection with the database triggers removed, the daemon over HTTP and Unix socket, fail-closed behavior, and settings-file handling.
- The separate-user setup, simulated on Linux with a `urd` user running the daemon and a `dev` user attacking it. As `dev`, editing or deleting the record, stopping the daemon, rewriting the policy, replacing Urd's program, faking the socket, and overwriting the managed hook all failed with permission errors.
- A live Claude Code session on an Intel Mac: ordinary commands passed, `rm -rf build` and reading `.env` asked first, and the record verified. That session also found a bypass, `cd ~/.claude && … mv … settings.json`, fixed in v0.1.2. Urd's own hook survived it, because it lives in root-owned managed settings.

## Known limits

Urd is a guardrail that reads every command before it runs, not a sandbox. It catches what a command line shows, and asks when it can't tell. A program that does something different from what its command line says gets past it. A real boundary for secrets needs the operating system to refuse the read; that's planned for sprint 6.

- **Scripts are read once, just before they run.** Shell, Python, Node, Perl and Ruby scripts the command runs are checked by their text (up to 64 KB). A script that changes between the check and the run, one over 64 KB, a compiled program, and code a script loads from other files (Python imports, `require`) aren't checked. `make` is judged by its command line only.
- **Some whole-folder reads include secrets.** `grep -r` and `rg --hidden` over a folder holding a `.env` are caught; `tar czf out.tgz .` or `zip -r` aren't, unless they send the result somewhere.

- **Scripts can do anything.** `make clean` or `npm run reset` can delete files, and Urd only sees the command, not the script. Low-risk commands aren't snapshotted, so add a rule raising such scripts to medium if they matter to you.
- **Snapshots live in your home folder** (`~/.urd/snapshots`), because only you can read your files. Agents are blocked from touching that folder by policy, and tampering is detected by fingerprint, but a determined program running as you could delete snapshots.
- **Truncation without a relay.** Without a paired phone, deleting the newest entries isn't detectable on the machine alone. With one, the relay's copy of the latest fingerprint catches it (within about 2 seconds of the last entry).
- **Your phone is the key.** Anyone holding your unlocked phone can approve. Unpair a lost phone with `sudo urd unpair --all`.
- **The relay sees metadata.** It can't read messages, but it knows when your computer asks for approval and when your phone answers.
- **Root beats everything.** If an agent gets your password or root, it can change anything, Urd included.
- **Any program running as you can talk to Urd's socket**, because Claude Code's and Cursor's hooks run as you and need it. Everything that loosens protection (resuming, keeping approvals in the terminal, replacing a decoy, pairing) needs sudo or your phone, so that's what such a program can't do. What it can do: stop agents or deny what's waiting (only stricter), start an undo, and send made-up hook events. On an installed Urd, the operating system says which process sent each call: entries from a program that isn't an agent's hook are marked in the record and raise an alert, and can't make Urd think you're at your desk. What's still possible: a program started by an agent that runs Urd's own hook program with made-up input is recorded as that agent (running `urd hook` from a shell command is blocked, but a program built to do it can). `urd verify` proves entries weren't changed after they were written, not that an agent's reports are true.
- **Antigravity's hooks are new and untested on a real install.** Urd follows Antigravity's documentation, which doesn't say how a failed or slow hook is handled, or exactly how `force_ask` behaves in its auto-run modes. Check with `urd doctor` and a harmless test after installing.
- **Agents without hooks** are only checked when started with `urd run`, and then only for commands that go through a shell. Their file edits through their own code aren't checked, and a native program calling `/bin/bash` by its full path goes around the checked shell. Started any other way, Urd warns that they're running but can't check them or stop them. Urd recognises the agents listed above; others it doesn't know by name.
- **MCP servers over HTTP** can't have Urd put in front of them by `urd mcp`; their calls are still checked when they come through Claude Code's or Cursor's hooks.

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The name "Urd" and its logo aren't covered by the licence: a changed version needs its own name. See [TRADEMARKS.md](TRADEMARKS.md).

Contributors sign a [Contributor License Agreement](CLA.md) once, by commenting on their first pull request.
