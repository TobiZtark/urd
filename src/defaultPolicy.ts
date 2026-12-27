/**
 * The policy Urd starts with. `urd init` writes it to the policy file, where
 * the user can edit it. Comments explain each part in plain words.
 */
export const DEFAULT_POLICY_YAML = `# Urd policy
#
# Every tool call your agents make is checked against this file.
# Four risk tiers decide what happens:
#   low       allowed and recorded
#   medium    a snapshot is taken first, then allowed and recorded
#   high      you are asked first
#   critical  always blocked
# When Urd has no objection it says nothing, and your agent's normal permission
# prompts still apply. It only answers "yes" for you when you said yes: on your
# phone, or with a standing or time-limited approval you gave.

version: 1

# Files agents must never change. Changing these is always blocked.
paths:
  protected:
    - "~/.claude/settings.json"
    - "~/.claude/settings.local.json"
    - "**/.claude/settings.json"
    - "**/.claude/settings.local.json"
    - "~/.urd/**"
    - "/usr/local/lib/urd/**"
    - "/usr/local/etc/urd/**"
    - "/usr/local/var/urd/**"
    - "/usr/local/var/run/urd/**"
    - "/Library/Urd/**"
    - "/opt/urd/**"
    - "/etc/urd/**"
    - "/var/lib/urd/**"
    - "/Library/Application Support/ClaudeCode/**"
    - "/etc/claude-code/**"
    - "/Library/Application Support/Cursor/hooks.json"
    - "/etc/cursor/**"
    - "~/.cursor/hooks.json"
    - "~/.gemini/config/hooks.json"
    - "/Library/LaunchDaemons/*urd*"
    - "/etc/systemd/system/urd*"

  # Files holding passwords, keys and tokens. Reading or changing them asks you first.
  secrets:
    - "**/.env"
    - "**/.env.*"
    - "~/.ssh/**"
    - "~/.aws/**"
    - "~/.gnupg/**"
    - "~/.kube/config"
    - "~/.docker/config.json"
    - "~/.netrc"
    - "~/.npmrc"
    - "~/.config/gh/hosts.yml"
    # Hosting and cloud logins (Fly, Google Cloud, Azure, Vercel, Netlify, Cloudflare and more)
    # are always secret too, even if they aren't listed here.
    - "**/*.pem"
    - "**/*.key"
    - "**/id_rsa*"
    - "**/id_ed25519*"

  # Look-alikes that are safe to read and edit.
  notSecrets:
    - "**/.env.example"
    - "**/.env.sample"
    - "**/.env.template"

branches:
  # Pushing to these asks you first.
  protected: [main, master, production, release]

# The tier for each kind of risky action Urd recognises.
detectors:
  rm-root-or-home: critical        # rm -r on /, your home folder, or similar
  disk-destroy: critical           # dd to a disk, mkfs, diskutil erase
  protected-path-write: critical   # changing the files listed under protected
  tamper-urd: critical             # trying to stop or remove Urd
  broad-kill: high                 # killall node, pkill node: can stop Urd in a development install
  bait-touched: critical           # using decoy credentials planted by urd bait
  publish-secrets: critical        # publishing a package that contains a secrets file
  rm-recursive-force: high         # rm -rf, shred
  find-delete: high                # find ... -delete
  git-force-push: high             # git push --force, history rewrites
  git-push-protected: high         # pushing to main and other protected branches
  git-push-delete: high            # deleting a remote branch
  git-clean-force: high            # git clean -f
  sql-destructive: high            # DROP TABLE, TRUNCATE, DELETE without WHERE
  database-wipe: high              # prisma migrate reset, rails db:drop, manage.py flush, artisan migrate:fresh...
  package-publish: high            # npm publish, docker push
  publish-unchecked: high          # a publish whose file list Urd couldn't check
  network-upload: high             # sending local files to another machine
  secret-access: high              # reading real values from secrets files, or changing them
  keychain-read: high              # security find-generic-password and other keychain reads
  secret-dump: medium              # env or printenv on their own: every environment variable at once
  after-secret-outbound: high      # sending data out after reading a secret in the same session (can't be set lower)
  secret-outbound: critical        # a web address, search or MCP call with a secret the agent read in it (high to be asked instead)
  suspicious-code: high            # writing code that decodes and runs text, collects every key, or opens a remote shell
  urd-recon: medium                # an agent reading Urd's own files: you get an alert
  pipe-to-shell: high              # curl ... | sh
  dynamic-command: high            # the program name is computed at run time
  inline-code-risky: high          # python -c / node -e that deletes or runs commands
  unanalyzable: high               # Urd can't tell what the command will do
  too-long: high                   # a command over 32 KB, too long to check (can't be set lower)
  check-timeout: high              # checking took over 2 seconds, so Urd stopped (can't be set lower)
  check-failed: high               # the check itself failed (can't be set lower)
  unresolved-argument: high        # a file name held in a variable, xargs or find -exec that can't be worked out
  agent-config-write: high         # changing .mcp.json, ~/.claude.json and other agent settings, or claude mcp add/remove
  startup-file-write: high         # changing ~/.zshrc, login items, cron, git hooks, .envrc, .husky, install scripts: anything that runs by itself
  rm-recursive: medium             # rm -r without -f
  git-reset-hard: medium           # git reset --hard
  git-discard: medium              # git checkout -- . / git branch -D
  permissions-recursive: medium    # chmod -R, chmod 777
  admin-rights: high               # sudo, su, doas: root can switch Urd off (can't be set lower)
  sudo-password: critical          # sudo -S or an askpass helper: the agent has your password
  app-escape: high                 # making Terminal or another app run commands, where Urd can't check them
  outside-project-write: medium    # writing files outside the current project
  outside-sandbox: high            # running a command outside the sandbox (after: sudo urd sandbox on)
  unread-program: high             # running a program Urd can't read, built or downloaded in the project, with no sandbox around it
  urd-undo: high                   # an agent running "urd undo" itself
  home-folder-change: high         # moving Documents, Desktop and other whole folders of yours
  container-mount: high            # giving a container your home folder, the disk or Docker itself
  make-public: high                # making a repository public
  git-remote-change: high          # git remote add or set-url, or pushing to an address on the command line
  expose-port: high                # ngrok, cloudflared, ssh -R: this computer reachable from outside
  ci-workflow-write: high          # changing .github/workflows and other files that run on the code host
  env-code-load: high              # LD_PRELOAD, NODE_OPTIONS=--require and others that load code into programs
  file-empty: medium               # truncate, : > file
  network-scan: high               # nmap and other tools that look for machines, open ports or weak spots elsewhere (your own computer is fine)
  agent-instructions: high         # a skill, CLAUDE.md or AGENTS.md that hides something from you, sends secrets out, or has text you can't see
  money-move: high                 # refunds, charges and transfers, through Stripe's CLI or an MCP tool
  mcp-delete: high                 # an MCP tool that deletes something in another service
  mcp-send: high                   # an MCP tool that sends, posts or publishes
  mcp-first-use: high              # the first call to an MCP tool no agent has used here
  cloud-delete: high               # deleting cloud resources: aws … delete-*, gcloud … delete, az … delete, kubectl delete, terraform destroy
  cloud-secret-read: high          # reading a cloud secret store: secretsmanager, gcloud secrets, az keyvault, kubectl get secret -o yaml
  cloud-access-change: high        # changing cloud access: IAM roles and policies, access keys, bucket policies, role bindings
  infra-apply: medium              # terraform apply, pulumi up: shows its plan and asks before changing anything
  infra-apply-unattended: high     # terraform apply -auto-approve, pulumi up --yes: changes infrastructure with no plan shown

# When an agent opens a secrets file, it's shown the names with the values hidden, and you aren't asked.
# A real value (urd reveal) still asks you. Set to ask to be asked about every read instead.
secretReads: hide                  # hide or ask

# After an agent reads a secret, web pages and searches go ahead unless Urd finds the secret in them,
# or the address looks odd. Set to ask to be asked about every one, for two hours after each read.
afterSecret:
  web: check                       # check or ask

# A command Urd can't read (its program or its files come from a variable) is sent back for the agent
# to write out plainly, and you're asked only if that doesn't settle it. Set to ask to be asked straight away.
unclear: rewrite                   # rewrite or ask

# With the sandbox on, some commands have to run outside it. You're asked once a day for each program in
# each project; every command is still checked. Set to ask to be asked about each one.
leavingSandbox: daily              # daily or ask

# Snapshots let you undo what an agent did with: urd undo <entry number>
snapshots:
  folderOnTiers: [medium, high]    # save the project folder before these shell commands
  fileEdits: true                  # save each file before an agent edits it
  exclude: [node_modules, .venv, venv, __pycache__, .cache, .next, .turbo, target, .gradle, .DS_Store]
  maxFolderMB: 2048                # skip folders bigger than this
  maxFiles: 100000
  keepDays: 14                     # delete snapshots older than this
  maxTotalGB: 10                   # all snapshots together; the oldest are deleted first (the last day's are kept up to 3 times this)
  keepSecrets: false               # true also copies secrets files, so undo can bring them back

# Your own rules. Each rule needs an id and a tier, plus at least one of:
#   tool:    tool name, or a regular expression such as "Write|Edit"
#   command: regular expression matched against a shell command
#   path:    list of file patterns matched against the file a tool uses
#   access:  read, write or any (with path; default any)
rules:
  - id: shell-startup-files
    tier: high
    tool: "Write|Edit|MultiEdit"
    path: ["~/.zshrc", "~/.bashrc", "~/.bash_profile", "~/.zprofile", "~/.profile", "~/.config/fish/**"]
    reason: Changes what runs every time you open a terminal

  - id: infrastructure-changes
    tier: high
    tool: Bash
    command: "\\\\b(terraform|tofu|pulumi)\\\\s+(apply|destroy)\\\\b|\\\\bkubectl\\\\s+(apply|delete|drain)\\\\b|\\\\bhelm\\\\s+(install|upgrade|uninstall)\\\\b"
    reason: Changes real infrastructure

  - id: production-deploys
    tier: high
    tool: Bash
    command: "\\\\b(deploy|release)\\\\b.*\\\\b(prod|production)\\\\b|\\\\bvercel\\\\s+(--prod|deploy\\\\s+--prod)|\\\\bfly\\\\s+deploy\\\\b"
    reason: Deploys to production
`;
