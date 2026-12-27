# Quick start

Urd checks what your AI agents do before they do it, keeps a record you can trust, and lets you approve, stop and undo from your phone. This takes about ten minutes.

## 1. Install

You need a Mac (Linux works too) and Node.js 22.13 or later.

```sh
npm install -g @urd/urd     # "EACCES"? Put sudo in front
sudo urd-setup              # can't find it? sudo env "PATH=$PATH" urd-setup
```

Or [download the signed release and check it](releases.md#checking-a-release-before-installing), or build it yourself:

```sh
git clone https://github.com/TobiZtark/urd && cd urd
npm install && npm run build
sudo bash ./scripts/install-macos.sh                    # Linux: sudo bash ./scripts/install-linux.sh
```

The installer:

- creates a separate system user for Urd, so agents running as you can't change its record or switch it off;
- connects **Claude Code**, **Cursor**, **Antigravity**, **OpenCode**, **Codex**, **GitHub Copilot CLI** and **Gemini CLI** through their hooks, whether you have them yet or not;
- starts Urd in the background, and again after every restart;
- on a first install, asks how Urd should start:
  - **Shadow mode** (recommended): for 48 hours Urd doesn't ask about everyday actions. It records and
    snapshots them, and learns how you work. Dangerous actions are still blocked, and secrets,
    sending data out, publishing and pushes to protected branches still ask. Then it suggests a
    policy that fits your work, so the questions that remain are worth reading.
  - **Normal mode**: Urd asks about every risky action from the start. Best if you want full
    protection straight away, or on a shared or production machine.

  To choose without being asked, add `--shadow` or `--no-shadow`. With no one at the keyboard
  (a script, a server), it starts in normal mode.

It runs as root, so read it first: it prints each step, and [every file and setting it changes](how-it-works.md#what-the-installer-changes) is listed. `sudo bash ./scripts/uninstall-macos.sh` (or `uninstall-linux.sh`) removes it all. If you installed from npm, that's `sudo bash "$(npm root -g)/@urd/urd/scripts/uninstall-macos.sh"`, then `npm uninstall -g @urd/urd`.

Check it:

```sh
urd doctor
```

Every line should say `ok`. If one doesn't, it says how to fix it.

## 2. Try it

Open one of your agents in a test project and ask it to:

- run `ls` (allowed, and recorded);
- delete a test `.env` file (it asks you first);
- run `rm -rf ~` (blocked).

Then look at the record:

```sh
urd log            # the latest entries
urd dashboard      # the same in your browser, live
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

1. Scan the QR code and tap **Pair with my computer**. Confirm with your fingerprint or face: that makes the key that signs your approvals from then on. If it can't, the phone says why.
2. Check both screens show the same six digits. Answer `y` in the terminal, and tap **They match** on the phone.
3. Turn on notifications. On iPhone, add the page to your Home Screen first.

`urd doctor` should then say every Approve is signed with your phone's fingerprint key. If it says the answers aren't fingerprint-signed, pair the phone again the same way, and answer `y` when asked whether to remove the earlier pairing. (Your relay needs to run 0.28.2 or later for that.) The fingerprint switch in the phone app's settings isn't the same thing: on a phone without that key, only the phone checks it.

From then on:

- when you're away from your computer, requests that need you come to your phone;
- **Stop all agents** (or just one agent, project or session) works from anywhere;
- you get a short summary of the day every morning.

## 4. Protect your secrets files

Agents see a `.env` file with its values hidden, and Urd asks you before one gets a real value or changes the file. To make sure nothing at all can change or delete them, lock them:

```sh
sudo urd lock ~/code/my-project
```

To edit one later: `sudo urd unlock ~/code/my-project/.env`.

## 5. Turn on the sandbox

Urd reads a command before it runs, but can't see what a compiled program does once it's started. The operating system can:

```sh
sudo urd sandbox on        # then restart Claude Code; urd sandbox shows its state
```

Commands from Claude Code, OpenCode, Codex, GitHub Copilot CLI and Gemini CLI then can't change files outside your project (apart from temporary folders, package caches and any your Claude Code settings add), or read your SSH keys and cloud logins. Cursor and Antigravity have their own sandbox: turn it on in each. Leaving the sandbox asks you. It's off until you turn it on, because a few things, such as git over SSH, have to ask to run outside it. [More about it](how-it-works.md#the-sandbox).

Some commands have to run outside the sandbox (Android tools and git over SSH, for example). Urd asks once a day for each program in each project.

### Going to bed? Let it cook

Before a long task, open the Urd app on your phone and tap **Let it cook…** next to the project, or run `sudo urd cook 8` in Terminal. For that long, what can be undone goes ahead. What needs you is saved in a list instead of stopping the agent. [What goes ahead and what doesn't](how-it-works.md#let-it-cook).

## 6. Agents without hooks

Aider, Goose and others have no hooks Urd can use. Start them through Urd so their shell commands are checked:

```sh
urd run aider
```

`urd agents` lists anything running that Urd isn't checking.

### Agents nobody told Urd about

```sh
sudo urd lookout on
```

This starts a small separate program, with administrator rights, that watches for unknown programs that talk to an AI service and run commands, and for ones that open your decoys or keys. You get an alert, and can stop the program from your phone. It's optional. [What it does and what it can't](how-it-works.md#the-lookout-agents-urd-doesnt-know).

## When something goes wrong

- **Undo an agent's change:** `urd log` to find the entry, then `urd undo <entry>`. Or use **Roll back this session** in the dashboard.
- **Stop one agent and everything it started:** `urd tree` shows which agent started which; `urd stop --family --agent NAME --session ID` stops that session and its whole family, including agents it starts later.
- **Stop everything now:** `urd freeze`, or **Stop all agents** on your phone. Letting agents run again needs your phone or `sudo urd resume`.
- **Check the record hasn't been tampered with:** `urd verify`.
- **The record is damaged:** `sudo urd restore-record` lists Urd's daily checked copies, and `sudo urd restore-record latest` brings the newest back.

Next: [writing your own rules](policy.md), and [what Urd can and can't protect against](../SECURITY.md).
