# Writing your own rules

Urd's policy is one YAML file. On an installed Mac it's `/usr/local/etc/urd/policy.yaml` (or `/Library/Urd/etc/urd/policy.yaml` where Homebrew owns `/usr/local`; Linux: `/etc/urd/policy.yaml`), owned by root so agents can't edit it. Change it with:

```sh
sudo nano /usr/local/etc/urd/policy.yaml
```

Changes apply on the next tool call. If the file has a mistake, Urd keeps using the last good version and `urd doctor` says what's wrong. Test a rule before relying on it:

```sh
urd check Bash "terraform apply"
urd check Write ./config/production.yml
```

## The four tiers

| Tier | What happens |
|---|---|
| `low` | Allowed and recorded. |
| `medium` | Files are saved first (so it can be undone), then allowed. |
| `high` | You're asked first: in the agent, or on your phone when you're away. |
| `critical` | Always blocked. |

When Urd has no objection it says nothing, and your agent's own permission prompts still apply. It answers yes for you only when the yes came from you: on your phone, or through a time-limited, standing or trusted-session approval you gave.

A few checks can't be set lower than Urd ships them, whatever the file says: getting root (`sudo`, `su`) always asks, and handing sudo a password, stopping Urd, and using decoy credentials are always blocked. With root an agent could switch Urd off, so these hold even against an old or edited policy.

Checking also has limits, so one call can't hold up every agent. A shell command over 32 KB isn't analysed: Urd asks about it (`too-long`). A check that takes over 2 seconds, for example because a pattern in your own rules is slow, is stopped and asked about (`check-timeout`). Neither can be set lower than "ask". `urd doctor` shows how long checks take.

## Files

```yaml
paths:
  protected:            # never changed by an agent (critical)
    - "~/.claude/settings.json"
    - "**/infra/prod/**"
  secrets:              # agents see them with the values hidden; real values and changes ask you (high)
    - "**/.env"
    - "**/.env.*"
    - "~/.aws/**"
  notSecrets:           # look-alikes that are fine
    - "**/.env.example"
```

Patterns: `~` is your home folder, `*` matches within one folder, `**` matches any number of folders.

## Branches

```yaml
branches:
  protected: [main, master, production, release]   # pushing to these asks you
```

## Changing a check's tier

Every kind of risky action Urd recognises has a tier under `detectors`. For example, to block force pushes outright instead of asking:

```yaml
detectors:
  git-force-push: critical
```

Or to stop being asked about `rm -r` without `-f`:

```yaml
detectors:
  rm-recursive: low
```

The full list, with what each one covers, is in the policy file `urd init` writes.

Not sure what to change? [Shadow mode](how-it-works.md#shadow-mode-a-quiet-start) watches how you
work for a couple of days and suggests tier changes from what it saw. `sudo urd shadow apply`
writes them here, with a comment on each line it changed, and keeps your old file as
`policy.yaml.before-shadow`.

## Your own rules

Each rule needs an `id`, a `tier` and at least one of `tool`, `command` or `path`. Add a `reason`: it's what you see when you're asked.

**Ask before any infrastructure change:**

```yaml
rules:
  - id: infrastructure-changes
    tier: high
    tool: Bash
    command: "\\b(terraform|tofu|pulumi)\\s+(apply|destroy)\\b|\\bkubectl\\s+(apply|delete)\\b"
    reason: Changes real infrastructure
```

**Never touch the database migrations that already ran:**

```yaml
  - id: old-migrations
    tier: critical
    tool: "Write|Edit|MultiEdit"
    path: ["**/db/migrations/0*.sql"]
    reason: Migrations that already ran must not change
```

**Ask before reading anything in a customer data folder:**

```yaml
  - id: customer-data
    tier: high
    path: ["~/work/customers/**"]
    access: read
    reason: Customer data
```

**Ask before deploying:**

```yaml
  - id: production-deploys
    tier: high
    tool: Bash
    command: "\\bfly\\s+deploy\\b|\\bvercel\\s+--prod\\b|\\bnpm\\s+run\\s+deploy\\b"
    reason: Deploys to production
```

**Block an MCP tool:**

```yaml
  - id: no-email-sending
    tier: critical
    tool: "mcp__gmail__send_email"
    reason: Agents don't send email from my account
```

`tool` is a regular expression matched against the tool name: `Bash`, `Read`, `Write`, `Edit`, `MultiEdit`, or `mcp__<server>__<tool>` for MCP tools. `command` is a regular expression matched against the whole shell command. In YAML, write a backslash as `\\`.

## Reading secrets files

```yaml
secretReads: hide    # show agents the names with the values hidden, without asking you
                     # ask: ask about every read
```

[What's shown and what isn't](how-it-works.md#secrets-files-without-the-secrets).

## After a secret is read

```yaml
afterSecret:
  web: check     # block web addresses and searches with the secret in them, let ordinary ones go ahead
                 # ask: ask about every one, for two hours after each read
```

[What Urd compares, and what it can miss](how-it-works.md#after-an-agent-reads-a-secret).

## Fewer questions

```yaml
unclear: rewrite        # a command Urd can't read goes back to the agent to write out plainly
                        # ask: ask you straight away
leavingSandbox: daily   # leaving Claude Code's sandbox asks once a day in each project
                        # ask: ask every time
```

[Commands Urd can't read](how-it-works.md#commands-urd-cant-read), and [the sandbox](how-it-works.md#claude-codes-sandbox).

## Snapshots

```yaml
snapshots:
  folderOnTiers: [medium, high]   # save the project folder before these shell commands
  fileEdits: true                 # save each file before an agent edits it
  exclude: [node_modules, .venv, target]
  maxFolderMB: 2048
  keepDays: 14
  maxTotalGB: 10                  # all snapshots together; the oldest go first
  keepSecrets: false              # true also copies .env and other secrets files
```

Undo with `urd undo <entry>` or from the dashboard.
