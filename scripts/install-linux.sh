#!/bin/bash
# Install Urd on Linux (systemd) so the daemon runs as its own system user (urd).
# See install-macos.sh for why. Usage: sudo ./scripts/install-linux.sh

set -euo pipefail

#
# On a cloud machine or server, where no one runs sudo from their own account (cloud-init, a
# startup script, an image build), name the account the agents run as, and join the company too:
#   sudo ./scripts/install-linux.sh --user ubuntu --enroll https://control.example.com urd_enroll_…

if [[ $EUID -ne 0 ]]; then echo "Run with sudo: sudo $0" >&2; exit 1; fi
TARGET_USER="${SUDO_USER:-}"
ENROLL_URL=""; ENROLL_TOKEN=""; MODE_FLAG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) TARGET_USER="${2:-}"; shift 2 ;;
    --shadow|--no-shadow) MODE_FLAG="$1"; shift ;;
    --enroll) ENROLL_URL="${2:-}"; ENROLL_TOKEN="${3:-}"; shift 3 || { echo "Usage: --enroll <control centre address> <token>" >&2; exit 1; } ;;
    *) echo "Unknown option: $1 (options: --user NAME, --enroll URL TOKEN, --shadow, --no-shadow)" >&2; exit 1 ;;
  esac
done
if [[ -z "$TARGET_USER" || "$TARGET_USER" == "root" ]]; then
  echo "Name the account your agents run as: sudo $0 --user NAME (or run it with sudo from that account)." >&2
  echo "Agents running as root can switch Urd off, so Urd watches a normal account." >&2
  exit 1
fi
getent passwd "$TARGET_USER" >/dev/null || { echo "There's no account called $TARGET_USER on this machine." >&2; exit 1; }
TARGET_HOME=$(getent passwd "$TARGET_USER" | cut -d: -f6)
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# From urd-setup: the Node.js that's running it. Otherwise, the one your own Terminal finds.
NODE_BIN="${URD_SETUP_NODE:-$(sudo -u "$TARGET_USER" bash -lc 'command -v node' 2>/dev/null || command -v node || true)}"
if [[ -z "$NODE_BIN" ]]; then
  echo "Node.js 22.13 or later is needed. On Ubuntu or Debian:" >&2
  echo "  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs" >&2
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".").map(Number).slice(0,2).join(".")')"
if ! "$NODE_BIN" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)'; then
  echo "Node.js 22.13 or later is needed; this machine has $NODE_MAJOR." >&2; exit 1
fi
[[ -f "$SRC_DIR/dist/src/cli.js" ]] || { echo "Build Urd first: npm install && npm run build" >&2; exit 1; }

LIB=/opt/urd
ETC=/etc/urd
VAR=/var/lib/urd
SOCK=/run/urd/urd.sock

# Urd runs from its own copy of Node.js. Homebrew's needs other files next to it, so a copy doesn't
# start: found out here, before anything installed is touched.
TRY=$(mktemp -d); cp "$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")" "$TRY/node"
if ! "$TRY/node" -e 0 >/dev/null 2>&1; then
  rm -rf "$TRY"
  echo "Your Node.js ($NODE_BIN) can't be copied: it needs other files from the folder it's in, as Homebrew's does." >&2
  echo "Install Node.js from https://nodejs.org (22.13 or later), open a new Terminal window, and run this again. Nothing was changed." >&2
  exit 1
fi
rm -rf "$TRY"

source "$SRC_DIR/scripts/install-paths.sh"
for d in /opt /etc /var/lib; do
  WHY=$(unsafe_parent "$d") || { echo "$WHY can be changed by accounts other than root, so an agent could swap Urd's files there. Fix its ownership first (it should belong to root)." >&2; exit 1; }
done

echo "1/5 Creating the urd system user"
id urd >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin urd

echo "2/5 Copying Urd and Node.js to $LIB"
rm -rf "$LIB"; mkdir -p "$LIB/bin"
cp -R "$SRC_DIR/dist" "$SRC_DIR/node_modules" "$SRC_DIR/dashboard" "$SRC_DIR/package.json" "$LIB/"
# The dashboard draws with the same files as the phone app.
mkdir -p "$LIB/relay" && cp -R "$SRC_DIR/relay/public" "$LIB/relay/"
cp "$(readlink -f "$NODE_BIN")" "$LIB/node"
write_launcher "$SRC_DIR/scripts/launcher.sh" "$LIB/bin/urd" "$LIB" "$ETC" "$VAR" "$SOCK"
mkdir -p "$LIB/shims"; "$LIB/node" --no-warnings "$LIB/dist/src/cli.js" install-shims "$LIB/shims" --command "/usr/bin/env URD_SOCKET=$SOCK URD_PORT= $LIB/bin/urd" >/dev/null
chown -R root:root "$LIB"; chmod -R go-w "$LIB"; chmod 755 "$LIB/bin/urd" "$LIB/node"
ln -sf "$LIB/bin/urd" /usr/local/bin/urd

