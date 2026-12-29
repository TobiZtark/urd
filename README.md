<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/urd-logo-dark.svg">
    <img src="assets/brand/urd-logo.svg" alt="Urd" height="72">
  </picture>
</p>

<p align="center"><b>Check, record and undo what your AI coding agents do.</b><br><a href="https://thatsurd.com">thatsurd.com</a></p>

<p align="center"><a href="docs/benchmark.md"><img alt="Bypass regression tests" src="https://img.shields.io/badge/bypass%20regression%20tests-214%20of%20214%20passing-1e5cf7"></a> <a href="LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/licence-Apache%202.0-0a1a3c"></a></p>

Urd sits between your AI agents (Claude Code, Cursor, OpenCode, Codex, GitHub Copilot CLI, Gemini CLI, Antigravity, MCP servers and others) and your computer. It checks every action before it runs, asks you before anything risky, blocks what should never happen, keeps a signed record of everything, and can put your files back.

It runs on your machine, approvals can come from your phone, and if Urd can't check something, the answer is no.

## What it does

| Your agent tries to… | Urd |
| --- | --- |
| Run tests, edit files in the project | Lets it, and records it |
| `rm -rf build`, `git push --force`, read `.env`, `DROP TABLE`, `aws s3 rm --recursive` | Asks you first, in plain words: what it does, why that matters, whether it can be undone |
| `rm -rf ~`, change Urd or the agent's own settings, wipe a disk | Blocks it |

