# Security model

Urd sits between AI agents and your computer. It checks each action before it runs, keeps a signed record, and lets you approve, stop and undo from your phone. This page says what it protects against, what it doesn't, and why.

## Getting the real Urd

Install Urd from this repository its [signed releases](docs/releases.md), or npm, where it's `@urd/urd`, from 0.38.1 on. A package under any other name isn't ours, and it isn't on Homebrew yet.

## Reporting a vulnerability

Please report security problems privately, not in a public issue: email **tobistark.a@gmail.com** with what you did, what happened, and the output of `urd report` if you can. Or use **Report a vulnerability** on the repository's Security tab. You'll get a reply within 3 working days. Ways around Urd that we confirm are added to the bypass suite (`test/bypass.test.ts`) and fixed in the open.

## How it's built

| Part | Runs as | Can an agent change it? |
|---|---|---|
| The daemon, its record, snapshots index and keys | Urd's own system user (`_urd`, `urd`) | No: a different user's files. |
| The program and its copy of Node.js | root (`/usr/local/lib/urd`, or `/Library/Urd` where `/usr/local` belongs to you) | No. The installer checks that every folder above it belongs to root too, so it can't be swapped. |
| The lookout (off until `sudo urd lookout on`) | **root**, all the time it's on | No. It listens on nothing, takes one kind of order from the daemon (stop a program it reported in the last hour), and checks for itself that the program is yours and not part of the system or Urd. If the daemon were ever taken over, closing programs on that list is the most it could do through the lookout. |
| The policy | root (`/usr/local/etc/urd/policy.yaml`) | No. |
| Claude Code's and Cursor's hook settings | root (managed settings) | No. |
| OpenCode's, Codex's, Copilot CLI's and Gemini CLI's system settings | root | Agents running as you can't change them. Starting one of them without Urd's hooks is blocked when another checked agent does it. |
| Antigravity's hook settings | you (`~/.gemini/config/hooks.json`) | Blocked by policy for every agent Urd checks; Antigravity's own sandbox also keeps its agent out of that folder. |
| The relay | your own server | Only sees encrypted messages and fingerprints. Changing it from an agent (Fly.io deploys, SSH, machine changes, its API) is blocked as tampering, and hosting logins like `~/.fly` are secrets. |
| Your phone | you | Holds the key that approves; pairing needs root and a matching code. Phones paired since 0.23 (with a fingerprint or face reader) sign every Approve with a fingerprint key, checked on the computer. |

Agents run as you. Everything that loosens protection (letting stopped agents run, keeping approvals off your phone, pairing a phone, replacing a decoy, unlocking files) needs either root on the computer or your phone.

## What Urd protects against

