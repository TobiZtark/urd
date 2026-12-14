<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/urd-logo-dark.svg">
    <img src="assets/brand/urd-logo.svg" alt="Urd" height="72">
  </picture>
</p>

<p align="center"><b>Check, record and undo what your AI coding agents do.</b></p>

Urd sits between your AI agents (Claude Code, Cursor, Antigravity, MCP servers and others) and your computer. It checks every action before it runs, asks you before anything risky, blocks what should never happen, keeps a signed record of everything, and can put your files back.

It runs on your machine, approvals can come from your phone, and if Urd can't check something, the answer is no.

## What it does

| Your agent tries to… | Urd |
| --- | --- |
| Run tests, edit files in the project | Lets it, and records it |
| `rm -rf build`, `git push --force`, read `.env`, `DROP TABLE`, `aws s3 rm --recursive` | Asks you first, in plain words: what it does, why that matters, whether it can be undone |
| `rm -rf ~`, change Urd or the agent's own settings, wipe a disk | Blocks it |

- **Approve from your phone.** When you're away, requests go to your phone, end-to-end encrypted. See the exact command and the file changes, then Approve or Deny. One button stops every agent.
- **Fewer prompts, same safety.** Approve a kind of action for 10 minutes, or trust one agent session for a while. Secrets, sending data out, publishing and admin access always ask.
- **Undo.** Urd saves a copy before changes, so `urd undo` puts files back.
- **A record you can trust.** Every action is in a hash-chained, signed record. Search it, export it, and `urd verify` shows whether anything was changed or removed.
- **Hard to switch off.** Urd runs as its own system user, with root-owned hooks and policy, so an agent running as you can't turn it off.
- **Agents without hooks** (Codex, Aider, Gemini CLI…) run through `urd run`, with the operating system's sandbox around them.

## Install

Needs Node.js 22.13 or later. On macOS or Linux:

```sh
git clone https://github.com/TobiZtark/urd && cd urd
npm install && npm run build
sudo bash ./scripts/install-macos.sh     # or: sudo bash ./scripts/install-linux.sh
urd doctor
```

The install script runs as root, so read it first: here's [everything it changes](docs/how-it-works.md#what-the-installer-changes). Run it again to update; your policy and record are kept. Then restart your agents. On a server or cloud machine, see [docs/cloud.md](docs/cloud.md).

The [quick start](docs/quick-start.md) walks through trying it, connecting your phone and protecting your secrets files.

## Everyday commands

```
urd doctor              Check the setup
urd dashboard           See what your agents did
urd log / urd search    Look through the record (urd search deleted 7d, agent:cursor)
urd undo ENTRY          Put files back as they were before an action
urd diff ENTRY          See what a file change changed
urd freeze              Stop every agent now (sudo urd resume to let them run again)
urd away                Send approvals to your phone
sudo urd pair --relay URL    Pair your phone
```

`urd help` lists everything.

## Learn more

- [Quick start](docs/quick-start.md): install, try it, connect your phone
- [How Urd works](docs/how-it-works.md): undo, the phone, risk levels, how it fails, known limits
- [Writing your own rules](docs/policy.md)
- [Security model](SECURITY.md): what Urd protects against, and what it can't
- [Cloud machines and cloud tools](docs/cloud.md)
- [Beta testing](docs/beta.md) and [releases](docs/releases.md)
- [Changelog](CHANGELOG.md)

## Status

Version 0.21, in beta. Used daily with Claude Code, Cursor and Antigravity on macOS, and tested on Linux. Found a way around Urd? Please report it privately; see [SECURITY.md](SECURITY.md).

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The name "Urd" and its logo aren't covered by the licence: see [TRADEMARKS.md](TRADEMARKS.md). Contributors sign a [Contributor License Agreement](CLA.md) once, on their first pull request.