- **Approve from your phone.** When you're away, requests go to your phone, end-to-end encrypted. See the exact command and the file changes, then Approve or Deny. Your fingerprint or face signs each Approve, and your computer checks it against the exact request. Approve an agent's plan once and let it work on it for a while. Two taps stop every agent.
- **Missed a request? Answer it later.** What you don't answer is saved, and the agent carries on with the rest. Approve it hours later and the agent is told by itself; Claude Code and OpenCode even if they had stopped. [How that works](docs/how-it-works.md#when-you-answer-late).
- **Going to bed? Let it cook.** Tap **Let it cook…** on your phone, or run `sudo urd cook 8`: one yes covers an agent in one project for hours, or until morning. What can be undone goes ahead and is recorded. Secrets, sending data out, publishing and admin access aren't run: they're saved in a list for you, and the agent carries on with the rest. [What goes ahead and what doesn't](docs/how-it-works.md#let-it-cook).
- **A live map.** The dashboard and the phone app map your projects and agents, and every command moving out as far as it would go: inside its project, into your computer, out to the internet, or to your passwords. What needs you waits at the edge, and what's blocked is stopped there. A list next to it has the same entries, and the last 24 hours can be replayed. [How to read it](docs/how-it-works.md#the-dashboard-and-the-phone-app).
- **Smaller yeses too.** Approve one command, file or tool for 10 minutes or for good.
- **Undo.** Urd saves a copy before changes, so `urd undo` puts files back, or rolls back everything one agent session did. Folder snapshots leave out secrets files unless you ask for them.
- **Shadow mode, for a quiet start.** For the first 48 hours Urd doesn't ask about everyday actions, only records them, then suggests a policy that fits how you work, so the questions that remain are worth reading. Dangerous actions are still blocked, and secrets, sending data out and pushes to protected branches still ask.
- **Decoy credentials.** `urd bait add` plants what looks like forgotten production keys. An agent that opens them is blocked, and if a script prints them you're alerted: usually a sign of instructions hidden in a file or web page.
- **A lookout for agents Urd doesn't know.** Optional, and off until you run `sudo urd lookout on`: a small separate program with administrator rights that tells you when an unknown program talks to an AI service and runs commands, or opens a decoy or your keys. Stop it from your phone with your fingerprint. It notices after the fact; it can't prevent. [What it sees and what it can't](docs/how-it-works.md#the-lookout-agents-urd-doesnt-know).
- **A sandbox for what commands don't show.** `sudo urd sandbox on` runs commands from Claude Code, OpenCode, Codex, GitHub Copilot CLI and Gemini CLI in the operating system's sandbox, so even a compiled program can't change files outside your project. Leaving it asks you, once a day for each program in each project.
- **Agents don't see your secrets.** An agent that opens `.env` gets the names with the values hidden, without asking you. A real value takes your yes.
- **Thinks like an attacker.** Once Claude Code has seen a real secret, Urd looks for it in every web address and search, even disguised, and blocks it. Commands and tools that send data out ask first. Commands hidden in quotes, escapes, variables, base64, `bash -c`, scripts or package.json scripts are read the way the shell would run them.
- **Reads the instructions agents follow.** A skill or `CLAUDE.md` that tells an agent to hide something from you, ignore its rules or send your keys away asks you first, or warns you when the session starts with it.
- **Notices agents looking around.** Scanning a network asks you, and two unrelated agents passing files back and forth gets an alert.
- **A record you can trust.** Every action is in a hash-chained, signed record. Search it, export it, and `urd verify` shows whether anything was changed or removed. Urd checks it daily and keeps checked copies, so a damaged record can be brought back.
- **Hard to switch off.** Urd runs as its own system user, with root-owned hooks and policy, so an agent running as you can't turn it off.
- **Agents without hooks** (Aider, Goose…) run through `urd run`, with the operating system's sandbox around them.

**Regression tests you can read.** Every change is checked against a [published list of ways around Urd that were found and closed](docs/benchmark.md), from `r''m -rf` to switching Urd off, along with ordinary commands that must not be stopped. It shows closed holes stay closed, not that there are no others: see the [known limits](docs/how-it-works.md#known-limits). Found one that gets through? [Tell us privately](docs/benchmark.md#found-a-way-around-it).

## Install

Needs Node.js 22.13 or later. On macOS or Linux:

```sh
npm install -g @urd/urd     # "EACCES"? Put sudo in front
sudo urd-setup
urd doctor
```

The installer asks whether to start in **shadow mode** (recommended: a quiet first 48 hours while Urd learns how you work) or **normal mode** (asks about every risky action from the start). `urd-setup` runs as root, so read it first: here's [everything it changes](docs/how-it-works.md#what-the-installer-changes). Run the first two lines again to update; your policy and record are kept. Then restart your agents.

Want to check our signature first? [Releases](https://github.com/TobiZtark/urd/releases) are signed from 0.28.2 on: [how to check and install one](docs/releases.md#checking-a-release-before-installing). To build it yourself, see the [quick start](docs/quick-start.md#1-install). Only [`@urd/urd`](https://www.npmjs.com/package/@urd/urd) on npm is ours, and Urd isn't on Homebrew yet. On a server or cloud machine, see [docs/cloud.md](docs/cloud.md).

The [quick start](docs/quick-start.md) walks through trying it, connecting your phone and protecting your secrets files.

## Everyday commands

```
urd doctor              Check the setup
urd dashboard           See what your agents are doing, and what they did
urd log / urd search    Look through the record (urd search deleted 7d, agent:cursor)
urd undo ENTRY          Put files back as they were before an action
urd diff ENTRY          See what a file change changed
urd shadow              What shadow mode let through, and the policy changes it suggests
urd tree                Which agent started which
urd stop --family ...   Stop a session and every agent it started
urd freeze              Stop every agent now (sudo urd resume to let them run again)
urd freeze --end        The same, and end the commands they had already started
sudo urd cook 8         Let an agent work for 8 hours without asking you
urd skipped             What was saved for you to decide
urd away                Send approvals to your phone
sudo urd pair --relay URL    Pair your phone (again, to turn on fingerprint signing)
sudo urd sandbox on     Run agents' commands in the system's sandbox
sudo urd lookout on     Watch for agents Urd doesn't know
```

`urd help` lists everything.

## Learn more

- [Quick start](docs/quick-start.md): install, try it, connect your phone
- [How Urd works](docs/how-it-works.md): undo, the phone, risk levels, how it fails, known limits
- [Writing your own rules](docs/policy.md)
- [Security model](SECURITY.md): what Urd protects against, and what it can't
- [Bypass benchmark](docs/benchmark.md): the evasions Urd is tested against on every change, with results
- [Cloud machines and cloud tools](docs/cloud.md)
- [Beta testing](docs/beta.md) and [releases](docs/releases.md)
- [Changelog](CHANGELOG.md)

## Status

Version 0.39, in beta. Used daily with Claude Code, Cursor and Antigravity on macOS, and tested on Linux. OpenCode, Codex, GitHub Copilot CLI and Gemini CLI are new since 0.30. Found a way around Urd? Please report it privately; see [SECURITY.md](SECURITY.md).

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The name "Urd" and its logo aren't covered by the licence: see [TRADEMARKS.md](TRADEMARKS.md). Contributors sign a [Contributor License Agreement](CLA.md) once, on their first pull request.
