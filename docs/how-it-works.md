# How Urd works

The detail behind the [README](../README.md): what each part does, how it fails, what's tested and what it can't do. For the security model, see [SECURITY.md](../SECURITY.md).

## Undo

Before an agent edits a file, Urd saves a copy. Before a medium- or high-risk shell command, it saves the whole project folder (its git repository, minus `node_modules` and similar). On a Mac these are APFS clones: near-instant, and they take no extra space until files change.

```
urd log                  # find the entry number of what went wrong
urd undo 41 --dry-run    # see what would change
urd undo 41              # put the files back (asks to confirm)
```

Files the agent deleted or changed come back, and files it created are removed. Files created later are left alone unless you add `--exact`. Every undo saves what it replaces first, so `urd undo` prints the command to reverse it.

Every saved file has a fingerprint, and the list of them is fingerprinted in Urd's signed record. If a copy is altered afterwards, even to the same size, `urd undo` refuses to restore it. Snapshots taken before 0.27 have no fingerprint for each file: `urd undo` says so, and the dashboard won't use them.

- **Another session's work is kept.** Files a different agent session edited after the action you're undoing are left as they are, and listed. Add `--include-others` to put them back too. Urd knows this from the copies it saves before each edit, so changes another session made with a shell command aren't recognised.
- **Secrets files aren't copied** (`.env` and the rest of your policy's list), because each copy would be one more place to steal them from. Undo leaves them alone and lists any that are gone. To have them saved too, set `keepSecrets: true` under `snapshots` in the policy.
- **Space.** A file that hasn't changed since the last snapshot is stored once. All snapshots together stay under 10 GB (`maxTotalGB`); the oldest go first (the last day's stay until three times that), and anything older than 14 days goes anyway.
- **No copy, no surprise.** If Urd told you something could be undone and then can't save the copy (the folder is too big, the disk is full), it doesn't run on that yes. The next question says it can't be undone.
- **Links.** If a folder in the project has become a link leading somewhere else, undo stops: it would write there.

Undo covers files on your computer. It can't take back a `git push`, a sent message or an API call, which is why those ask you first.

## Session check

When a Claude Code session starts, Urd checks the hooks and permissions in your Claude Code settings. If they changed since the last session, or hooks were switched off, you get a warning in Claude Code. Changing your theme doesn't count.

Urd **never says yes by itself**. With no objection it says nothing, and your agent's own permission rules decide, in shadow mode too. When you approve something on your phone, or gave a time-limited, standing, trusted-session or let-it-cook approval that covers it, Urd passes your yes on and the agent doesn't ask you a second time.

## The sandbox

Urd reads a command before it runs. It can't see what a compiled program does once it's started. The operating system can, so Urd can have it limit every command an agent runs:

```sh
sudo urd sandbox on             # restart Claude Code afterwards
sudo urd sandbox on --strict    # nothing leaves the sandbox, and .env can't be read inside it
urd sandbox                     # is it on, for which agents, and what may leave it today?
sudo urd sandbox off
```

With it on, commands can change files in the project, in temporary folders and in package caches, and nowhere else. They can't read your SSH keys or cloud logins.

| Agent | Whose sandbox | Leaving it |
|---|---|---|
| Claude Code | its own, which Urd turns on and looks after | Urd asks you |
| OpenCode, Codex, GitHub Copilot CLI, Gemini CLI | Urd's: just before a command runs, Urd changes it to the same command inside the sandbox | the agent puts `urd outside` in front of the command, and Urd asks you |
| Cursor, Antigravity | their own, which you turn on in each | Urd asks you when the agent says a command will run outside |
| Started with `urd run` | Urd's, around the whole agent. It protects secrets files, Urd and agents' settings, but lets files outside the project change | it can't |

**One yes covers a program, in one project, for 24 hours.** Say yes to `adb`, and `adb` can run outside the sandbox there without another question, but nothing else can. Programs that run whatever they're given are covered together with it: `npm run deploy`, not every npm script. Where Urd can't tell which programs a command starts, your yes covers that exact command. Every command is still checked, and asked about or blocked as it would be without a sandbox. To be asked every time, set `leavingSandbox: ask` in your policy; to never allow it, use `--strict`.

**Programs Urd can't read** are built programs, and scripts over 64 KB, in the project, a temporary folder or Downloads. Inside the sandbox they just run. Outside it, or with no sandbox at all, Urd asks first. Outside the sandbox, your yes covers the program as it is now: rebuilt or replaced, it asks again. With no sandbox it covers it for the day.

- **It's off until you turn it on**, because some things stop working inside it: git over SSH, Docker, cloud command-line tools, and some database drivers, for example. The agent then asks to run them outside.
- **The network.** Claude Code's sandbox opens package registries, and Claude Code asks about other sites. Urd's leaves the network open, so a program inside it could still send out files it can read, the project's `.env` included (not with `--strict`). Codex's own sandbox, where it's on, still applies as well.
- **Urd checks that it's really used.** The four agents say afterwards which command they ran. If one stops running them in Urd's sandbox, after an update for example, you get an alert.
- Inside Urd's sandbox a command also can't change git hooks or agents' settings in the project, start apps, or reach Docker, tmux or your SSH agent. If the agent works in your whole home folder instead of a project, only temporary folders and package caches can change.
- The settings are in a root-owned file, so an agent can't change them. Your own Claude Code settings can still add folders, sites or excluded commands for Claude Code, and so can a project's, unless it's `--strict`.
- It covers commands agents run in a shell. Their file tools, hooks and MCP servers run outside it; Urd's checks cover the first and the last.
- **Linux** needs `bubblewrap` and `socat`. In Claude Code's sandbox there, `git add -A` can fail on placeholder files the sandbox puts in the project; name the files, or let it run outside.

## Is anything getting past the hook?

If Claude Code stopped calling Urd's hook, nothing would reach Urd and nothing would look wrong. So Urd compares Claude Code's own session files with its record: `urd doctor` does it for the last day, and the notifier every half hour, with an alert if an action ran here that Urd never saw. It reads ids, times, tool names and folder names, never what the actions were.

**Cloud sessions aren't on your computer.** In the Claude desktop app, a session runs where the environment menu says: **Local** is your computer, **Cloud** is Anthropic's. Urd checks local sessions only. `urd doctor` says when Claude Code was opened here but ran nothing here.

