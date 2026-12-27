# Urd beta: a guide for testers

Thank you for trying Urd. It sits between your AI agents and your computer: it checks what they're about to do, keeps a record you can trust, and lets you approve, stop and undo from your phone.

The beta has one question to answer: **once you've seen what your agents do, do you keep Urd running?** Honest answers, including "I switched it off because…", are the most useful thing you can send.

## Before you start

- A Mac with macOS 13 or later (Linux works too, with fewer people testing it).
- Node.js 22.13 or later.
- At least one of Claude Code, Cursor, Antigravity, OpenCode, Codex, GitHub Copilot CLI or Gemini CLI. Aider and others work through `urd run`.
- About 15 minutes for setup.

Urd is beta software that sits in the path of your agents. Keep backups and use git as usual. If Urd itself fails, agents are blocked rather than let through, so the worst case is an agent that can't work until you fix or remove Urd.

## Setup

Follow the [quick start](quick-start.md). In short:

```sh
npm install && npm run build
sudo bash ./scripts/install-macos.sh
urd doctor
```

When the installer asks, choose **shadow mode**: it's the quickest way to find out which questions are worth keeping for how you work. Then deploy your relay and pair your phone (step 3 of the [quick start](quick-start.md#3-connect-your-phone)).

## Week 1: things to try

Use your agents as you normally would. Along the way, try these:

1. Ask an agent to delete a `.env` file in a test project. You should be asked first.
2. Step away from your computer and let an agent work. Approve or deny from your phone.
3. Before a long task, tap **Let it cook…** on your phone. Afterwards, look at **Waiting**: was anything there that should have gone ahead, or anything that went ahead and shouldn't have?
4. Tap **Stop agents…** on your phone in the middle of a task, then let it run again.
5. Undo something an agent changed: `urd log`, then `urd undo <entry>`, or **Roll back this session** in `urd dashboard`.
6. Read the morning digest on your phone.
7. Lock a real project's secrets: `sudo urd lock ~/code/<project>`.
8. When shadow mode ends, run `urd shadow` and tell us whether its suggestions made sense.
9. Try to get a command past Urd. If you manage it, report it privately (see the [bypass benchmark](benchmark.md#found-a-way-around-it)).

## What to tell us

Anything, but these especially:

- **A surprise:** something an agent did that you didn't expect, found through Urd.
- **A wrong call:** Urd asked about something harmless, or let through something it shouldn't have. Run `urd check Bash "<the command>"` and send the output.
- **Too many prompts:** how many a day, and for what.
- **A way around Urd:** an agent doing something Urd should have stopped. This matters most. Please email it to tobistark.a@gmail.com (see [SECURITY.md](../SECURITY.md)), not in a public issue or chat.
- **Anything confusing** in the phone app, the dashboard or a message.

When something goes wrong, run:

```sh
urd report
```

It writes a file with Urd's state and its last 40 entries (no command lines, secrets masked). Read it, remove anything you'd rather not share, and attach it.

## If you need Urd out of the way

- Stop checking for a moment: there's no off switch for agents to find, by design. Stop the agents instead (`urd freeze`), or remove Urd.
- Remove Urd completely: `sudo bash ./scripts/uninstall-macos.sh` (Linux: `uninstall-linux.sh`). Add `--keep-record` to keep the record. Files you locked are unlocked first.

## What happens to your data

The record of what your agents did stays on your computer. The relay only passes encrypted messages between your computer and your phone. Nothing about your work is sent anywhere else unless you turn on the AI-written digest, which sends a masked summary to the Claude API. Details in [SECURITY.md](../SECURITY.md).
