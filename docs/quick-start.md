# Quick start

Urd checks what your AI agents do before they do it, keeps a record you can trust, and lets you approve, stop and undo from your phone. This takes about ten minutes.

## 1. Install

You need a Mac (Linux works too) and Node.js 22.13 or later.

```sh
git clone https://github.com/TobiZtark/urd && cd urd
npm install && npm run build
sudo bash ./scripts/install-macos.sh                    # Linux: sudo bash ./scripts/install-linux.sh
```

The installer:

- creates a separate system user for Urd, so agents running as you can't change its record or switch it off;
- connects **Claude Code**, **Cursor** and **Antigravity** through their hooks;
- starts Urd in the background, and again after every restart;
- on a first install, asks how Urd should start:
  - **Shadow mode** (recommended): for 48 hours Urd lets everyday actions through, records and
    snapshots them, and learns how you work. Dangerous actions are still blocked, and secrets,
    sending data out, publishing and pushes to protected branches still ask. Then it suggests a
    policy that fits your work, so the questions that remain are worth reading.
  - **Normal mode**: Urd asks about every risky action from the start. Best if you want full
    protection straight away, or on a shared or production machine.

  To choose without being asked, add `--shadow` or `--no-shadow`. With no one at the keyboard
  (a script, a server), it starts in normal mode.

It runs as root, so read it first: it prints each step, and [every file and setting it changes](how-it-works.md#what-the-installer-changes) is listed. `sudo bash ./scripts/uninstall-macos.sh` (or `uninstall-linux.sh`) removes it all.

Check it:

```sh
urd doctor
```

Every line should say `ok`. If one doesn't, it says how to fix it.

## 2. Try it

Open Claude Code, Cursor or Antigravity in a test project and ask it to:

- run `ls` (allowed, and recorded);
- delete a test `.env` file (it asks you first);
- run `rm -rf ~` (blocked).

Then look at the record:

```sh
urd log            # the latest entries
urd dashboard      # the same in your browser
```

If you chose shadow mode, see what it's learned at any time, and apply its suggestions when it ends:

```sh
urd shadow                 # what it let through, what still asked, and what it suggests
sudo urd shadow apply      # apply the suggestions (your old policy is kept)
```

## 3. Connect your phone

Approvals, alerts and the stop button on your phone need a small relay server that only passes encrypted messages. Deploy your own (instructions at the top of `fly.toml`). It has to stay up, so on Fly.io use a paid account: trial machines are stopped after a few minutes, and approvals are denied while the relay is down. Then:

```sh
sudo urd pair --relay https://your-relay.fly.dev
```

Scan the QR code, confirm with your fingerprint or face if your phone asks (that key signs your approvals from then on), check both screens show the same code, and turn on notifications. On iPhone, add the page to your Home Screen first.

From then on:

- when you're away from your computer, requests that need you come to your phone;
- **Stop all agents** (or just one agent, project or session) works from anywhere;
- you get a short summary of the day every morning.

## 4. Protect your secrets files

Urd asks before any agent reads or changes a `.env` file. To make sure nothing at all can change or delete them, lock them:

```sh
sudo urd lock ~/code/my-project
```

To edit one later: `sudo urd unlock ~/code/my-project/.env`.

## 5. Agents without hooks

Codex, Aider, Gemini CLI and others have no hooks. Start them through Urd so their shell commands are checked:

```sh
urd run codex
```

`urd agents` lists anything running that Urd isn't checking.

## When something goes wrong

- **Undo an agent's change:** `urd log` to find the entry, then `urd undo <entry>`. Or use **Roll back this session** in the dashboard.
- **Stop one agent and everything it started:** `urd tree` shows which agent started which; `urd stop --family --agent NAME --session ID` stops that session and its whole family, including agents it starts later.
- **Stop everything now:** `urd freeze`, or **Stop all agents** on your phone. Letting agents run again needs your phone or `sudo urd resume`.
- **Check the record hasn't been tampered with:** `urd verify`.
- **The record is damaged:** `sudo urd restore-record` lists Urd's daily checked copies, and `sudo urd restore-record latest` brings the newest back.

Next: [writing your own rules](policy.md), and [what Urd can and can't protect against](../SECURITY.md).