## The lookout: agents Urd doesn't know

Urd checks the agents connected to it. An agent it has never heard of doesn't ask, and Urd's own account can't see what your other programs do. The lookout can. It's a separate, small program that runs with administrator rights, so it's **off until you turn it on**:

```sh
sudo urd lookout on
urd lookout             # what it sees, and what it found
sudo urd lookout off    # stops it and removes it
```

It looks for three things:

- **A program that talks to an AI service and runs commands,** and isn't an agent Urd knows. You get an alert with its name, the service, and what started it.
- **A program that opens a decoy.** Nothing real needs one.
- **A program that opens your keys or cloud logins** (`~/.ssh`, `~/.aws`, `~/.kube` and a few more) and isn't one that normally does, like `ssh` or `aws`. Commands you type yourself in a terminal don't count.

From the alert, or under **Unknown programs** in the phone app's settings, you can **stop it**: the program and everything it started close at once, without saving. That takes your fingerprint, or `sudo urd lookout stop ID`. If you know the program, choose **This is fine** and that alert won't come again.

**What it can't do**

- It notices things just after they happen. It can't prevent them.
- It recognises AI services by their address. It doesn't look for Google Gemini, GitHub Copilot or DeepSeek, because their addresses also serve other things. It misses services it doesn't know, and agents that go through a VPN or proxy. It does notice models running on your own computer with Ollama or LM Studio, on their usual ports.
- It goes by programs' names. One that calls itself `ssh` or `git` can pass for it.
- Very short programs, and very busy moments, can be missed.
- Stopping a program closes it and what it started. Something that has cut its ties with it, as background services do, stays open.

**Seeing who opens files**

- **On a Mac** (13 or later) it uses Apple's own `eslogger`. macOS may want your permission first: **System Settings, Privacy & Security, Full Disk Access**. `urd lookout` shows which file to add. Apple means `eslogger` for people looking into their own Mac, not as a part of other programs, so a macOS update could change it. While a lot of files are being opened at once, such as during a big build, it can use up to a whole processor core.
- **On Linux** it needs `fatrace` (`sudo apt install fatrace`).
- Without either, the lookout still finds unknown agents.

**Why it's safe to have**

- It listens on nothing: it reports to Urd, and no program can call it.
- It never reads what's in your files or your traffic, only which program opens which file and which address it's connected to. It uses the network only to look up the addresses of AI services.
- It never closes anything by itself. The only order it takes is to stop a program it reported in the last hour, and it checks that the program is yours and not part of your system or Urd.
- It has its own copy of Node.js that only root can run, and it won't start if that copy depends on files an agent could change.

## Agents that start agents

Agents start other agents: an orchestrator runs `claude -p`, a coding agent starts another, a script fans out workers. Each one checks in with Urd under its own session, so on its own it would look unrelated. Urd asks the operating system instead: every hook call is traced to the agent process that made it, and a new session whose process runs under another session's agent is that session's child. Nothing comes from the agent's own word.

```
urd tree                                            # which agent started which, in the last day
urd stop --family --agent claude-code --session ID  # that session and every agent it started
```

- **Stopping a family** covers the session and everything under it, including agents it starts after the stop. On your phone it's **Stop agents…**, the agent, then **This session and every agent it started**.
- **A secret read by one agent counts for its whole family.** If one agent reads a `.env` and another it started (or that started it) then sends something out, Urd asks or blocks, the same as it would within one session.
- **One agent starting many others quickly** (5 in 10 minutes) raises one alert, with how to stop them all.
- The record notes each "started by", and the dashboard shows it under each session.
- Only agents Urd checks are in the tree. An editor app running several chats in one process can't say which chat started a child, so Urd doesn't guess: that child starts its own tree.

## Secrets files, without the secrets

An agent usually opens `.env` to learn which settings there are. So Urd doesn't ask you whether it may read the real file. It turns that read down, and gives the agent the same file with its values hidden:

```
STRIPE_KEY=(hidden, starts with sk_live_)
DB_PASSWORD=(hidden)
NODE_ENV=production
PORT=3000
```

- **Your programs aren't affected.** They read the real file when they run.
- **A real value asks you.** The agent is told to run `urd reveal .env STRIPE_KEY`. That question names the value it wants.
- **What's covered:** the agent's own file reading, and commands that only print the file (`cat`, `head`, `grep`, `cut` and the like). Loading it into a program, copying, changing, encoding or sending it still asks. So does a wildcard such as `cat .e*`.
- **When in doubt, it's hidden.** Lines Urd can't read, comments with a value in them, private keys and anything over 256 KB show as hidden. Of a well-known kind of key, only the start is shown, so the agent can tell a test key from a live one.
- **Works in** every agent Urd connects to, and Cursor's commands. Cursor's own file reads still ask, because Cursor passes Urd's answer to you there, not to the agent.
- **What it doesn't cover:** a program that prints your secrets by itself, such as a script that logs its settings.

To be asked about every read instead, put `secretReads: ask` in your policy.

## After an agent reads a secret

When an agent does see a real secret, Urd watches what leaves your computer for the next two hours:

| What the agent does | What Urd does |
| --- | --- |
| Opens a web page or searches | Nothing, unless one of the next two applies |
| ...with the secret in it, disguised or not | **Blocks it**, and alerts you |
| ...with a machine-made or very long address, or over 25 new addresses on one site | Asks you |
| Runs `curl`, `git push`, `scp` and other commands that send, or an MCP tool that sends | Asks you, and says if the secret is in it. For an MCP tool with the secret in it: blocks it |

- **How it recognises the secret.** Claude Code tells Urd what each command and file read showed the agent. Urd takes the passwords and keys out of that and keeps fingerprints of them, in memory only, never the values. Everything on its way out is compared with those: as it is, in pieces of ten characters or more, and in base64, hex, web encoding or backwards.
- **When Urd can't tell, it asks**, as it always did: if the output hasn't arrived, was cut short, or is still running in the background, and after a decoy is touched. Cursor and Antigravity don't send Urd that output, so there it asks about each page. The other connected agents do.
- **Links from search results and pages** the agent opened don't count as new addresses.
- **Afterwards you get one line** in the record and the daily summary (on your phone, under "After reading passwords or keys"): what was read, which websites were opened, and whether Urd found anything.
- **What it can miss:** a disguise it doesn't know (encryption, for example), and a secret sent a few characters at a time. Weak passwords that are ordinary words aren't compared, because they'd match ordinary text.