- **Destructive and risky commands** from agents connected through hooks (Claude Code, Cursor, Antigravity, OpenCode, Codex, GitHub Copilot CLI, Gemini CLI) or started with `urd run`: deleting your home folder, wiping a database (`DROP TABLE`, `prisma migrate reset`, Rails `db:drop` and the like), force pushes, publishing, reading secrets files, sending files out, changing startup files, scheduled jobs.
- **Indirect routes** to the same actions: variables, `eval`, subshells, wrappers like `env` and `xargs`, inline Python and Node, scripts the command runs (read just before they run), npm scripts, recursive searches over a folder holding secrets, git history, brace expansion like `{rm,-rf,~}`. The ones found so far are tested on every change and published with their results in the [bypass benchmark](docs/benchmark.md).
- **Switching Urd off from the agent's side:** the hooks, the policy, the daemon and the record belong to other users; commands that try to stop or edit them are blocked.
- **Getting root:** `sudo`, `su` and `doas` always ask you, one action at a time, and a password handed to sudo by a program is blocked. Your policy can't rate these lower.
- **A taken-over relay answering for you.** The relay serves the phone app, so whoever controls the relay could change that app. Two things stop it. Agents can't change the relay: deploys, SSH sessions and machine changes to Urd's relay app on Fly.io are blocked, and reading a hosting login (Fly, Google Cloud, Azure, Vercel, Netlify, Cloudflare and more) asks first. And phones paired since 0.23 sign every Approve, and every command that loosens Urd, with a key held by the phone's fingerprint or face reader. Urd checks that signature on your computer, so a changed app can't approve without your fingerprint on that exact request. That key is part of the 6-digit code you compare when pairing. Phones paired earlier, or without a fingerprint, keep working without it; `urd doctor` says which, and pairing again turns it on.
- **Replays:** every message from the phone carries a one-time code and a time; codes already used are kept on disk, so a restart doesn't let an old message be sent again.
- **Changes behind your back:** the record is hash-chained and signed; its latest fingerprint is copied to the relay, so a cut-short record is caught.
- **MCP tools.** The first call to a tool no agent has used here asks. Tools that delete, send, publish or move money ask every time, going by the tool's name, and SQL that drops tables or changes every row asks. A server decides what its tools are called, so a dishonest name gets past the second check, not the first.
- **Altered copies.** Every saved file has its own fingerprint, and the list of them is in the signed record: a changed copy is never restored. Undo refuses to write through a folder that has become a link, and leaves files another session edited since.
- **A script swapped while you decide.** After a yes on your phone, the scripts a command runs are read again. If one changed, the command doesn't run.
- **One yes stretched into many.** An approval that lasts covers one command, file, tool or website, and the script a command runs has to stay the same.
- **Programs that do more than their command shows**, when the sandbox is on (`sudo urd sandbox on`): the operating system stops writes outside the project, whatever the program is. It covers commands from Claude Code (its own sandbox), and from OpenCode, Codex, GitHub Copilot CLI and Gemini CLI (Urd's). Claude Code's own documentation says its sandbox isn't a security boundary by itself, because an agent can ask to leave it; with Urd, that request comes to you, once a day for each program in each project (or every time, with `leavingSandbox: ask`; or never, with `--strict`). A program Urd can't read, built or downloaded in the project, is asked about before it runs outside the sandbox.
- **A made-up or undone company stop** (only for computers joined to a company): the list of stops is signed with the key pinned at joining and numbered, so nobody in between can invent one or bring back an old list. Agents can't lift one or leave the company: both are blocked. Whoever controls the company's control centre can stop agents and make rules stricter, and, if the company's policy sends requests to its approvers, could answer them.
- **Outages:** if the daemon is down or hung, every hook blocks; if Claude Code's hook itself crashes or can't start, the call is blocked too (needs Claude Code 2.1.295 or later; `urd doctor` checks). If the hook stops being called at all, `urd doctor` and an alert tell you, by comparing Claude Code's own session files with the record. If the relay is down while you're away, requests are denied, not waved through. If Urd crashes, your phone is told why when it starts again; if it doesn't come back within 3 minutes, the relay tells your phone it crashed; if it keeps crashing, you get one alert an hour, not one per restart.

## What Urd can't protect against

**An agent with root.** Root can switch Urd off, change its policy, delete its record and remove its hooks. No program on the same computer can stop that. What Urd does instead:

- it keeps agents from getting root without you (above), and `urd doctor` warns if `sudo` works without a password;
- it alerts your phone if an agent it recognises is running as root;
- when Urd is stopped, it tells the relay, and if your computer doesn't check in again within 3 minutes your phone is told. A forced kill gives no warning, but Urd reports it the next time it starts, and the phone app shows when your computer last checked in.

So never run agents with `sudo`, and don't give your user passwordless sudo.

**Programs running as you that Urd doesn't see.** Urd checks agents through their hooks, or through its shell when started with `urd run`. A program that isn't an agent Urd knows, or an agent started without `urd run`, isn't checked (Urd warns when it recognises one running). [The lookout](docs/how-it-works.md#the-lookout-agents-urd-doesnt-know), if you turn it on, notices unknown programs that talk to an AI service and run commands, and can stop one when you say so. It works after the fact, by address and by program name, so a program that hides on purpose can get past it. `urd run` is a seatbelt: a program calling `/bin/bash` by its full path from native code goes around it. For the files that matter most, `sudo urd lock` makes the operating system refuse any change or deletion, whatever program asks.

**Reads of locked files.** A lock stops changes and deletion, not reading. A checked agent sees a secrets file with its values hidden, and Urd asks before it gets a real one, but an unchecked program can still read it. So the safest secret is one that isn't in the project folder at all: keep real credentials in a secrets manager or your system keychain and load them when needed, give agents development keys with limited access, and plant a decoy (`urd bait add`) so an agent that goes looking is caught.

**Made-up reports.** Claude Code's and Cursor's hooks run as you, and so do agents, so any program running as you can talk to Urd's socket. (Other accounts on the computer can only have their own agents' calls checked: they can't read the record or stop your agents.) It can't loosen anything (that needs root or your phone), but it can stop agents, start an undo, and add made-up entries that look like an agent's calls. `urd verify` proves entries weren't changed after being written, not that an agent's reports are true. Actions that come through the socket without root are recorded as "a program on this computer", never as you.

**Scripts changed after the check.** A script is read just before the command runs; one changed in between, one over 64 KB, or a compiled program isn't checked. For the project files a script imports, a Makefile's rules and pytest's `conftest.py`, Urd looks for the worst (deleting your home folder, reading secrets, uploads, changing Urd), not for everything it checks in a command.

**Hidden values cover looking, not running.** Agents that open a secrets file see it with the values hidden. A program the agent runs can still read the real file, and could print it: Urd checks scripts before they run, but not everything a program does.

**Secrets in a disguise.** After Claude Code reads a secret, Urd compares web addresses and searches with it, and blocks a match, including pieces of ten characters or more, base64, hex, web encoding and text written backwards. An agent that has been misled could use a disguise Urd doesn't know, or send a secret a few characters at a time. Machine-made addresses and many new addresses on one site are asked about for that reason, but that isn't a guarantee. Set `afterSecret: {web: ask}` in the policy to be asked about every page instead.

**Cloud sessions.** A Claude Code cloud session runs on another computer, with no access to your files and without your hooks. Urd doesn't see it.

**Programs you've let leave the sandbox.** For 24 hours after your yes, an agent in that project can run that program outside the sandbox, with anything Urd finds nothing wrong with. That's the protection you have without a sandbox: Urd's reading of the command, not the operating system's limits. Some programs can do nearly anything (`docker`, for one), so a yes to them is a big one. Use `--strict` or `leavingSandbox: ask` if you want more.

**The network, from Urd's own sandbox.** For OpenCode, Codex, GitHub Copilot CLI and Gemini CLI, a program in the sandbox can use the network and read the project's files, `.env` included. It could send them out. `--strict` hides secrets files from it.

**Let it cook, while it's on.** You aren't there to notice something strange. An agent that's been misled can change files inside the project, delete them (only once Urd's copy holds everything that goes, apart from the folders snapshots leave out, such as `node_modules`), run commands outside the sandbox that Urd finds nothing wrong with, and stop Node.js programs. A program or script that Urd reads and finds nothing wrong with runs, as it does at any other time; the sandbox is what limits what it can touch. Only a phone with your fingerprint, or root, can start it, and your computer shows a notice when it starts. What can't be undone, secrets and anything that sends data out aren't run, and are saved for you. A yes from that list lasts 2 hours and covers the command, not the contents of every file it uses: look again before approving something that sends a file out.