echo "3/5 Creating the policy"
mkdir -p "$ETC"; chmod 755 "$ETC"
FRESH=0
if [[ ! -f "$ETC/policy.yaml" ]]; then
  FRESH=1
  URD_POLICY="$ETC/policy.yaml" URD_HOME=/tmp "$LIB/node" --no-warnings "$LIB/dist/src/cli.js" init
  chmod 644 "$ETC/policy.yaml"
fi

echo "4/5 Starting the daemon with systemd"
cat > /etc/systemd/system/urd.service <<EOF
[Unit]
Description=Urd agent control layer
After=network.target
# Keep trying after repeated crashes (hooks block while Urd is down); your phone hears if it keeps crashing.
StartLimitIntervalSec=0

[Service]
User=urd
Group=urd
Environment=URD_HOME=$VAR
Environment=URD_POLICY=$ETC/policy.yaml
Environment=URD_USER_HOME=$TARGET_HOME
ExecStart=$LIB/node --no-warnings $LIB/dist/src/cli.js daemon --socket $SOCK --allow-uid $(id -u "$TARGET_USER")
StateDirectory=urd
StateDirectoryMode=0700
RuntimeDirectory=urd
RuntimeDirectoryMode=0755
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now urd.service
for _ in $(seq 1 20); do [[ -S "$SOCK" ]] && break; sleep 0.25; done
[[ -S "$SOCK" ]] || { echo "The daemon did not start: journalctl -u urd" >&2; exit 1; }

echo "5/5 Connecting Claude Code through a root-owned managed setting"
"$LIB/bin/urd" install-hook --managed --command "$LIB/bin/urd hook --socket $SOCK"
# Cursor: its system-wide hooks file, so agents can't remove Urd's hooks.
"$LIB/bin/urd" install-hook --cursor --managed --command "$LIB/bin/urd hook --socket $SOCK"
# OpenCode, Codex, GitHub Copilot CLI and Gemini CLI: system-wide settings only root can change.
"$LIB/bin/urd" install-hook --system --command "$LIB/bin/urd hook --socket $SOCK" || echo "  (The agents named above aren't connected; the others are)"
# Antigravity: its hooks file is in your home folder; Urd blocks agents from changing it.
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" install-hook --antigravity --command "$LIB/bin/urd hook --socket $SOCK" || echo "  (Antigravity hooks not installed; run: urd install-hook --antigravity)"
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook --cursor >/dev/null 2>&1 || true
# Remove any development-mode hook from the user's own settings.
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook >/dev/null || true
if [[ -n "$ENROLL_URL" ]]; then
  echo "Joining the company's control centre"
  if [[ -f "$VAR/fleet.json" ]]; then
    echo "  Already joined; leaving it as it is."
  else
    "$LIB/bin/urd" enroll "$ENROLL_URL" "$ENROLL_TOKEN"
    systemctl restart urd.service
  fi
fi
# First install: shadow mode (a quiet start) or normal mode. A machine joining a company starts in
# normal mode unless --shadow is given: the company's policy decides. Updates keep what you have.
if [[ $FRESH -eq 1 ]]; then
  [[ -z "${MODE_FLAG:-}" && -n "$ENROLL_URL" ]] && MODE_FLAG=--no-shadow
  URD_CLI="$LIB/bin/urd"
  source "$SRC_DIR/scripts/choose-mode.sh"
  choose_mode "${MODE_FLAG:-}"
fi
# The lookout, if you turned it on: start it again with the new version.
if [[ -f /Library/LaunchDaemons/dev.urd.lookout.plist || -f /etc/systemd/system/urd-lookout.service ]]; then
  "$LIB/bin/urd" lookout on --update || echo "  (The lookout didn't start again. Run: sudo urd lookout on)"
fi
echo; echo "Done. Check it with: urd doctor"