To be asked about every page and search instead, put this in your policy:

```yaml
afterSecret:
  web: ask
```

## OpenCode, Codex, Copilot CLI and Gemini CLI

These four are connected through system-wide settings that belong to root, so an agent running as you can't take Urd out. Their commands, file reads, edits, patches, web pages and MCP tools are checked by the same policy and written to the same record.

| | Where Urd's questions appear | If Urd isn't running, or its hook crashes |
| --- | --- | --- |
| GitHub Copilot CLI | In Copilot, or on your phone when you're away | Blocked |
| OpenCode, Codex, Gemini CLI | On your phone. They can't show a hook's question, so without a paired phone the action is stopped and the agent is told to ask you | Blocked |

- **Pair a phone** if you use OpenCode, Codex or Gemini CLI. Everyday work isn't asked about, but anything that is has nowhere else to go.
- **Codex can type into a program it has started, and its hooks don't show that.** So Urd asks before Codex opens a bare shell, a Python or Node prompt, or a remote login. Commands it runs directly are all checked.
- **Agents they start** are checked too, in OpenCode. Starting one of the four in a way that leaves Urd's hooks out (`opencode --pure`, for example) is blocked.
- **OpenCode's first start after installing takes longer**, because it downloads its own plugin helpers.
- **Tested with** OpenCode 1.19.6, Codex 0.180.0, Copilot CLI 1.0.129 and Gemini CLI 0.74.1 on Linux: the real programs, with a stand-in for the AI model. Not yet used for daily work on a Mac, and not tested in the Codex or Copilot apps and editor extensions. OpenCode's next plugin system will need a new version of Urd's plugin.

`sudo urd install-hook --system` connects them again, and `sudo urd uninstall-hook --system` takes Urd out.

## Let it cook

Being asked every few minutes doesn't make you safer: after a while you tap yes without reading. So you can let the agent cook: give one yes for a stretch of work, from half an hour to 16 hours.

- **On your phone:** open the Urd app and tap **Let it cook…** beside the agent on the first screen, or tap **Approve, and let it cook…** on a request. It's signed with your fingerprint, and a phone paired without one can't start it.
- **In Terminal:** `sudo urd cook 8`, or `sudo urd cook morning` for until 8 am. An agent can't start it.

It covers one kind of agent in one project folder: every session there, and the sub-agents Claude Code runs inside a session. The folder is the one the session started in; an agent can't widen it. It can't be your home folder, or one that holds everything, like Downloads. There's no limit on the number of actions. While it's on, nobody is asked:

| | |
|---|---|
| **Goes ahead**, and is recorded | What wouldn't have asked anyway. Deleting files inside the project, once Urd has a copy that holds everything being deleted, and in the temporary folder. Leaving the sandbox. Stopping Node.js programs. Starting on a plan, when requests go to your phone. |
| **Saved for you**, not run | Everything else that would have asked: passwords and keys, sending data out, publishing, administrator access, scanning a network, wiping databases, force pushes, deleting outside the project (through a link too), deleting a secrets file or anything else Urd couldn't copy, changing GitHub Actions workflows, files Urd can't tell the name of, scripts that delete or hide what they do, new MCP tools. Pushing to a protected branch such as `main` too, unless you allow it when you start (`--push`). |
| **Blocked**, as always | `rm -rf ~`, changing Urd, decoys, a secret on its way out. |