**What instruction files mean.** Urd looks in skills, `CLAUDE.md` and similar files for warning signs, such as telling the agent to hide something from you. It doesn't understand them, and a careful author can avoid every sign. In Cursor and Antigravity, files the editor loads by itself aren't read at all. What an agent then does is still checked.

**Agents talking to each other.** Urd notices files passed both ways between two sessions on this computer. It doesn't see messages left on a website, in a database, or in files a program opens by itself.

**Shadow mode, while it's on.** Urd gives no opinion on everyday risky actions, so your agent's own permission settings decide (`rm -rf` inside a project, `git clean`, `find -delete`, writing outside the project), so an agent misled during those hours can delete files you didn't want deleted. They're recorded and snapshotted, so `urd undo` brings them back. It never quietens what's critical, what can't be approved for good (secrets, sending data out, publishing, root, agent settings, cloud keys) or what can't be undone from your computer (force pushes, pushes to protected branches, dropping tables, wiping databases, cloud deletes). Starting it needs root, it ends on its own, and stopping agents ends it.

**Decoys are a tripwire, not a wall.** An agent that names one is blocked, and one that shows up in a command's output raises an alert after the fact. A script that reads one and says nothing isn't noticed, unless the lookout is on (`sudo urd lookout on`) or you planted a canary token that calls home (`urd bait add --from FILE`). Any program running as you can still find the file; it just isn't told which one it is.

**Your phone.** On a phone paired since 0.23 that has a fingerprint or face reader, Approve needs your fingerprint or face. Otherwise anyone holding it unlocked can approve unless you turned on the fingerprint check in the app. Remove a lost phone with `sudo urd unpair --all`.

**A changed phone app that fools you.** If someone took over your relay, the phone app they serve could show you one request while asking your fingerprint for another waiting request. It can't approve without your fingerprint, and the record keeps what the app claimed it showed, but it could mislead you into giving it. Keeping the relay out of agents' reach is the first defence; turn on two-factor sign-in for your Fly.io account too.

**The relay's metadata.** It can't read messages, but it knows when your computer asks for approval and when your phone answers.

**What's typed into a running program.** Codex can start a program and then type into it, and its hooks don't report the typing. Urd asks before it opens a shell or a console, but a program that takes commands in some other way isn't caught.

**Agents' own behaviour.** Some agents may answer an "ask" without you in some modes; Urd sends those requests to your phone, or denies them, in Claude Code's auto, bypassPermissions and dontAsk modes. Antigravity's documentation doesn't say how it treats a failed hook, so Urd's hook always answers, and the answer is no when Urd can't be reached.

## Data

- **The record** stays on your computer. Prompts are never recorded. Once a day Urd checks it end to end and keeps a copy in its own folder (the last 7 good copies), so a damaged record can be brought back with `sudo urd restore-record`. The copies are on the same disk: they protect against a damaged record, not a lost disk.
- **Keys.** `sudo urd rotate-keys --record` replaces the key that signs the record; entries already written keep their signatures and still check out, and the old key signs the new one so your company's control centre carries on the same record. `sudo urd rotate-keys --phone` replaces the phone-link key and unpairs your phones; pair again after. Passwords and tokens in commands are masked before anything is stored or sent.
- **The relay** stores encrypted messages for up to a day, and the latest fingerprints of your record.
- **The daily digest**, if you give Urd a Claude API key, sends a masked plain-language summary to the Claude API: project and agent names and short descriptions, never commands, file contents or secrets.
