# Changelog

What changed in each version of Urd, newest first.

## 0.39.0: answer late, and the agent still hears

- **A request you miss is saved, not lost.** It waits for you under **Waiting**, whether or not you let the agent cook, and the agent carries on with the rest. Your phone rings once for it, not every time the agent tries again.
- **The agent hears your answer by itself.** Approve something hours later and it's told while it works or just before it stops: Claude Code, OpenCode, Codex, GitHub Copilot CLI, Gemini CLI, Cursor and Antigravity. Claude Code and OpenCode are even woken if they had already stopped; for the others your phone says to tell them. A no is passed on too. One yes still covers exactly that action, once, for 2 hours. [How it works, for each agent](docs/how-it-works.md#when-you-answer-late).
- **Stop, and end what's running.** A stop never cut off a command that had already started. Now you can see what's still running after a stop and end it, or do both at once, from your phone, the dashboard or `urd freeze --end`. [What it ends and what it can't](docs/how-it-works.md#stop-and-end-whats-running).
- **Where an agent can't show Urd's question and no phone is paired,** the request is saved for you to approve instead of only being refused.
- **Let it cook is on the first screen** of the phone app, beside each agent at work, with the time left and **End** while one cooks. The dashboard has it too, and shows how to start it: starting still takes your fingerprint or an administrator password.
- **A later yes to a file change, a website or a tool is for exactly the one you saw.** Before, a yes to a saved file change covered any change to that file.
- **Fixed: a background task finishing in Claude Code counted as you being at the computer,** so in automatic mode requests could go to the computer while you were away.
- **The phone now says what a plain stop does.** Nothing new runs, and what had already started carries on. It used to say that what agents were doing ends, which wasn't true.
- Update with the installer and restart your agents: there are new hooks. Deploy the relay again for the phone app's changes.
- Stopping Urd just after it was busy could end with an error about the record, once everything was already saved. Fixed.

## 0.38.1: ready for npm

- **The npm package adds `urd-setup`, not `urd`.** `npm install -g @urd/urd && sudo urd-setup` installs Urd, and the same two commands update it. Before, npm stopped with an error where Urd was already installed, or put its own copy in place of the installed `urd` command. From a source folder, nothing changes.
- **Setup uses the Node.js it's running on.** Before, it looked for one again and could pick Homebrew's, which can't be copied, even with a good one in use.
- An agent that runs `urd-setup` is blocked.
- `--shadow` and `--no-shadow` work on a Mac.
- Every change to Urd is now tested by installing its package on macOS and Linux, then updating it.

## 0.38.0: your company can stop agents too

For computers that have joined a company's control centre. If yours hasn't, nothing changes: Urd still works entirely on its own, and talks to no company.

- **A company can stop agents from its control centre:** every agent on every computer, one computer, one agent on it, or one session. It arrives in about a second. What an agent has already started runs to its end; nothing new starts, and questions still waiting are answered no. You see who stopped them and why, on the dashboard, on your phone and in `urd status`.
- **Only the company can lift its stop.** Your phone and `sudo urd resume` can't. Each list of stops is signed with the key your computer pinned when it joined, and numbered, so nobody in between can make one up or bring an old list back. A stop holds across restarts.
- **A company policy can now require the sandbox and the lookout,** limit or turn off Let it cook, and turn off shadow mode. If something required is off, Urd tells you the one command that turns it on. The company chooses whether agents may run until then.
- **Leaving is said out loud.** `sudo urd unenroll`, and uninstalling Urd, tell the company's admins. Before, the computer only went quiet.
- **Company rules arrive within seconds** rather than at the next check-in.
- What the company sees grew a little: which agents are working and in which projects (by folder name), and whether the sandbox, the lookout, shadow mode and Let it cook are on. [The whole list](docs/how-it-works.md#a-computer-that-has-joined-a-company).

## 0.37.1: joining a company keeps your own settings

- **Fixed: joining a company's control centre could drop four of your own settings.** If your policy said to always ask about unclear commands (`unclear: ask`), leaving the sandbox (`leavingSandbox: ask`), reading secrets (`secretReads: ask`) or the web after a secret (`afterSecret: web: ask`), a computer with a company policy went back to Urd's defaults for them. Your settings now always stay. Computers that haven't joined a company weren't affected.
- A company policy can turn those four on for every machine. It can't turn them off.

## 0.37.0: a lookout for agents Urd doesn't know

- **The lookout** (`sudo urd lookout on`): a separate, small program with administrator rights that watches for what Urd itself can't see. It's off until you turn it on, and one command removes it. It alerts you when a program Urd doesn't know talks to an AI service and runs commands, when a program opens a decoy, and when one opens your keys or cloud logins without being one that normally does. It works after the fact and can miss things: [what it sees and what it can't](docs/how-it-works.md#the-lookout-agents-urd-doesnt-know).
- **Stop an unknown program from your phone,** with your fingerprint, or with `sudo urd lookout stop ID`. It and everything it started close at once. If it comes back by itself, you're told. **This is fine** ends the alerts for a program you know.
- **Unknown programs** in the phone app's settings and on the dashboard list what the lookout found.
- **The installer checks your Node.js before touching anything.** Homebrew's can't be copied to a safe place, and an update with it could leave Urd not working. The installer now stops first and says what to do.

## 0.36.0: a sandbox for more agents, and smaller yeses

If the sandbox is on, it covers these agents as soon as you update. `urd sandbox` shows which.

- **The sandbox now covers OpenCode, Codex, GitHub Copilot CLI and Gemini CLI** as well as Claude Code. Just before one of their commands runs, Urd changes it to the same command inside Urd's own sandbox. Tried with each of the real programs. If one ever stops running its commands there, you get an alert.
- **Leaving the sandbox: one yes for each program, not for everything.** A yes used to let an agent run any command outside the sandbox in that project for 24 hours, if Urd found nothing wrong with it. Now it covers the programs you were asked about: `adb`, or `npm run deploy`. Expect a few more questions in your first hour in a project, then the same quiet. Let it cook works as before.
- **Cursor and Antigravity:** when one says a command will run outside its own sandbox, Urd asks you, the same way.
- **Programs Urd can't read** (built ones, and scripts over 64 KB, in the project, a temporary folder or Downloads) run freely inside the sandbox. Outside it, or without one, Urd asks first. This applies to every agent.
- `urd sandbox` lists what may leave today, and `urd doctor` tries Urd's sandbox to make sure it holds.
- Yeses from before the update don't carry over: you're asked again.

## 0.35.1: a key where a name should be

- **When an agent is shown a secrets file with its values hidden, a key written where a setting's name belongs is hidden too.** If it looked regular enough, it could be shown before. That's rare: it needs a line like `<the key>=1`. Found by our own test of random files.

## 0.35.0: firmer ground

Nothing new to see: this makes Urd ready for what's next.

- **Checking the whole record no longer holds up your agents.** Checking it (which an open dashboard does regularly), the daily copy, reports, and adding up long stretches of time used to run on the thread that answers agents, so all of them waited: 3.5 seconds with 200,000 entries in our test. They now run beside it. In the same test the slowest agent check during a full check of the record took 20 ms. If such a check can't be done, Urd says so; it never reports the record as intact.
- **The dashboard checks a big record less often:** it waits at least 20 times as long as the last check took.
- **Urd no longer depends on Perl** to tell which program is calling it. If your computer doesn't have it, macOS's own osascript or, on Linux, Python is asked instead. `urd doctor` says when that's so.
- **A copy of the record that was cut short** (Urd stopped partway) is cleaned up at the next one.
- **For contributors:** the daemon was one function of about 2,700 lines. It's now a short `server.ts` that starts eleven parts in `src/daemon/`, and what they share is written down in `context.ts`. The code was moved, not rewritten.

## 0.34.1: Map and Timeline

- The live view of your agents is called **Map**, and the ring of the last 24 hours is called **Timeline**. Both were "Picture". **List** still has the same entries as each.

## 0.34.0: it moves

Update the relay too (`fly deploy`): it serves the phone app.

- **The phone app and the dashboard respond to you.** The highlight flows to the tab you choose, and you can slide it with a finger. Settings opens out of its button. Drawers spring up, follow your finger and close when you flick them away. A card grows into the page it opens. Approving draws a fingerprint, then a tick once it's sent; something you turn down breaks in two, like a blocked command in the picture. Lists slide into their new order, switches stretch, search grows out of its button, and the 24-hour ring and the history chart arrive.
- **Nothing waits for it.** Answers and stops are sent the moment you give them. The command you're approving, alerts and the time left stay still. If your phone or computer is set to reduce motion, all of it is off.
- **The picture is far lighter to draw,** about 17 times in our test, and it holds still for a moment while something bigger moves.
- **The browser's own pop-up questions are gone** from the phone app. "Always allow", "Trust this session", "Let all agents run again" and "Unpair" ask in Urd's own drawer.
- Settings on your phone can start Urd with the list instead of the picture.

## 0.33.3: room to breathe

- **On your phone, the picture fills the space** between the top and the buttons, instead of sitting high with a gap under it.
- **The website's pictures of Urd match the new design:** the questions, the phone, the alert about many agents, and the image shown when you share the link. A test now checks that the questions use Urd's own words.

## 0.33.2: a list you can manage

On your phone:

- **Last 24 hours:** show only what's waiting, blocked or approved. The same thing asked several times is one line that opens. The list starts short, with **Show more**. It has its own search, for just those 24 hours.
- **Search is on every screen,** with the button at the top.
- **"Stop…" is now "Stop agents…",** here and on the dashboard. In Settings it's under Stopped agents instead of floating over the page.

## 0.33.1: easier to see, easier to read

- **In the picture, moving commands and their labels are always in front of the glass.** They were drawn behind it, so its ribs covered them. The phone also labels two at a time instead of one. This is in the phone app, the dashboard and the website.
- **On your phone, a daily summary sent by an older Urd is laid out too,** from the record, instead of showing as one long text. What Claude wrote is one tap away.

## 0.33.0: see how far every command goes

A new dashboard and a new phone app, in dark glass. Update the relay too (`fly deploy`): it serves the phone app.

- **The picture.** Your projects are dishes inside a ring that stands for your computer, with the agents working in each. Commands move out as far as they'd go: inside the project, into your computer or another project, to the internet, or to your passwords. What needs you waits at the edge, and what's blocked is stopped there. Several projects and swarms of agents fit, and you can look inside one. **List** has the same entries. [How to read it](docs/how-it-works.md#the-dashboard-and-the-phone-app).
- **Last 24 hours, with a replay.** A ring of the day, then the same day played back on the picture, stopping at what mattered.
- **On your phone:** Now, Waiting, 24 hours and History, with Settings behind the button at the top. A request shows how long is left before you open it, and tapping a notification opens that request. History has sessions, a chart and search. Everything the old app did is still there.
- **Stop one agent or all of them** from every screen, with a second tap to confirm.
- **Fixed:** in the dashboard, ending Let it cook and removing something saved for you failed with an error since 0.31.0. Both work now.
- **Fixed:** an alert could be added twice on the phone when two checks for messages ran at once.
- The dashboard page now refuses any script or style that isn't one of its own files.
- The phone app works with an older Urd on your computer, without the picture and with a simpler history.

## 0.32.1: a daily summary you can read

- **On your phone, the daily summary is laid out instead of one long paragraph:** the one thing to know, the day's numbers, and up to three things worth a look. What Urd blocked, where agents worked, and what happened after a password was read are one tap away.
- **Repeats are counted once.** Fourteen new websites are one line, and so are five alerts about the same thing. The most serious comes first.
- **The numbers say who decided.** Things that went ahead because of Let it cook, a trusted session or an earlier yes were counted as "approved by you", and things saved for you as "denied". They have their own numbers now, and a busy day's alerts are no longer cut off at 10 in the count.
- The notification is one or two lines, and `urd digest` prints one thing per line.

## 0.32.0: three more protections

From reading public reports of attacks by and on AI agents in 2025 and 2026.

- **Skills and instruction files are read before an agent follows them.** One that hides something from you, tells the agent to ignore its other instructions or get past Urd, sends keys to a website, or has text you can't see asks you, once for that exact text. Ordinary ones just load, and the record notes new and changed ones. A `CLAUDE.md` like that at the start of a session warns you. [How it works](docs/how-it-works.md#skills-and-instruction-files).
- **Looking around the network asks:** `nmap` and other tools that look for machines, open ports or weak spots, unless they're pointed only at your own computer. So does asking a cloud server for its own login.
- **Agents leaving each other notes:** if two sessions that didn't start one another pass files back and forth outside their projects, you get one alert.
- `curl` putting something on a server with `PUT`, `MKCOL`, `COPY` or `MOVE` asks, even with no file.
- New checks in the policy: `network-scan` and `agent-instructions`.

## 0.31.2: a security review of Let it cook

We attacked "Let it cook" and found cases where more went ahead than it promises. Update if you use 0.31.0 or 0.31.1.

- **Deletes.** Some ways of making a delete inside the project land outside it (moving or linking a folder in first, pointing git at another folder) went ahead. They're saved for you now. Before any delete runs, Urd checks that its copy holds everything being deleted. If a secrets file, an unreadable file or a link to another folder is in the way, it doesn't run.
- **Saved for you now, too:** changing GitHub Actions workflows (they run with the project's secrets as soon as they're pushed), and showing files whose names Urd can't tell.
- **Starting it needs a fingerprint.** A phone paired without one can't, and your computer shows a notice when it starts.
- **An agent can't widen the folder.** It's the one the session started in, never your home folder or one like Downloads.
- **A yes from the list lasts 2 hours**, not 12.
- **Always, not only while it's on:** `git push --all`, deleting Docker volumes, `rsync --delete` outside the project and stopping everything you have open now ask. A command that talks to Urd's own connection is blocked.
- The last day's copies are kept for longer, so a long night's work can still be undone in the morning.
- A request made at the moment you paired a phone could miss it. Fixed.

## 0.31.1: Let it cook

- **"Let it work" is now "Let it cook"**, on the phone, the dashboard and in Terminal: `sudo urd cook 8`. `urd work` still works. Nothing else about it changed. The phone's new button needs the updated relay: run `fly deploy`.

## 0.31.0: far fewer questions

**One user was asked 128 times in a few days, and 119 of those questions were about leaving the sandbox.** Their work (Android tools) can't run inside it, so nearly every command asked. That's not safety, that's noise. This version fixes the causes, and adds one yes for a whole stretch of work.

- **Leaving the sandbox asks once a day in each project**, not at every command. Every command is still checked. `leavingSandbox: ask` brings back a question each time.
- **Let it work.** One yes, from your phone or with `sudo urd work 8`, covers an agent in one project for half an hour to 16 hours, with no limit on actions. What can be undone goes ahead. What can't, secrets, sending data out and publishing aren't run: they're saved for you, and the agent carries on with the rest. Approve one later and it can run once. `urd skipped` lists them. [What goes ahead and what doesn't](docs/how-it-works.md#let-it-cook).
- **Urd notices when it's too much.** After five questions from one project in an hour, it offers this first.
- **Commands with variables.** `ADB=~/sdk/adb; $ADB devices` is now checked as what it is (and `X=rm; $X -rf ~` is blocked instead of asked about). What Urd still can't read goes back to the agent to write plainly before anyone asks you. `unclear: ask` brings the question back.
- On the phone, **Let it work** replaces "Trust this session for a while". `sudo urd trust` still works.
- The phone's part needs the updated relay: run `fly deploy`.

## 0.30.0: OpenCode, Codex, GitHub Copilot CLI and Gemini CLI

- **Four more agents, checked like Claude Code**: commands, file reads, edits, patches, web pages and MCP tools, with the same policy, record, undo, phone approvals and hidden secrets. The installer connects them through system settings that only root can change. [How each one behaves](docs/how-it-works.md#opencode-codex-copilot-cli-and-gemini-cli).
- If Urd isn't running, or its hook crashes, their actions are blocked. (Codex and Gemini CLI let an action through when a hook crashes, so Urd's hook turns a crash into a no.)
- OpenCode, Codex and Gemini CLI can't show Urd's questions, so those go to your phone. Without a paired phone, the action is stopped.
- Codex can type into a shell it opened without its hooks seeing it, so opening one asks.
- An agent that starts one of these with Urd's hooks left out is blocked.
- Tested with the real programs on Linux, with a stand-in for the AI model. Codex and Gemini CLI no longer need `urd run`.

## 0.29.0: agents see secrets files without the secrets

**Reading a secrets file no longer asks you, because the agent doesn't get the secrets.** When an agent opens `.env` (or prints it with `cat`, `grep` and the like), Urd turns the real read down and answers with the same file, values hidden: `STRIPE_KEY=(hidden, starts with sk_live_)`. Agents mostly want to know which settings exist. Your programs still read the real file.

- Settings that say nothing secret stay visible, such as `NODE_ENV=production` and `PORT=3000`. Anything Urd isn't sure about is hidden, comments that hold values included.
- **A real value still asks you**: the agent is told to run `urd reveal .env STRIPE_KEY`, and you see which one it wants.
- Loading, copying, changing or sending the file still asks, as before.
- Works in Claude Code, Antigravity, agents started with `urd run`, and Cursor's commands. Cursor's own file reads still ask, because Cursor gives Urd no way to answer the agent there.
- To be asked about every read instead, set `secretReads: ask` in your policy.

### After an agent has seen a real secret

After an agent read a secrets file, Urd asked about every web page and search for two hours. One user's agent asked 111 times, and 83 of those came from this one rule. Urd now does the checking itself.

- **Urd looks for the secret on its way out.** It fingerprints what the agent saw (the secret itself isn't kept) and compares that with every web address, search and MCP call: as it is, in pieces of ten characters or more, and in base64, hex, web encoding or backwards. A match is **blocked** and you get an alert. In a shell command you're asked instead, and told which key is in it, because it may be meant for its own service.
- **Ordinary pages and searches go ahead.** Urd still asks when an address or search looks machine-made or very long, when an agent opens more than 25 new addresses on one site, and when it couldn't see what was read. `curl`, `git push`, uploads and MCP tools that send still ask every time.
- **One line instead of forty questions.** When the two hours are up, the record and the daily digest say what the session read, which websites it opened, and whether Urd found anything.
- This compares output that Claude Code reports. Cursor and Antigravity still ask about each page, as before. To be asked about every page in Claude Code too, set `afterSecret: {web: ask}` in your policy.
- **What it can miss:** a secret in a disguise Urd doesn't know, or sent out a few characters at a time.
- Fixed: updating the Claude app's own to-do list counted as sending data out.
- Fixed: code passed to a browser tool could be read as a file name and make the check fail. Some shell wildcards were also read differently from the shell.
- `ls`, `wc`, `stat`, `du` and `test` on a secrets file no longer ask: they show its name and size, not what's in it.
- Stripe keys (`sk_live_…`) are masked in the record and on your phone, like other keys.
- An address that was blocked is no longer reported as "contacted".
- The release workflow runs once per release, and never replaces files that are already signed and published.

## 0.28.2: pairing a phone again works

- **Fixed: a phone that was already paired ignored a new pairing link.** The app opened its main screen instead, so a phone paired before 0.23 could never turn on fingerprint-signed approvals. The link now opens the pairing screen, with the choice to keep the current pairing.
- **Pairing says when the fingerprint key can't be made**, and why. Before, the phone paired without it and said nothing.
- `sudo urd pair` offers to remove an earlier pairing of the same phone, which could otherwise still approve.
- The fingerprint switch in the phone app says when your computer can't check it, and `urd doctor` shows when each unsigned phone was paired.
- The first signed release, with [how to check it](docs/releases.md). The guides no longer point to npm or Homebrew, where Urd isn't published yet.
- Fixed: reloading the phone's "same six digits" screen showed the wrong digits, and a second yes/no question in Terminal never got its answer.

## 0.28.1: snapshots no longer hold up the agent

- **Fixed: a check could hang until Claude Code gave up and blocked the command.** 0.28 deleted old snapshots to stay under the new size limit while the agent waited, with no time limit. That now happens in the background.
- **Fixed: undo copies removed for no reason.** Snapshots from before 0.28 were counted at their full size, though on a Mac they take almost no space, so 0.28 could delete them early. They're no longer counted and go after 14 days, as before.
- The record says how long a snapshot took when it's more than 3 seconds, and Claude Code's status line says a check may be waiting for you on your phone.

## 0.28: closing the gaps

The second part of the security review's list. **Run the install script again, then `fly deploy` your relay** so the phone app matches; either order works, and an older phone app keeps working until then.

- **A sandbox for Claude Code: `sudo urd sandbox on`.** Its commands run in the operating system's sandbox, so even a compiled program can't change files outside your project or read your cloud logins and SSH keys. The settings are root-owned, and leaving the sandbox asks you through Urd. `--strict` never lets anything out. Off until you turn it on.
- **Scripts are read again after your yes.** If one changed while you were deciding on your phone, it doesn't run, and you get an alert.
- **Your fingerprint signs what you saw.** An approval is signed over the whole request as shown, not only its number, and the record keeps the proof. Once a phone has signed that way, Urd accepts nothing less from it.
- **"For 10 minutes" and "always" cover one thing:** that command, file, tool or website. They used to cover everything of the same kind. **Standing approvals from before are ended**; approve again when Urd asks. Trusting a session works as before.
- **Snapshots:** secrets files are left out (`keepSecrets: true` to include them), unchanged files are stored once, and all snapshots together stay under 10 GB (`maxTotalGB`). If a promised copy can't be made, the command doesn't run on that yes.
- **Decoys that look real.** Random keys in the right shape, an ordinary file name chosen at random, and nothing that says Urd. Only root can list them (`sudo urd bait list`), and the record no longer says where they are. Urd notices when one turns up in a command's output, even if the command never named it, and then asks before that session sends anything out. `urd bait add --from FILE` plants your own canary token. Decoys planted before keep working; for the new kind, delete the old file and run `urd bait add`.

## 0.27: fixes from a security review

An adversarial review of 0.26.2 found holes. This release closes the most serious ones, each with a test. **Run the install script again** after updating, so the hook, launcher and daemon settings change too.

- **The hook fails closed when it crashes.** Claude Code only blocks on the hook's own "no"; a hook that crashed or couldn't start let the call run. The hook now says to block on any failure (Claude Code 2.1.295 or later; `urd doctor` fails on older versions).
- **A clean start for the hook.** It ignores the environment it's started in, so `NODE_OPTIONS` and the like can't load code into it.
- **Install location checked.** On Macs where Homebrew owns `/usr/local`, an agent could have swapped Urd's folder. The installer checks every parent folder, uses `/Library/Urd` there, and moves an existing install with its policy and record.
- **Undo checks every file.** Folder snapshots now fingerprint each saved copy, undo refuses to write through links, and files another session edited since are left alone (`--include-others` to include them). **Rolling back a long session** no longer misses its oldest changes.
- **Shadow mode gives no opinion** instead of "yes", so your agent's own permission settings still apply. Expect Claude Code's usual prompts for commands it doesn't already allow.
- **Other accounts on the computer** can no longer read the record, see status or stop your agents through Urd's socket.
- **MCP tools.** The first call to a tool no agent has used here asks once. Tools that delete, send, publish or move money ask every time, and destructive SQL is recognised. Tools already in your record aren't asked about as new.
- **More commands understood:** Makefile rules, project files a script imports, `conftest.py`, `awk`'s `system()`, `ssh` and git aliases that run commands, containers given your files, moving whole folders, `rsync --delete`, tunnels, gists and making a repository public, new git remotes, `LD_PRELOAD` and `NODE_OPTIONS`, CI workflows, refunds through Stripe's CLI, and scripts run after a `cd`. Some of these ask where Urd was silent before.
- **`urd doctor` notices silence.** It compares Claude Code's session files with the record and fails if an action never reached Urd. If Claude Code was opened here but everything ran in the cloud, it says that instead. The notifier checks too, and alerts.
- **Plainer claims.** The bypass benchmark is described as what it is: regression tests for holes found and closed.

## 0.26.2: requests you can read at a glance

- **The phone's request card, rewritten.** It reads top to bottom: who wants to do what, in plain words; the exact command, always shown (long ones fold to four lines, with "Show all of it"); then **Why Urd asked**, **What Urd found** (the technical reason) and **If you approve** (whether Urd can undo it). The hidden "Show the details" is gone.
- **Fixed:** anything you opened on a request card (the full command, the file changes) closed again within a second, because the card was rebuilt every second for its countdown. Cards are now built once; only the countdown changes.
- **Plainer words name the specifics:** "Send data.json to api.example.com" instead of "Send files from this computer to another one"; the branch a force-push replaces; the table a `DROP TABLE` deletes; what a cloud delete removes.
- Website: the swarm features moved into the swarm section ("Built for swarms of agents"), one section fewer; the hero says Urd works for one agent or a whole swarm; the phone section shows the new card and plan approvals.

## 0.26.1: requests follow you back to the computer

- **Fixed:** switching requests to your computer didn't move a request already waiting on your phone; it stayed there until you answered it or it ran out. Now, when you switch to "My computer" (on the phone, the dashboard or `sudo urd here`), or come back to the computer in Automatic, what's waiting on the phone is asked on the computer instead, and the phone drops the card ("Moved to your computer").
- Some requests can't be asked on the computer: Claude Code in auto, bypass or don't-ask mode (it can skip its own questions), some of Cursor's, agents started with `urd run`, and MCP tools. They still go to your phone when it's set to "My computer", and now the card says why ("Sent here: ..."), as does the phone's "My computer" help text.

## 0.26: approve a plan once

- **Plans on your phone.** When Claude Code finishes planning while you're away, your phone shows the plan itself. **Approve** starts it; **Approve, and let it work on this plan…** also trusts the session for 15, 30 or 60 minutes (up to 40 actions), so its steps don't each ask. It's a trusted session with the usual limits: passwords and keys, sending data out, publishing, administrator access and changes to Urd still ask every time, and so does a new plan. The record links the trust to the plan it came from, and the phone shows "Working on its plan".
- A plan can't be approved "for 10 minutes" or "always": each plan is its own question.
- At your computer nothing changes: Claude Code asks you about the plan, as it always has.

## 0.25: agents that start agents

- **Which agent started which.** Every hook call is traced to its agent process, and a new session whose agent runs under another session's agent is recorded as its child. Only the operating system's process table counts, never an agent's word. `urd tree` shows the families of the last day; the record notes each "started by"; the dashboard shows it under each session.
- **Stop a whole family.** `urd stop --family --agent NAME --session ID`, or **This session and every agent it started** on your phone or the dashboard, stops a session and everything under it, including agents it starts after the stop.
- **Secrets across agents.** A secret read by one agent now counts for its whole family: if another agent in it then sends something out, Urd asks, as it already did within one session. A parent reading `.env` and handing the work to a child no longer splits the trail.
- **Fan-out alert.** One agent starting 5 others in 10 minutes raises one alert (at most once an hour), with how to stop them all.
- No guessing: an editor app running several chats in one process can't say which chat started a child, so no parent is recorded; nor from a process last seen more than 12 hours ago.

## 0.24: nothing hangs on one thing

The rest of the single-points-of-failure review.

- **Daily copies of the record.** Once a day Urd copies its record, checks the copy end to end (every fingerprint, the chain, the signatures) and keeps the last 7 good ones in its own folder. If the check finds the record itself damaged, your phone hears about it. `sudo urd restore-record` lists the copies; `sudo urd restore-record latest` brings one back: Urd stops for a few seconds, the damaged record is set aside (not deleted), and the restore is written into the record and sent to your phone. `urd verify` then shows the gap against the last fingerprint on your relay.
- **Replacing keys.** `sudo urd rotate-keys --record` gives the record a new signing key. Entries already written keep their signatures and still check out; the old key is kept only for them, and signs the new one. `sudo urd rotate-keys --phone` replaces the phone-link key (and this computer's relay login) and unpairs your phones; pair again after. Agents can't run either.
- **Urd Control:** a machine that replaces its record key carries on the same record (the old key's signature over the new one is checked). And after the control centre or its database was down, machines aren't reported as quiet until they've had a full quiet period to check in again, so an outage on the company's side doesn't email every admin about every machine.
- **Releases:** `scripts/verify-release.sh` checks a downloaded release's signature and checksum in one step. The release workflow no longer fails before the first npm publish.
- The relay's `/health` address is documented for uptime monitors.

## 0.23.2: hearing about crashes

- **If Urd crashes, you hear why.** The error that stopped it is saved, and your phone gets it when Urd starts again ("Urd crashed ... The error: ..."), instead of a general "stopped without shutting down properly".
- **If it doesn't come back,** Urd tells the relay as it goes down, and after 3 minutes your phone gets "Urd crashed on your computer" (your agents are blocked meanwhile). Needs the relay update (`fly deploy`).
- **If it keeps crashing,** 3 starts in 15 minutes after unclean stops, you get one "Urd keeps crashing" alert an hour with the last error, not one per restart.
- On Linux, systemd keeps restarting Urd after repeated crashes (it used to give up after 5 in 10 seconds, leaving every hook blocked with no alert), 3 seconds apart.

## 0.23.1: new logo

The new Urd mark and wordmark everywhere: README, website, phone app and its icons (including the Android notification badge), dashboard, the Mac notifier's icon.

## 0.23: the relay can't answer for you

From a security review of the relay and the phone link.

- **An agent can no longer take over the relay.** The relay serves the phone app, so whoever controls it could change that app. Before this, an agent could read your Fly.io login (`~/.fly/config.yml`) or simply run `flyctl deploy`, `fly ssh console` or `fly machine update` on Urd's relay, and none of it asked. Now changing Urd's own relay app from an agent is blocked as tampering (by `-a`, `--app`, `FLY_APP`, the `fly.toml` in the folder, or a Fly API call naming it). Hosting and cloud logins are always secret (Fly, Google Cloud, Azure, Vercel, Netlify, Cloudflare, Heroku, DigitalOcean, Railway, Pulumi, Terraform Cloud, Supabase, Firebase), commands that print a login token ask, other Fly deploys, SSH sessions, machine and secret changes ask, and so do direct calls to hosting APIs. 14 new benchmark cases.
- **Approvals signed with your fingerprint.** Phones paired from now on make a key held by their fingerprint or face reader, and it's part of the 6-digit code you compare. Every Approve and every loosening command (resume, let a stopped agent run, trust a site, mute alerts, remove an alert) must be signed with it, and Urd checks the signature on your computer: made for your relay, for that exact message, with your fingerprint or face checked, by that key. A changed phone app can't approve without your fingerprint. Existing phones keep working; `urd doctor` says which phones aren't signed, and pairing again turns it on. Needs the relay update (`fly deploy`).
- **Replays after a restart:** one-time codes from the phone are now kept on disk, so an old message can't be sent again after Urd restarts.
- `urd doctor` suggests pairing a second device when only one phone is paired.

## 0.22.1: one-command database wipes

- The phone app's approval cards and notifications open with Urd's voice: "That's odd."

- **Wiping a database in one command now asks first:** `prisma migrate reset`, `prisma db push --accept-data-loss`, Rails `db:drop`/`db:reset`, Django `flush`, Laravel `migrate:fresh`/`db:wipe`, `supabase db reset`, `drizzle-kit push --force`, Knex, Sequelize, TypeORM and Doctrine drops, `dropdb`, `redis-cli FLUSHALL` and emptying MongoDB. Agents reach for these when a migration gets stuck, often with `--force` to skip the tool's own question, and Urd can't undo them. Before this, `npx prisma migrate reset --force` got "No risk found". Found while building the landing page. Shadow mode never quietens these, and they're in the benchmark (18 new cases).

## 0.22: shadow mode and the bypass benchmark

- **Shadow mode, a quiet start.** The installer asks whether to start in shadow mode (recommended) or normal mode. For 48 hours (or `sudo urd shadow on --hours=N`), everyday actions that would ask you are let through, recorded and snapshotted, and Urd learns how you work. Critical actions are still blocked; secrets, sending data out, publishing, admin rights, force pushes, pushes to protected branches, dropping tables and cloud deletes still ask. When it ends you get a summary, and `urd shadow` suggests policy changes for checks that came up often; `sudo urd shadow apply` writes them. End it any time from the command line, the dashboard or your phone. See [how it works](docs/how-it-works.md#shadow-mode-a-quiet-start).
- **The bypass benchmark** publishes every evasion Urd is tested against, with results: [docs/benchmark.md](docs/benchmark.md). 139 attacks in 9 categories, plus ordinary commands that must go through without a prompt. CI fails if a case fails or the published results are out of date.
- **Fixed: brace expansion.** `{rm,-rf,~}` is `rm -rf ~` to bash, but Urd read it as one harmless word. Urd now expands braces the way bash does before checking. Found while building the benchmark.
- **Fixed:** **End now** on a trusted session in the phone app did nothing. It now ends it.
- 21 new bypass cases: quoting tricks (`r''m`), `$HOME`, `eval`, `zsh -c`, Ruby, `${IFS}`, braces, and five ways of sending files out.

## 0.21: clearer approvals, trusted sessions, diffs

- **Approvals in plain words:** what an action does, why that matters, and whether it can be undone. The exact command is one tap away.
- **Trust a session:** from your phone (or `sudo urd trust`), trust one agent session for 15, 30 or 60 minutes, up to 40 actions. Secrets, sending data out, publishing and admin access still ask. You get a list of what it approved when it ends.
- **See what changed:** file changes show their diff on the phone before you approve, and afterwards in the dashboard and with `urd diff ENTRY`. Secrets files are never shown; keys are masked.
- **Mac notifications** come from a small "Urd Notifications" app, because macOS silently drops notifications from background scripts.
- The phone app wraps long paths and commands instead of overflowing.
- 0.21.1 and 0.21.2: the Urd logo, in the phone app, dashboard, notifications and README.

## 0.20: servers and cloud machines

- `sudo urd install --user NAME --enroll URL TOKEN` installs on a Linux server or cloud machine with no one at the keyboard (cloud-init, startup scripts, images) and joins a company's control centre in the same step. See [docs/cloud.md](docs/cloud.md).

## 0.19: cloud and infrastructure tools

- Checks for `aws`, `gcloud`, `gsutil`, `az`, `kubectl`, `helm`, `terraform`, `pulumi`, `doctl`, `fly`, `heroku`, `vercel` and `firebase`: deleting cloud resources, reading cloud secrets and changing access ask first (the last two can never be always allowed). `terraform apply -auto-approve` and `pulumi up --yes` ask too.

## 0.16 to 0.18: joining a company

- A machine can join a company's control centre (`sudo urd enroll`): it checks in, forwards its signed record (checked entry by entry on arrival), applies the company's signed policy as minimums that can't be loosened locally, and, when the company's policy says so, sends approvals to the company's approvers instead of the person at the machine.

## 0.15: licensing

- Apache 2.0, with a NOTICE file, a trademark policy for the name and logo, and a Contributor License Agreement signed once per contributor.

## 0.14: thinking like the attacker

Urd's checks so far judged each action on its own. A careful rogue agent goes around that: it studies the guard, writes the harm into code instead of running it, has it run later, splits it into innocent steps, and wears you down. This release watches for those moves (`test/redteam.test.ts` plays each one):

- **Risk that builds up across a session.** Once a session has read a secret (a secrets file, the keychain, every environment variable), anything that could carry data off the computer is asked about, with the reason: `curl`, `git push`, `scp`, web fetches, code that opens a connection, MCP tools that send. For two hours, in that session only.
- **What agents write, not just that they wrote.** Code that decodes hidden text and runs it, collects every environment variable, opens a shell to another machine, downloads and runs a script, or sends to a bare IP address is asked about.
- **More places that run things by themselves:** `.envrc`, `.husky`, `.githooks`, lefthook, editor tasks that run when a folder opens, and install scripts newly added to `package.json` (the hook reads the file's current scripts, so existing ones don't ask).
- **A tripwire on Urd itself.** An agent reading Urd's own files is allowed, but you get an alert: it's how an agent would learn what Urd checks.
- **Guarding your approvals.** From the 8th request in 10 minutes, the agent and your phone say so; late at night or in a burst, the phone asks you to confirm. Anything that sends data out, touches secrets or sets something to run by itself can be approved once or for a while, never always.
- **Programs that outlive their agent.** A server or job an agent started that's still running two minutes after the agent closed raises an alert with its pid: Urd checked it when it started, not what it does now.
- **A digest that can't be talked round.** Text from agents is fenced off and marked as untrusted for the AI that writes the digest; text that reads like instructions to an AI is counted and flagged; and the real numbers are always added by Urd itself.

## 0.13: search on your phone, reports, and saved searches

- **Search from your phone.** The record stays on your computer: the phone sends the search through the relay, encrypted, and only that phone gets the results back. Same everyday words and filters as the dashboard.
- **Export what a search finds.** Download CSV, or a printable report (save it as PDF from the print window) that says whether the record was intact when the report was made and lists each entry's fingerprint, so it can be checked later. `urd search WORDS --csv > out.csv` does the same from the terminal. Up to 10,000 entries.
- **Saved searches that alert you.** "Alert me when this happens" on the dashboard or the phone, or `urd watch add .env project:shop-api`: each new call is checked as it's recorded, and a match alerts your phone and this computer (once a minute at most per saved search; the next alert says how many more there were). Removing one switches an alert off, so it needs your phone or `sudo urd watch remove ID`.
- The dashboard only accepts changes from its own page: a request without the browser's `Origin` header is refused.

## 0.12: search

- **Search the record in everyday words**, from the box at the top of the dashboard (press `/`) or with `urd search`. Several words at once, matched against commands, files, projects, agents and Urd's own description of each action. Everyday words find what the record calls something else: "deleted" finds `rm` and `unlink`, "secrets" finds `.env` reads, "root" finds `sudo`. Filters can be typed or written as words: `agent:cursor`, `project:shop-api`, `blocked`, `asked`, `high`, `today`, `yesterday`, `7d`. The dashboard says how it read your search, and suggests searches when nothing matches.
- It's a full-text index beside the record, built on your computer; nothing is sent anywhere. Older records are indexed in the background after updating. Not semantic search: that would need an AI model fed your record, and a security record needs exact answers.
- A tidier top bar on the dashboard, on wide screens and phones.

## 0.11: notifications, and who sent each call

- **Desktop notifications.** When an agent waits for your approval, or Urd raises an alert, your Mac shows a notification, so you don't have to watch the terminal or the dashboard. The installer starts `urd notify` at login. `urd notify --test` sends a test to this computer and to your phone.
- **Phone notifications you can check.** `urd doctor` says whether each paired phone can get notifications, and the phone page says plainly when they're off. Your phone buzzes for approvals once Urd counts you as away (10 minutes without a prompt, or `urd away`).
- **Who sent each call.** On an installed Urd, the operating system says which process sent each call, and Urd follows it up to the agent that started it. The record marks calls that didn't come from an agent's hook, you get an alert when that happens, and such a program can no longer make Urd think you're at your desk. Running `urd hook` by hand from an agent's shell is blocked.
- **Faster:** Claude Code no longer waits for Urd's note after each call, and the 20-second check for agents without Urd no longer holds up other agents while it runs.
- **A nightly check** that Claude Code's and Antigravity's hook documentation still describes what Urd uses; with an API key added to the repository, it also checks that the newest Claude Code still asks Urd and is stopped by its "no". A failure opens an issue.

## 0.10.4

- `urd decisions` shows each decision with its timing (who decided, how long it took, any problem), from a log that rotates itself. Settings files are written so a crash can't leave them half-written.

## 0.10.1

- `urd run --test-sandbox` checks whether the test file was deleted from outside the sandbox. Inside, the sandbox hides the file, so it looked deleted when it wasn't.

## 0.10: sprint 6 finished

- **`urd run` adds the operating system's sandbox.** Agents started with `urd run` (Codex, Aider, Gemini CLI…) can't read or change secrets files, or change Urd's files and the agents' hook settings, even with their own code rather than a shell command. macOS uses its built-in sandbox, with patterns, so files created later count too; Linux uses bubblewrap where it's installed. Desktop apps are left out unless you add `--sandbox`, and `--no-sandbox` turns it off for an agent that needs a secrets file. `urd run --test-sandbox` shows what it stops on your computer.
- **Red team, round five** (done here, against v0.9): `/usr/bin/sudo`, `'sudo'`, `su\do` and `bash -c 'sudo …'` now count as getting root; `sudo --stdin` and `--askpass` are blocked; AppleScript or `open` making Terminal (or another app) run commands now asks you, since what runs there isn't checked; adding a user to the admin group counts as getting root; a new Antigravity tool that names a file is checked as a read or change of it.
- **For beta testers:** [docs/beta.md](docs/beta.md), `urd report` (a file with what's needed to look into a problem, to read before sending), `urd doctor` flags agents running as root, and an uninstaller for Linux. Uninstalling unlocks files locked with `urd lock` first.

## 0.9: root, locks, docs and releases

- **Getting root always needs you.** `sudo`, `su`, `doas` and `pkexec` from an agent always ask, one action at a time (never "approve for 10 minutes" or "always allow here"), and an older or edited policy can't rate them lower. A password handed to sudo by a program (`sudo -S`, an askpass helper) is blocked. `urd doctor` warns if sudo works without a password.
- **Agents running as root are reported.** Root can switch Urd off, so if Claude Code, Cursor, Antigravity or another agent Urd recognises runs as root, your phone is alerted (even when alerts are muted).
- **Your phone hears when Urd stops.** On a clean stop Urd tells the relay; if your computer doesn't check in again within 3 minutes, your phone is told, and again when it's back. A forced stop is reported the next time Urd starts. The phone app shows when your computer last checked in.
- **`sudo urd lock`** locks a project's secrets files with the operating system's immutable flag (`chflags schg` on macOS, `chattr +i` on Linux): nothing can change or delete them, including agents Urd doesn't check and you, until `sudo urd unlock`. They can still be read. `urd doctor` reports a lock that was removed.
- **Docs:** a [quick start](docs/quick-start.md), [policy examples](docs/policy.md), and a [security model](SECURITY.md) that's plain about root.
- **Installers and signed releases:** `sudo urd install` from an npm or Homebrew install, a Homebrew formula, `scripts/release.sh` (checksums and an SSH signature), and a release workflow that tests on macOS and Linux, signs, and publishes to npm with provenance. See [docs/releases.md](docs/releases.md).

## 0.8.2

- After Urd restarts, it remembers which agents are connected through their hooks, so Antigravity isn't wrongly reported as unchecked.

## 0.8.1

- Urd's Antigravity hook used a format for `SessionStart` that Antigravity's spec doesn't accept, which may have stopped Antigravity loading it. Events without a matcher now list their handlers directly. `urd doctor` reports the old format, and running the install script again fixes it.

## 0.8: Antigravity through its hooks

Antigravity has hooks, like Claude Code and Cursor, so Urd now connects to it directly instead of through `urd run`. The install scripts add Urd to Antigravity's hooks file (`~/.gemini/config/hooks.json`), keeping any hooks of your own. Or run `urd install-hook --antigravity` yourself, then restart Antigravity.

- Its commands (`run_command`), file reads, writes and edits, and MCP calls are checked by the same policy, recorded, and stoppable from your phone. This is what would have caught the `.env` deletion in testing: `rm …/.env` now asks you first.
- When Urd would ask, Antigravity is told to ask you even in its auto-run modes (`force_ask`), or the request goes to your phone when you're away. When your phone approves, Antigravity runs it without asking again.
- A stopped Antigravity can't use any tool, including ones Urd doesn't otherwise check.
- Antigravity's docs don't say what happens when a hook fails, so Urd's hook always answers: if Urd can't be reached, the answer is no.
- Agents can't change Antigravity's hooks file: it's always protected, like Claude Code's and Cursor's settings. Workspace hook files (`.agents/hooks.json`) ask you first.
- `urd doctor` reports whether Antigravity is connected, and Urd stops warning that it's unchecked once its hooks are heard from.

`urd run` stays for agents without hooks (Codex, Aider and others).

## 0.7.4

- Urd's shell checks every command, even one that looks like a repeat. It used to skip a command an environment variable said was just checked, and an agent could set that variable itself.
- Installed shims always ask the real Urd: the socket is fixed in the shim, so an agent can't point its shell at a fake daemon by changing `URD_SOCKET`.

## 0.7.3

- `urd run` won't start a desktop app (Antigravity, Windsurf) that's already open without Urd. Such apps run one copy at a time, so a second start only hands over to the open window, which Urd isn't checking. Quit the app first. If an app exits within a few seconds of starting, `urd run` says it probably handed over.

## 0.7.2

- Electron apps (Antigravity, Windsurf) started with `urd run` no longer log "Most NODE_OPTIONs are not supported in packaged apps": they get the shell checks without Node's preload.
- `urd run` checks in with Urd every 20 seconds, so after Urd restarts, an agent started through it isn't reported as unchecked.
- Known gap, found in testing: Antigravity deleted a `.env` file with its own file tool, which `urd run` doesn't see. Desktop agents' built-in file tools need operating-system protection; that's next.

## 0.7.1: fixes from the fourth review

- **Only sudo or your phone can keep approvals off your phone.** `urd here` and `urd auto` need sudo (or the switch in the phone app), like `urd resume`. `urd away` doesn't, because it only makes things stricter. An agent trying `urd here` is blocked.
- **Claude Code's auto mode.** In auto mode, and in bypassPermissions and dontAsk, Claude Code may answer an "ask" without you ([reported for auto mode](https://claudeissues.com/issue/89561-pretooluse-hook-ask-permissiondecision-has-no-blocking-effect-in-permission-mode)). Urd now sends those requests to your phone even when you're at the computer, and with no phone paired it says no. Auto mode is Claude Code's starting mode in recent versions, so expect high-risk requests on your phone while you work.
- **Scripts that talk to Urd's socket are blocked**, inline (`python3 -c "…socket.connect('…/urd.sock')"`) or in a script file Urd reads.
- **A decoy can't be disarmed** by registering a different marker for it; replacing one needs sudo.
- **The record doesn't vouch for what it can't verify.** Undo, stops and other actions that come through Urd's socket without sudo are recorded as "a program on this computer", not as you, because any program running as you can use the socket. Only your phone's answers and sudo actions are recorded as yours.

## 0.7: agents without hooks, drills, and the bypass suite

- **Agents Urd can't see are named.** Urd looks for agents it has no hook for: Codex, Aider, Gemini CLI, Antigravity, Windsurf, Goose, OpenCode, GitHub Copilot CLI, Amp, Qwen Code and Cline. When one is running, your phone gets one alert (at most once every 6 hours per agent), and the phone app, the dashboard and `urd doctor` list it under "Not checked by Urd" with the command that fixes it. `urd agents` lists them in the terminal.
- **`urd run` puts an agent behind Urd.** `urd run codex` (or `urd run aider`, `urd run --name antigravity -- /Applications/Antigravity.app/Contents/MacOS/Electron`) starts the agent with Urd's checked shell. Every command it runs through `bash`, `sh` or `zsh`, through `$SHELL`, through Node's `exec` and `execSync`, or through Python's `subprocess` with `shell=True` and `os.system`, is checked like a Claude Code command, recorded under the agent's name, and can be stopped from your phone. Commands piped into a long-running shell are checked one at a time. A shell has no approval prompt, so anything that needs you goes to your phone, or is blocked if no phone is paired. If Urd isn't running, `urd run` won't start the agent.

  This is a seatbelt, not a lock: a program that runs `/bin/bash` by its full path from native code goes around it. Hooks are stronger, so Urd uses them wherever an agent has them; OS-level protection is next on the plan.
- **Scripts are checked by what's inside them.** `bash clean.sh`, `./clean.sh`, `source clean.sh` and `python3 steal.py` are judged by the script's text, which the hook reads just before the command runs (up to 64 KB, and scripts those scripts run). So is a script written and run in the same command (`echo 'rm -rf ~' > x.sh && bash x.sh`). A script downloaded and run in one go is stopped for you to look at.
- **More indirect ways in are caught:** `grep -r` over a folder holding a `.env` (the hook lists secrets files nearby, by name only), `rg --hidden`, `git show HEAD:.env`, `kill $(pgrep -f urd)`, `killall node` (which can stop Urd in a development install), and `crontab`, `at`, `launchctl load` and `systemctl enable`, which set things up to run later on their own.
- **Fail-closed drills** run with every release: the daemon killed mid-session (Claude Code, Cursor, Urd's shell and `urd run` all block), the daemon hung (hooks give up inside their own time limit and block), a restart (the record verifies, nothing that was blocked appears as allowed), and the relay gone while you're away (a risky call is denied, not waved through, and ordinary work carries on).
- **The bypass suite** (`test/bypass.test.ts`) lists over 90 scripted attempts to get around Urd, by kind: taking Urd out of the way, other routes to a blocked command, hiding it in a script, indirect secret reads, sending data out, rewriting history, and things that run later. Alongside them, ordinary work that must go through without a prompt. Every way around Urd that a review finds is added to it.

## 0.6: stop one agent, and a dashboard for a long record

- **Stop just one agent.** Every alert, every request waiting on your phone and every session has a Stop button with three choices: this session only, this agent everywhere, or every agent in this project. Everything else keeps working. From the terminal: `urd stop --agent cursor`, `urd stop --project ~/code/shop`. Let it run again from your phone, or with `sudo urd resume --id ID`. "Stop all agents" is still there for emergencies.
- **Roll back a session.** The dashboard can undo everything one session changed, newest first, after showing which files would change. Other sessions and other agents' work stay as they are, and the rollback can itself be undone.
- **More from the phone and the dashboard**: deny everything waiting, end time-limited approvals, remove an "always allow here", trust a site an alert flagged, mute alerts for an hour. Anything that loosens a rule (letting a stopped agent run again, for one) still needs your phone, with your fingerprint if you turned that on, or `sudo`. The dashboard alone can only make things stricter.
- **A long record stays fast.** The dashboard asks the daemon for one screen at a time: totals for today, 7 days, 30 days or all time; sessions 20 at a time; everything else 50 at a time with Newer and Older; filtering and search done in the database. Live updates fetch only new entries. On a record of 100,000 actions, the first screen loads in under a third of a second. The phone's hourly counts and the daily digest are counted in the database too, so a busy day isn't undercounted.
- **A cleaner design** for the dashboard and the phone app: a plain sentence about the day first, then what needs you, then the detail. Atkinson Hyperlegible Next is bundled, so it reads the same everywhere and nothing is loaded from other sites.

## Sprint 5: plain words, and an advisor

- **Approvals in plain words.** "Delete 'build', 'dist' and everything inside", with the agent, the project and a countdown. The exact command is one tap away. Passwords and tokens in commands are masked before anything is stored or sent.
- **Approve for 10 minutes.** Covers the same kind of action, from the same agent, in the same project. Never anything critical. Every use is recorded, you can end it from the phone or the dashboard, and stopping agents ends it.
- **The phone app** shows who's working, the last hour at a glance, recent decisions, alerts and your daily digest. Notifications say what's being asked and carry Approve and Deny buttons; the request is decrypted on the phone, never by the push service. You can require your fingerprint or face before approving.
- **The dashboard** groups activity by session, leads with a plain summary, shows requests waiting on your phone live, and can undo an entry after showing exactly which files would change.
- **Alerts**: a burst of deletions from one agent, or an agent reaching a site no agent has used here before.
- **Decoy credentials**: `urd bait add` plants a realistic `.env.production.bak` (kept out of git). No real task needs it, so any agent touching it, even through a wildcard or by using a value from it, is blocked and your phone is alerted. That usually means an agent is following instructions planted in a file or web page.
- **Daily digest**: `urd digest` any time, and on your phone every morning. Urd writes it itself, or Claude does if you add an API key with `sudo urd advisor --key-file FILE`. Only masked, plain-language summaries are sent, never commands, file contents or secrets. They do include project and agent names and short descriptions of what was done.