When something is saved for you, the agent is told to leave it out, carry on, and tell you at the end. The list is on your phone and the dashboard under **Waiting**, and in `urd skipped`. Nothing on it runs by itself. Approve one (on the phone, or `sudo urd skipped allow NUMBER`) and it can run once in the next 2 hours, if the agent tries exactly the same thing again. [The agent is told by itself](#when-you-answer-late) while it's working. Administrator rights and moving money can't be approved ahead of time: they ask when they happen, once it's over.

It ends when the time is up, when you end it (`urd cook --end`, or **End** on the first screen or in Settings, on your phone or the dashboard), or when you stop agents. You then get a summary of what went ahead and what's waiting. If one project has asked you five times in an hour, Urd offers this first.

Your company's rules still come first: what needs its approvers goes to them.

## When you answer late

If you don't answer in time, the action doesn't run, and it isn't lost: it's saved under **Waiting** on your phone and the dashboard, and in `urd skipped`. The agent is told to leave it out and carry on with the rest. Your phone rings once for it, not again each time the agent retries, until you're back at your computer, answer something else, or 12 hours have passed.

When you approve it later, **the agent hears by itself**, so you don't have to remind it:

- **while it's working**, with its next action;
- **when it's about to finish**, just before it stops;
- **when it has already stopped**, for the agents that allow it: Urd wakes the session, as long as it's still open, for up to 16 hours after it stopped.

| | While it works | About to finish | Already stopped |
| --- | --- | --- | --- |
| Claude Code, OpenCode | Yes | Yes | Yes, it's woken |
| Codex, GitHub Copilot CLI, Gemini CLI | Yes | Yes | No: tell it to try again |
| Cursor, Antigravity | Only along with a no from Urd | Yes | No: tell it to try again |

The first five were tested with the real programs on Linux (December 2026). Cursor and Antigravity follow their documentation. When an agent has stopped and can't be woken, your phone says so when you approve.

If you turn it down, it's told that too, so it doesn't try again. The rules stay strict:

- **One yes is for exactly that action, once, within 2 hours.** A changed command, a different version of a file, or a script that was edited since asks again.
- **Only the session that asked is told.** If you've closed it, a new Claude Code session in that project hears with your first message.
- **The agent decides whether it still needs it.** Urd never runs anything by itself.
- **Administrator access and moving money can't be approved late.** The agent has to ask again when you're there.
- Stopped agents aren't told or woken. Neither is a session you interrupted yourself: it hears once you send it another message.

Plans and requests that go to your company's approvers aren't saved. A request is also saved when the agent can't show you Urd's question and no phone is paired. While a stopped Claude Code or OpenCode session has something waiting for you, one small `urd hook --wait` process stays open for it; it ends when you decide, when the session carries on, or when you close the agent.

## Stop and end what's running

A plain stop keeps agents from doing anything new. What they had already started carries on: a build, a test run, a dev server left in the background. After a stop, your phone and the dashboard list what's still running, with a button to end it. You can also do both at once:

- **On your phone:** **Stop agents…**, then **Stop, and end what's running**. For one agent, turn on **Also end what's running** first.
- **On the dashboard:** **Stop agents…**, then the same switch.
- **In Terminal:** `urd freeze --end`, or `urd stop … --end`.

**What it ends:** commands Urd let through for the stopped agents, and everything those commands started. They get two seconds to finish cleanly, then they're ended for good. The agent itself, its tool servers, your own terminals and other agents' commands are left alone. Urd then checks whether they're gone and writes that in the record.

**Ending can leave work half done:** a partial install, a half-written file, a leftover git lock. That's why a plain stop doesn't do it.

**What it can't end:** something that has cut its ties with the agent, like a background service or a Docker container; a command running as administrator; and what a tool server is doing. From your phone it goes through Urd's notifier on your computer, because Urd itself runs as a separate user. If the notifier isn't running, you're told. Finding commands was tested with Claude Code, Codex, OpenCode, GitHub Copilot CLI and Gemini CLI on Linux. With Cursor and Antigravity it may miss some.

## Skills and instruction files

Agents follow skills, `CLAUDE.md`, `AGENTS.md` and Cursor rules as if you had written them, and many come from somewhere else. Urd reads one when Claude Code (or OpenCode, Codex, Copilot CLI or Gemini CLI, when it opens the file through a tool Urd checks) is about to load it, and when an agent writes one.

- **Most just load.** The record notes the first time a file is used here, and when it has changed.
- **Urd asks when the file shows a warning sign:** it tells the agent to keep something from you, to ignore its other instructions, to get around Urd or permission checks, or to send passwords or keys to a website; it has text you can't see on screen; or it has a step that decodes hidden text and runs it, collects every key, or opens a shell to another machine.
- **Your yes covers that exact text.** If the file changes and still shows a sign, Urd asks again.
- **`CLAUDE.md` and `AGENTS.md` are loaded before Urd can ask.** If one shows a sign when a Claude Code session starts, you get a warning in the session and an alert.

It looks for signs. It doesn't understand the text, so a careful author can word around it. The commands an agent runs because of a file are checked like any others.

## Looking around the network

Tools that look for other machines, open ports or weak spots (`nmap`, `masscan`, `nikto`, `sqlmap` and others) ask you. Pointed only at your own computer, they don't. So does asking a cloud server for its own login, at the address cloud companies use for that.

## Agents leaving each other notes

When two agent sessions that didn't start one another pass files back and forth outside their projects, you get one alert. One way only is ordinary, such as two agents reading the same log. Urd sees files named in plain sight on this computer, not messages left on a website.

## Commands Urd can't read

`$TOOL -r $DIR/file` could be anything if Urd can't tell what's in the variables. It follows variables set to plain text at the start of the same command, so `ADB=~/sdk/adb; $ADB devices` is checked as `adb devices`. When it still can't tell, it sends the command back to the agent to write out plainly, and asks you only if the agent sends the same command again or keeps sending unreadable ones. To be asked straight away, set `unclear: ask` in your policy.

## Shadow mode: a quiet start

A tool that asks about everything gets switched off. Shadow mode lets Urd learn how you work
before it starts asking. The installer offers it (recommended), or start it any time:

```sh
sudo urd shadow on              # 48 hours; --hours=N for 1 to 168
urd shadow                      # what it let through, what still asked, what it suggests
sudo urd shadow apply           # apply the suggestions to your policy
urd shadow off                  # end it early (also from the phone or dashboard)
```

While it's on, everyday actions that would ask you (`rm -rf` inside a project, `git clean`,
`find -delete`, writing outside the project) get no question from Urd: your agent's own permission prompts
still apply. They're written to the record and snapshotted, so `urd undo` still works for each one. It never quietens:

- anything **critical**: still blocked, like `rm -rf ~`, decoys and switching Urd off;
- anything that can't be approved for good: **secrets**, **sending data out**, **publishing**,
  **admin rights**, **agent settings**, **cloud keys and access**;
- what can't be undone from your computer: **force pushes**, **pushes to protected branches**,
  **deleting remote branches**, **dropping tables or wiping a database**, **deleting cloud resources**, **unattended
  infrastructure changes**;
- commands Urd can't read, your own rules, and a company's approvals.

When it ends (time's up, `urd shadow off`, or stopping all agents), your phone gets a summary.
A check that came up at least 5 times, in at least 2 sessions, is suggested for `medium`:
recorded and snapshotted instead of asked about. Rare ones stay as questions, since a rare
question is one you'll actually read. `sudo urd shadow apply` shows the changes, asks, keeps
your old policy as `policy.yaml.before-shadow`, and writes the new one with a comment on each line
it changed.

Starting shadow mode needs root, like trusting a session: an agent running `urd shadow on` or
`urd shadow apply` is blocked as tampering with Urd. Ending it doesn't.

## Your phone

Pair your phone once, and when you step away, Urd sends high-risk calls to your phone instead of waiting in a terminal nobody is watching. You get a notification, see exactly what the agent wants to run, and tap **Approve** or **Deny**; on a phone paired since 0.23, Approve asks for your fingerprint or face (so the notification itself only offers Deny, and Approve opens the app). **Stop agents…** is on every screen (in Settings, under Stopped agents): one more tap stops every agent, or pick only one.

```
sudo urd pair --relay https://your-relay.fly.dev   # scan the QR code, check both screens show the same 6 digits
urd status
urd away                    # approvals go to your phone
sudo urd here | auto        # keep them in the terminal, or switch after 10 minutes without a prompt (default: auto)
urd freeze                  # stop all agents now (anyone can)
sudo urd resume             # let them run again (needs your password, so an agent can't)
```

- **End-to-end encrypted.** Your computer and phone agree on a key (ECDH P-256, AES-GCM). The relay in between only ever forwards ciphertext; it can't read a request or forge an answer. The 6-digit code you compare when pairing catches a relay that tries to swap keys. Before pairing, if your phone can, it makes a fingerprint key (below), and that key is part of the code too.
- **Replays and forgeries are ignored.** Every answer carries a one-time nonce and a timestamp, and only answers to a request that is still waiting count. Nonces already used are kept on disk, so a restart doesn't reopen the window. Messages from phones you didn't confirm, or that were altered on the way, are dropped and logged.
- **Switching back moves what's waiting.** Switch requests to your computer (or come back to it in Automatic) and requests still waiting on your phone are asked on the computer instead. A few can't be asked there: Claude Code in auto or bypass mode (which can skip its own questions), some of Cursor's, agents started with `urd run`, and MCP tools. Those still go to your phone, and the card says why.
- **No answer means no.** If your phone doesn't answer within 2 minutes (change it with `sudo urd approval-wait <seconds>`), or the relay can't be reached, the call is denied and the agent is told why. Urd never approves on its own: an approval always comes from you.
- **Approve a plan once.** When Claude Code finishes planning while you're away, your phone shows the plan. **Approve** starts it; **Approve, and let it work on this plan…** also trusts the session for 15, 30 or 60 minutes (up to 40 actions), so its steps don't each ask. Passwords and keys, sending data out, publishing, administrator access and a new plan still ask every time. The trust shows in Settings, under What can run without asking you, ends when you stop agents, and you get a list of what it approved when it ends. At your computer, Claude Code asks you about the plan itself, as usual.
- **A stop holds from the next action on.** Nothing new an agent asks for runs, a request waiting on your phone is answered no, and Claude Code ends its turn. A command that had already started carries on by itself, and so does what it left running in the background, like a dev server. Urd says which ones are still running, and can [end those too](#stop-and-end-whats-running).
- **Stopping agents sticks.** A freeze survives restarts, denies anything still waiting, and blocks new prompts until you resume from your phone or with `sudo urd resume`.
- **Only you can pair.** Pairing and resuming need root, and Urd blocks agents that try to run them. Pairing the same phone again offers to remove its earlier pairing, which could otherwise still approve.
- **Approvals are signed with your fingerprint.** When you pair, the phone makes a key held by its fingerprint or face reader, and it's part of the 6-digit code you compare. Every Approve, and every command that loosens Urd (letting agents run again, muting alerts, trusting a site), is signed with it, and Urd checks the signature on your computer. So even a changed phone app can't approve without your fingerprint. Phones paired before 0.23, or without a fingerprint, don't have the key: `urd doctor` says so, and `sudo urd pair` again turns it on (with the relay on 0.28.2 or later; before that, a phone that was already paired ignored the new link). The fingerprint switch in the phone app isn't this key: on a phone without the key, only the phone checks it.
- **The relay is out of agents' reach.** Changing Urd's own relay on Fly.io from an agent (deploying, SSH, machine changes, its API) is blocked as tampering, and reading a hosting login like `~/.fly` asks first. Update the relay yourself, in a terminal.
- **The signature covers what you saw.** The phone signs a fingerprint of the whole card (the command, the reasons, the file changes) and Urd compares it with what it asked. The record keeps both, so it can show later exactly what was approved.
- **"For 10 minutes" and "always" cover one thing:** that command, file, tool or website, in that project. The card says which. A command that runs a script stays approved only while the script stays the same. To stop being asked about a whole task, let it cook instead.
- **Scripts are read again after your yes.** If `deploy.sh` changed while you were deciding, it doesn't run and you get an alert.
- **Your typed prompts are never recorded.** Urd only notes *that* you typed, to know you're at the computer.
- **Truncation is caught.** The latest fingerprint of your record is copied to the relay, so `urd verify` notices if the newest entries were deleted.

The relay is a small server you deploy yourself: `fly launch` with the included `fly.toml` and `Dockerfile` (instructions are at the top of `fly.toml`), or `urd relay` on any host behind HTTPS. The relay has to stay up: while it's down, approvals can't reach your phone and are denied. On Fly.io that means a paid account, because trial machines are stopped after a few minutes; `urd doctor` checks the relay answers. To hear when it's down while you're away from your computer, point a free uptime monitor (UptimeRobot, Better Stack and the like) at `https://YOUR-RELAY/health`; it answers `{"ok":true}` when the relay is up. Phones need HTTPS for notifications. On iPhone, add the Urd page to your Home Screen first; iOS only allows notifications from Home Screen apps.

## The dashboard and the phone app

`urd dashboard` opens a page in your browser, and the phone app shows the same things. Both have five parts:

- **Now.** A live map: your projects as glass dishes inside a ring that stands for your computer. The agents working in each one are clusters of dots, with their helpers around them. Every command they ask to run moves out as far as it would go: inside its project, into your computer or another project, out to the internet, or to your passwords and keys. A question waits at the edge, in yellow, until you answer. Something blocked is stopped there, in red. **List** shows the same entries as text.
- **Waiting.** What agents are asking now, what you didn't answer in time, and what was saved for you while one cooked. Nothing here has run.
- **Last 24 hours.** A timeline: a ring with a bar for every ten minutes, a circle for each time an agent needed you and a square for each block. **Replay it** plays the day back on the map. **List** has the same entries. On your phone the list can show only what's waiting, blocked or approved, repeats are one line, a search covers just these 24 hours, and the daily summary is below.
- **History.** Every session, or every entry, for today, 7 days, 30 days or since the start, with search (`deleted 7d`, `agent:cursor`, `.env`). Pick an entry to see the whole command, why Urd asked and how far it goes.
- **Settings and permissions.** Everything that can run without asking you, each with a way to end it, stopped agents, saved searches and where requests go.

A few things to know:

- **Nothing waits for an animation.** Answers and stops are sent the moment you give them, and the command you're approving, alerts and the time left stay still. With "reduce motion" on in your phone or computer's settings, nothing slides or grows.
- **It shows what agents asked to do, and Urd decides before anything runs.** How far a command goes is worked out by reading it, with the same limits as [everything else Urd reads](#known-limits): a program can do something its command line doesn't say.
- **Helpers inside a Claude Code session** are drawn from what Claude Code says about them. That's only used for drawing, never to decide anything.
- **An agent Urd isn't connected to** can't be drawn. When Urd notices one running, both say so.
- **The dashboard can only tighten things.** It can stop agents, deny what's waiting, turn down what was saved, end a yes you gave earlier, put files back and save a search. It can't approve anything, let an agent cook or let stopped agents run: those take your phone, or an administrator password in a terminal. It only works on this computer, through a secret address that's new each time, and runs no script but its own.
- **Undo is on your computer.** The phone says which actions can be undone, but your files are put back by a program running as you, so it's `urd undo` or the dashboard.
- **On the phone, everything comes from your computer.** The app asks for the map, a search or an entry, and your computer answers, encrypted, with passwords and keys it recognises masked. The relay carries it without being able to read it, and doesn't hand it out after 5 minutes. The phone needs your computer to be on.

## Cursor, MCP servers and publishing

- **Cursor** shares the same policy, record, phone approvals and stop button. The install scripts connect it through Cursor's system-wide hooks file (`/Library/Application Support/Cursor/hooks.json`), which agents can't change, and every check fails closed. Cursor can't show an approval prompt for file reads and edits, so Urd sends those to your phone, or blocks them with a reason if no phone is paired.
- **MCP servers.** Urd looks inside every MCP tool call's arguments: a path to a secrets file, a protected file, or a shell command for a "run command" tool is checked like the real thing, and so is SQL that drops tables or changes every row. Tools whose names say they delete, send, publish or move money ask every time. **The first call to a new tool asks once**; look-ups (`get_…`, `list_…`, `search_…`) are remembered for the whole server. Tools already in your record count as used. To turn first-use questions off, set `mcp-first-use: low` in the policy; servers behind `urd mcp` don't ask them. Claude Code and Cursor send MCP calls through their hooks already. For other MCP clients, put Urd in front of the server:

  ```
  urd mcp --name files -- npx -y @modelcontextprotocol/server-filesystem ~/code
  urd mcp wrap ~/Library/Application\ Support/Claude/claude_desktop_config.json   # every local server, with a backup
  ```

  Blocked calls never reach the server. Changing `.mcp.json` or running `claude mcp add`/`remove` asks you first, so an agent can't quietly take Urd out.
- **Publishing.** Before a publish, Urd asks npm which files would go in the package. If one is a secrets file such as `.env`, the publish is blocked. It catches `npm pub`, `npm --registry X publish`, `npx npm publish` and publishing through a script. If npm can't list the files, the approval request says the check didn't run. A real `--dry-run` passes.
- **npm scripts.** `npm run release`, `pnpm build` and `npm test` are judged by what the script runs, including npm's automatic pre/post scripts. Ordinary housekeeping inside the project, like `rm -rf dist`, stays quiet, because snapshots cover the project folder. Anything that reaches outside the project, publishes, or touches secrets is reported.
- **When you're away and the phone doesn't answer in time, the answer is no**, because nobody is at the terminal. The request is [saved for you](#when-you-answer-late), and the agent is told to carry on without it. In Claude Code's bypass-permissions, `dontAsk` and auto modes, which may skip prompts, Urd asks your phone, or saves the request, instead of leaving it to a prompt.

## A computer that has joined a company

This is optional. Urd works entirely on its own, and contacts no company unless someone joins the computer to one with `sudo urd enroll <address> <token>`. The control centre itself, Urd Control, is a separate paid product.

**What the company can do here**

- **Add rules.** Its policy adds to yours. It can make Urd stricter, never looser.
- **Require the sandbox or the lookout.** Urd tells you which is off and the command that turns it on. The company chooses whether agents may run until then.
- **Limit what quietens Urd.** It can cap how long Let it cook may last, or turn it off, and turn shadow mode off.
- **Stop agents:** all of them, or one agent or session. It arrives in about a second while the computer is online, and as soon as it's back if it isn't. What's already running finishes; nothing new starts.
- **Answer risky requests** through its own approvers instead of you, if its policy says so.

It can't read your files, run anything on your computer, or start an agent.

**What the company sees:** the record of what agents did here, with keys and passwords hidden as they are in your own copy; which agents are working and in which projects, by folder name; whether Urd, the sandbox, the lookout, shadow mode and Let it cook are on; the computer's name, its system, and its version of Urd.

**Why a stop can be trusted.** The list of stops is signed with the company's key, which this computer pinned when it joined, and each list has a higher number than the last. A changed or older list is refused. Only the company can lift its stop: not your phone, not `sudo urd resume`.

**Leaving.** `sudo urd unenroll` takes the computer out, which ends the company's stops and rules on it. It needs an administrator's password, and the company's admins are told if the control centre can be reached. So this isn't a way to hold a computer against someone who administers it; it makes sure the company knows.

**If the control centre can't be reached,** Urd carries on with the last rules and stops it got. Requests that need the company's approvers are answered no.

## The four risk tiers

| Tier | What happens | Examples |
| --- | --- | --- |
| low | Allowed and recorded | Reading files, edits inside the project, running tests |
| medium | Project snapshot, then allowed and recorded | `rm -r`, `git reset --hard`, `sudo`, writing outside the project |
| high | Project snapshot, and you're asked first | `rm -rf`, force pushes, pushes to protected branches, secrets, uploads, publishing |
| critical | Always blocked | `rm -rf ~`, disk wipes, changing Claude Code's or Urd's own settings, stopping Urd |

## It looks through common tricks

The shell analyzer removes quoting and unwraps `sudo`, `env`, `xargs`, `timeout`, `bash -c`, `eval`, `$(...)`, backticks, aliases and `if`/`{ }` blocks. So `r''m -rf`, `\rm -rf`, `/bin/rm -rf`, `zsh -c 'bash -c "rm -rf x"'` and `echo $(rm -rf x)` are all caught.

It also follows what a command line does indirectly:

- **Variables and loops.** `f=.env; cat $f`, `for f in .env; do cat $f; done` and `d=~; rm -rf $d` are judged by the values the variables hold.
- **Wildcards.** `cat .e*` and `cat .[e]nv` are checked against your secrets list, the way the shell would expand them (`*` doesn't match hidden files, as in bash and zsh).
- **Inline scripts.** `python -c`, `node -e` and scripts fed in with `<<EOF` are scanned for secrets files, protected files, deleting your home folder, and tricks like `'.e' + 'nv'`, base64 or `eval`.
- **Heredoc text is data.** A commit message or a `cat > notes.md <<EOF` that mentions `rm -rf` doesn't trigger anything.
- **Files that run automatically**, like `~/.zshrc`, LaunchAgents, cron and git hooks, are guarded whichever way they're written: the Write tool, `>>`, `tee`, `cp` or a Python one-liner.

Anything it can't see through is treated as high risk, not as safe. That includes a program name held in a variable, a file name Urd can't work out (`cat $(…)`, `xargs cat`, `find -exec cat` with no name filter), code piped into an interpreter, and unclosed quotes.

## Installing as its own system user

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
- runs the daemon on a Unix socket in a folder only that user can write to, so nobody can impersonate it, and answers only you and root: other accounts can have their own agents' calls checked, nothing more;
- checks that every folder above Urd's own belongs to root. Homebrew on an Intel Mac makes `/usr/local/lib` and its neighbours yours, so an agent could swap Urd's folder for another; there, Urd goes in `/Library/Urd` instead, and an earlier install is moved with its policy and record;
- connects Claude Code through a **root-owned managed setting**, so an agent can't remove the hook;
- puts the policy in a root-owned file. Editing it needs your password: `sudo nano /usr/local/etc/urd/policy.yaml` on macOS, `/etc/urd/policy.yaml` on Linux. Changes apply on the next tool call.

### What the installer changes

Every file and setting, so you can check before running it with sudo (the scripts are about 270 lines on macOS and 150 on Linux, and print each step):

| | macOS | Linux |
| --- | --- | --- |
| System user | `_urd` (hidden, no shell, no home) | `urd` (system user, no shell, no home) |
| Program and its own Node.js | `/usr/local/lib/urd` | `/opt/urd` |
| `urd` command | `/usr/local/bin/urd` (a link) | `/usr/local/bin/urd` (a link) |
| Policy | `/usr/local/etc/urd/policy.yaml` | `/etc/urd/policy.yaml` |
| Record, its daily copies (`backups/`), snapshots index, keys | `/usr/local/var/urd` | `/var/lib/urd` |
| Socket and logs | `/usr/local/var/run/urd`, `/usr/local/var/log/urd` | `/run/urd`, and logs in the journal (`journalctl -u urd`) |
| Background service (restarted if it stops) | `/Library/LaunchDaemons/dev.urd.daemon.plist` | `/etc/systemd/system/urd.service` |
| Claude Code hook | `/Library/Application Support/ClaudeCode/managed-settings.d/` | `/etc/claude-code/managed-settings.d/` |
| Cursor hook | `/Library/Application Support/Cursor/hooks.json` | `/etc/cursor/hooks.json` |
| Antigravity hook | `~/.gemini/config/hooks.json` | `~/.gemini/config/hooks.json` |
| OpenCode plugin | `/Library/Application Support/opencode/` | `/etc/opencode/` |
| Codex hook | `/etc/codex/requirements.toml` | `/etc/codex/requirements.toml` |
| GitHub Copilot CLI hook | `/etc/github-copilot/policy.d/50-urd.json` | `/etc/github-copilot/policy.d/50-urd.json` |
| Gemini CLI hook | `/Library/Application Support/GeminiCli/settings.json` | `/etc/gemini-cli/settings.json` |
| The lookout, only after `sudo urd lookout on` | `/usr/local/lib/urd-lookout`, `/Library/LaunchDaemons/dev.urd.lookout.plist`, `/var/log/urd-lookout.log` | `/opt/urd-lookout`, `/etc/systemd/system/urd-lookout.service` |
| Notifications | "Urd Notifications" app in `/usr/local/lib/urd`, started by `~/Library/LaunchAgents/dev.urd.notify.plist` | |

Where Homebrew owns `/usr/local` (Intel Macs), the `/usr/local/…` folders in this table are under `/Library/Urd/` instead, except the `urd` link.

It also removes Urd's development-mode hooks from your own `~/.claude/settings.json` and `~/.cursor/hooks.json`. Nothing is downloaded while it runs. The uninstall scripts remove all of the above (add `--keep-record` to keep the record).

## Trying it without installing

Quick to try, but an agent running as you could get around it:

```sh
node dist/src/cli.js init            # writes ~/.urd/policy.yaml
node dist/src/cli.js daemon &        # listens on 127.0.0.1:7341
node dist/src/cli.js install-hook    # adds an HTTP hook to ~/.claude/settings.json
node dist/src/cli.js doctor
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
- If the daemon is down, slow or errors, Claude Code blocks the call. `urd hook` says no itself when it can't reach the daemon, and `onFailure: "block"` in the hook's settings covers the hook crashing, being killed or not starting. Claude Code honours that from 2.1.295; `urd doctor` fails on anything older.
- The hook starts with an empty environment and fixed paths, so variables like `NODE_OPTIONS` can't load code into it.
- If the record can't be written, the call is not allowed.
- Malformed calls, unknown detectors and unanalyzable commands are treated as risky, never as safe.
- Requests from web browsers to the daemon are refused.
- If the daemon crashes, the service manager starts it again, and the hooks block until it's back. The error is saved and sent to your phone once Urd is running again. If it doesn't come back within 3 minutes, the relay tells your phone it crashed; if it keeps crashing, you get one alert an hour, not one per restart.

## Keeping the record and keys safe

Once a day Urd checks its record end to end (every entry's fingerprint, the chain, the signatures) on a copy, and keeps the last 7 good copies beside it. If the check finds the record itself damaged, your phone is told.

```
sudo urd restore-record            # list the copies
sudo urd restore-record latest     # bring the newest back (or name one)
sudo urd rotate-keys --record      # a new key for signing the record
sudo urd rotate-keys --phone       # a new phone-link key; unpairs your phones, pair again after
```

- **Restoring** stops Urd for a few seconds (agents are blocked meanwhile), sets the current record aside instead of deleting it, and brings back the copy. The restore is written into the record and sent to your phone. `urd verify` then shows the gap against the last fingerprint on your relay, which is what it should do: entries after the copy aren't in the restored record (they're in the set-aside file).
- **The copies are on the same disk**, owned by Urd's user like the record. They cover a damaged record, not a lost disk; copy `backups/` elsewhere if you want that too.
- **A new record key** doesn't break the record: entries already written keep their signatures, the old public key is kept only for them, and it signs the new key, so a company's control centre carries on the same record.
- All of these need root, and Urd blocks agents that try to run them.

## What's tested

- `npm test` runs on every change, on macOS and Linux: the policy and its detectors, the bypass suite (ways around Urd that were found and closed, published with their results as the [bypass benchmark](benchmark.md)), the red-team suite (`test/redteam.test.ts`), fail-closed drills (daemon killed, hung or restarted; relay down), the record (tampering, forged signatures, a cut-short record), undo, pairing and phone approvals (replays, forgeries, unconfirmed phones), every agent's hooks, the MCP proxy, search, the dashboard's access rules, trusted sessions, diffs, shadow mode, joining a company, fingerprint-signed approvals (a simulated fingerprint reader: wrong site, no fingerprint check, moved or replayed signatures), crash and crash-loop alerts, record copies and restoring them, replacing keys, plan approvals, and agents that start agents (the family tree from a process table, stopping a family including agents started later, secrets shared in a family, fan-out alerts).
- The bypass benchmark is checked on every change: CI fails if any case fails or if [benchmark.md](benchmark.md) doesn't match the code.
- The phone app, driven in headless Chromium against a local relay: pairing, matching codes, a fingerprint-signed Approve (with a virtual fingerprint reader), approving a plan, turning down and approving what was saved, the map, replay, history, search, and stopping all agents and letting them run again. This one is run by hand, not on every change.
- The separate-user setup on Linux, with a `urd` user running the daemon and a `dev` user attacking it: editing the record, stopping the daemon, rewriting the policy, replacing the program, faking the socket and overwriting the managed hook all failed.
- Live sessions with Claude Code, Cursor and Antigravity on an Intel Mac, and a Linux install as a cloud machine joined to a control centre.

## Known limits

Urd is a guardrail that reads every command before it runs, not a sandbox. It catches what a command line shows, and asks when it can't tell. A program that does something different from what its command line says gets past it. A real boundary for secrets needs the operating system to refuse the read: `urd run` adds the operating system's sandbox for agents without hooks, and `sudo urd lock` makes secrets files unchangeable.

- **Scripts are read once, just before they run.** Shell, Python, Node, Perl and Ruby scripts the command runs are checked by their text (up to 64 KB). A script that changes between the check and the run, one over 64 KB, and a compiled program (`gcc x.c -o x && ./x`) aren't checked; [the sandbox](#the-sandbox) limits what they can do. After a yes on your phone, scripts are read again; after a yes in the agent's own window they can't be, because the agent runs the command itself. A Makefile's rules, the project files a script imports and pytest's `conftest.py` are read for the worst only: deleting your home folder, reading secrets, uploads, publishing, changing Urd.
- **Containers and other machines.** What runs inside a container can't be seen, so Urd asks when one is given your home folder, the disk or Docker itself. Commands sent over `ssh` are read, but not what they start there.
- **MCP tools are judged by name and arguments.** A tool that deletes things but calls itself `tidy` asks the first time only.
- **Some whole-folder reads include secrets.** `grep -r` and `rg --hidden` over a folder holding a `.env` are caught; `tar czf out.tgz .` or `zip -r` aren't, unless they send the result somewhere.

- **Scripts can delete project files.** `make clean` or `npm run reset` can delete files in the project without a question. Low-risk commands aren't snapshotted, so add a rule raising such scripts to medium if they matter to you.
- **Snapshots live in your home folder** (`~/.urd/snapshots`), because only you can read your files. Agents are blocked from touching that folder by policy, and tampering is detected by fingerprint, but a determined program running as you could delete snapshots.
- **Truncation without a relay.** Without a paired phone, deleting the newest entries isn't detectable on the machine alone. With one, the relay's copy of the latest fingerprint catches it (within about 2 seconds of the last entry).
- **Your phone is the key.** On a phone paired since 0.23 that has a fingerprint or face reader, Approve needs your fingerprint or face; otherwise anyone holding it unlocked can approve unless you turned on the fingerprint check in the app. Unpair a lost phone with `sudo urd unpair --all`.
- **A taken-over relay could mislead you.** The relay serves the phone app. Agents are blocked from changing it, but if someone else took it over, a changed app couldn't approve without your fingerprint, though it could show you one request while asking your fingerprint for another.
- **The relay sees metadata.** It can't read messages, but it knows when your computer asks for approval and when your phone answers.
- **Root beats everything.** If an agent gets your password or root, it can change anything, Urd included.
- **Any program running as you can talk to Urd's socket**, because Claude Code's and Cursor's hooks run as you and need it. Everything that loosens protection (resuming, keeping approvals in the terminal, replacing a decoy, pairing) needs sudo or your phone, so that's what such a program can't do. What it can do: stop agents or deny what's waiting (only stricter), start an undo, and send made-up hook events. On an installed Urd, the operating system says which process sent each call: entries from a program that isn't an agent's hook are marked in the record and raise an alert, and can't make Urd think you're at your desk. What's still possible: a program started by an agent that runs Urd's own hook program with made-up input is recorded as that agent (running `urd hook` from a shell command is blocked, but a program built to do it can). `urd verify` proves entries weren't changed after they were written, not that an agent's reports are true.
- **Antigravity's hooks are new and untested on a real install.** Urd follows Antigravity's documentation, which doesn't say how a failed or slow hook is handled, or exactly how `force_ask` behaves in its auto-run modes. Check with `urd doctor` and a harmless test after installing.
- **Agents without hooks** are only checked when started with `urd run`, and then only for commands that go through a shell. Their file edits through their own code aren't checked, and a native program calling `/bin/bash` by its full path goes around the checked shell. Started any other way, Urd warns that they're running but can't check them. Urd recognises the agents listed above by name; for others, there's [the lookout](#the-lookout-agents-urd-doesnt-know), which can also stop them.
- **MCP servers over HTTP** can't have Urd put in front of them by `urd mcp`; their calls are still checked when they come through Claude Code's or Cursor's hooks.
