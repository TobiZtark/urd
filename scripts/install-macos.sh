#!/bin/bash
# Install Urd on macOS so the daemon runs as its own system user (_urd).
#
# Why: your AI agents run as you. If Urd's record, policy and program also
# belonged to you, an agent could change or stop them. Here they belong to
# root or _urd instead, so an agent can't touch them without your password.
#
# Usage, either:
#   sudo urd-setup                         (after: npm install -g @urd/urd, or a checked release's .tgz)
#   sudo ./scripts/install-macos.sh        (from the unpacked folder, after npm install && npm run build)
#
# Tested on macOS with Claude Code, Cursor and Antigravity. Read it before running it.

set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi
TARGET_USER="${SUDO_USER:-}"
if [[ -z "$TARGET_USER" || "$TARGET_USER" == "root" ]]; then
  echo "Run this with sudo from your own account, so Urd knows whose agents to watch." >&2
  exit 1
fi
TARGET_HOME=$(dscl . -read "/Users/$TARGET_USER" NFSHomeDirectory | awk '{print $2}')

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# From urd-setup: the Node.js that's running it. Otherwise, the one your own Terminal finds.
NODE_BIN="${URD_SETUP_NODE:-$(sudo -u "$TARGET_USER" -i command -v node || true)}"
if [[ -z "$NODE_BIN" ]]; then
  echo "Node.js 22.13 or later is needed. Install it first." >&2
  exit 1
fi
if [[ ! -f "$SRC_DIR/dist/src/cli.js" ]]; then
  echo "Build Urd first: npm install && npm run build" >&2
  exit 1
fi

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
# Urd's files go under /usr/local when only root can change it. Homebrew on an Intel Mac makes
# /usr/local/lib and its neighbours yours, so an agent running as you could swap Urd's root-owned
# folder for its own copy; there, Urd goes in /Library/Urd instead.
PREFIX=/usr/local
if ! WHY=$(unsafe_parent /usr/local/lib && unsafe_parent /usr/local/etc && unsafe_parent /usr/local/var); then
  PREFIX=/Library/Urd
  echo "$WHY can be changed by accounts other than root (Homebrew does this on Intel Macs), so Urd installs in $PREFIX instead."
  mkdir -p "$PREFIX"; chown root:wheel "$PREFIX"; chmod 755 "$PREFIX"
  if ! WHY=$(unsafe_parent "$PREFIX"); then echo "$WHY can be changed by accounts other than root too, so there's no safe place to install Urd. Fix its ownership first." >&2; exit 1; fi
fi
LIB=$PREFIX/lib/urd
ETC=$PREFIX/etc/urd
VAR=$PREFIX/var/urd
RUN=$PREFIX/var/run/urd
# Urd writes and rotates its own logs here (5 MB, 3 old copies): urd.log and urd-decisions.jsonl.
LOGDIR=$PREFIX/var/log/urd
LOG=$LOGDIR/urd.log
SOCK="$RUN/urd.sock"
PLIST=/Library/LaunchDaemons/dev.urd.daemon.plist

echo "1/6 Creating the _urd system user"
if ! dscl . -read /Users/_urd >/dev/null 2>&1; then
  UID_FREE=""
  for id in $(seq 400 499); do
    if ! dscl . -search /Users UniqueID "$id" | grep -q .; then
      if ! dscl . -search /Groups PrimaryGroupID "$id" | grep -q .; then UID_FREE=$id; break; fi
    fi
  done
  [[ -n "$UID_FREE" ]] || { echo "No free system user ID found" >&2; exit 1; }
  dscl . -create /Groups/_urd
  dscl . -create /Groups/_urd PrimaryGroupID "$UID_FREE"
  dscl . -create /Users/_urd
  dscl . -create /Users/_urd UniqueID "$UID_FREE"
  dscl . -create /Users/_urd PrimaryGroupID "$UID_FREE"
  dscl . -create /Users/_urd UserShell /usr/bin/false
  dscl . -create /Users/_urd NFSHomeDirectory /var/empty
  dscl . -create /Users/_urd RealName "Urd agent control layer"
  dscl . -create /Users/_urd IsHidden 1
fi

echo "2/6 Copying Urd and Node.js to $LIB (owned by root, so agents can't replace them)"
rm -rf "$LIB"
mkdir -p "$LIB/bin"
cp -R "$SRC_DIR/dist" "$SRC_DIR/node_modules" "$SRC_DIR/dashboard" "$SRC_DIR/package.json" "$LIB/"
# The dashboard draws with the same files as the phone app.
mkdir -p "$LIB/relay" && cp -R "$SRC_DIR/relay/public" "$LIB/relay/"
cp "$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")" "$LIB/node"
write_launcher "$SRC_DIR/scripts/launcher.sh" "$LIB/bin/urd" "$LIB" "$ETC" "$VAR" "$SOCK"
chown -R root:wheel "$LIB"
mkdir -p "$LIB/shims"
"$LIB/node" --no-warnings "$LIB/dist/src/cli.js" install-shims "$LIB/shims" --command "/usr/bin/env URD_SOCKET=$SOCK URD_PORT= $LIB/bin/urd" >/dev/null
chmod -R go-w "$LIB"
chmod 755 "$LIB/bin/urd" "$LIB/node"
mkdir -p /usr/local/bin
ln -sf "$LIB/bin/urd" /usr/local/bin/urd

echo "3/6 Creating folders for the policy, the record and the socket"
if [[ "$PREFIX" != /usr/local && -d /usr/local/var/urd && ! -e "$VAR" ]]; then
  # An earlier Urd kept its files where an agent could swap them: move them, then remove the old copy.
  echo "  Moving the policy and record from /usr/local. Look over the policy afterwards: sudo nano $ETC/policy.yaml"
  launchctl bootout system "$PLIST" 2>/dev/null || true
  for _ in $(seq 1 40); do launchctl print system/dev.urd.daemon >/dev/null 2>&1 || break; sleep 0.25; done
  mkdir -p "$PREFIX/var" "$PREFIX/etc"
  mv /usr/local/var/urd "$VAR"
  [[ -d /usr/local/etc/urd ]] && mv /usr/local/etc/urd "$ETC"
  rm -rf /usr/local/lib/urd /usr/local/var/run/urd
fi
mkdir -p "$ETC" "$VAR" "$RUN" "$LOGDIR"
chown root:wheel "$ETC"; chmod 755 "$ETC"
chown _urd:_urd "$VAR"; chmod 700 "$VAR"
chown _urd:_urd "$RUN"; chmod 755 "$RUN"
chown _urd:_urd "$LOGDIR"; chmod 755 "$LOGDIR"
touch "$LOG"; chown _urd:_urd "$LOG"; chmod 644 "$LOG"
rm -f /usr/local/var/log/urd.log  # where older versions logged
FRESH=0
if [[ ! -f "$ETC/policy.yaml" ]]; then
  FRESH=1
  URD_POLICY="$ETC/policy.yaml" URD_HOME="$VAR" "$LIB/node" --no-warnings "$LIB/dist/src/cli.js" init
  chown root:wheel "$ETC/policy.yaml"; chmod 644 "$ETC/policy.yaml"
fi

echo "4/6 Connecting Claude Code, Cursor and Antigravity"
# Done before the daemon restarts, so a failed restart can't leave an old hook behind.
"$LIB/bin/urd" install-hook --managed --command "$LIB/bin/urd hook --socket $SOCK"
# Cursor: its system-wide hooks file, so agents can't remove Urd's hooks.
"$LIB/bin/urd" install-hook --cursor --managed --command "$LIB/bin/urd hook --socket $SOCK"
# OpenCode, Codex, GitHub Copilot CLI and Gemini CLI: system-wide settings only root can change.
"$LIB/bin/urd" install-hook --system --command "$LIB/bin/urd hook --socket $SOCK" || echo "  (The agents named above aren't connected; the others are)"
# Antigravity: its hooks file is in your home folder; Urd blocks agents from changing it.
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" install-hook --antigravity --command "$LIB/bin/urd hook --socket $SOCK" || echo "  (Antigravity hooks not installed; run: urd install-hook --antigravity)"
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook --cursor >/dev/null 2>&1 || true
# Remove any development-mode hook from the user's own settings.
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook >/dev/null 2>&1 || true

echo "5/6 Registering the daemon with launchd"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.urd.daemon</string>
  <key>UserName</key><string>_urd</string>
  <key>GroupName</key><string>_urd</string>
  <key>ProgramArguments</key>
  <array>
    <string>$LIB/node</string>
    <string>--no-warnings</string>
    <string>$LIB/dist/src/cli.js</string>
    <string>daemon</string>
    <string>--socket</string>
    <string>$SOCK</string>
    <string>--allow-uid</string>
    <string>$(id -u "$TARGET_USER")</string>
    <string>--log-file</string>
    <string>$LOG</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>URD_HOME</key><string>$VAR</string>
    <key>URD_POLICY</key><string>$ETC/policy.yaml</string>
    <key>URD_USER_HOME</key><string>$TARGET_HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>$LOGDIR/crash.log</string>
  <key>StandardOutPath</key><string>$LOGDIR/crash.log</string>
</dict>
</plist>
EOF
chown root:wheel "$PLIST"; chmod 644 "$PLIST"
# bootout returns before the old daemon has fully stopped; wait for it, then start the new one.
launchctl bootout system "$PLIST" 2>/dev/null || true
for _ in $(seq 1 40); do launchctl print system/dev.urd.daemon >/dev/null 2>&1 || break; sleep 0.25; done
STARTED=0
for _ in 1 2 3 4 5; do
  if launchctl bootstrap system "$PLIST" 2>/dev/null; then STARTED=1; break; fi
  sleep 1
done
if [[ $STARTED -ne 1 ]]; then
  # Already loaded: restart it in place instead.
  launchctl kickstart -k system/dev.urd.daemon || { echo "Couldn't start the daemon. See $LOG and $LOGDIR/crash.log" >&2; exit 1; }
fi

echo "6/6 Waiting for the new daemon"
VERSION=$("$LIB/node" -e "console.log(require('$LIB/package.json').version)")
OK=0
for _ in $(seq 1 40); do
  if URD_SOCKET="$SOCK" "$LIB/bin/urd" ping --version "$VERSION" >/dev/null 2>&1; then OK=1; break; fi
  sleep 0.25
done
[[ $OK -eq 1 ]] || { echo "The daemon didn't come up as version $VERSION. See $LOG and $LOGDIR/crash.log" >&2; exit 1; }

# First install: shadow mode (a quiet start, recommended) or normal mode. Updates keep what you have.
if [[ $FRESH -eq 1 ]]; then
  URD_CLI="$LIB/bin/urd"
  source "$SRC_DIR/scripts/choose-mode.sh"
  choose_mode "$@"
fi


echo
# Desktop notifications when an agent needs your approval. They have to run in your login
# session (the daemon's own user can't show any), so this is a LaunchAgent of yours.
#
# macOS drops notifications from background commands (osascript) without a word unless their
# sender has been allowed, so Urd builds a small app, "Urd Notifications", to show them. macOS
# asks you once to allow its notifications, and it appears in System Settings > Notifications.
TARGET_UID=$(id -u "$TARGET_USER")
AGENT_PLIST="$TARGET_HOME/Library/LaunchAgents/dev.urd.notify.plist"
NOTIFIER_APP="$LIB/Urd Notifications.app"
NOTIFIER_BIN=""
NOTIFIER_SRC=$(mktemp /tmp/urd-notifier.XXXXXX)
rm -rf "$NOTIFIER_APP"
if sed "s#__URD__#$LIB/bin/urd#" "$SRC_DIR/scripts/urd-notifier.applescript" > "$NOTIFIER_SRC" \
  && osacompile -s -o "$NOTIFIER_APP" "$NOTIFIER_SRC" 2>/dev/null; then
  PB=/usr/libexec/PlistBuddy
  INFO="$NOTIFIER_APP/Contents/Info.plist"
  $PB -c "Add :LSUIElement bool true" "$INFO" 2>/dev/null || $PB -c "Set :LSUIElement true" "$INFO" 2>/dev/null || true
  $PB -c "Set :CFBundleIdentifier dev.urd.notifications" "$INFO" 2>/dev/null || $PB -c "Add :CFBundleIdentifier string dev.urd.notifications" "$INFO" 2>/dev/null || true
  $PB -c "Set :CFBundleName Urd Notifications" "$INFO" 2>/dev/null || true
  # Urd's own icon, shown beside each notification.
  [[ -f "$SRC_DIR/assets/brand/urd.icns" ]] && cp "$SRC_DIR/assets/brand/urd.icns" "$NOTIFIER_APP/Contents/Resources/applet.icns" || true
  codesign --force --deep --sign - "$NOTIFIER_APP" 2>/dev/null || true
  chown -R root:wheel "$NOTIFIER_APP"; chmod -R go-w "$NOTIFIER_APP"
  NOTIFIER_BIN="$NOTIFIER_APP/Contents/MacOS/applet"
fi
rm -f "$NOTIFIER_SRC"
sudo -u "$TARGET_USER" mkdir -p "$TARGET_HOME/Library/LaunchAgents"
if [[ -n "$NOTIFIER_BIN" && -x "$NOTIFIER_BIN" ]]; then
  PROGRAM="<string>$NOTIFIER_BIN</string>"
else
  echo "  (Couldn't build the notifier app; using urd notify instead)"
  PROGRAM="<string>$LIB/bin/urd</string><string>notify</string>"
fi
{
  echo '<?xml version="1.0" encoding="UTF-8"?>'
  echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
  echo '<plist version="1.0">'
  echo '<dict>'
  echo '  <key>Label</key><string>dev.urd.notify</string>'
  echo "  <key>ProgramArguments</key><array>$PROGRAM</array>"
  echo '  <key>RunAtLoad</key><true/>'
  echo '  <key>KeepAlive</key><true/>'
  echo '  <key>ProcessType</key><string>Interactive</string>'
  echo '  <key>LimitLoadToSessionType</key><string>Aqua</string>'
  echo '</dict>'
  echo '</plist>'
} > "$AGENT_PLIST"
chown "$TARGET_USER" "$AGENT_PLIST"; chmod 644 "$AGENT_PLIST"
launchctl bootout "gui/$TARGET_UID/dev.urd.notify" 2>/dev/null || true
sleep 1
if launchctl bootstrap "gui/$TARGET_UID" "$AGENT_PLIST" 2>/dev/null; then
  sleep 4
  sudo -u "$TARGET_USER" "$LIB/bin/urd" notify --test >/dev/null 2>&1 || true
  echo "Sent a test notification. If macOS asks, allow notifications from \"Urd Notifications\"."
  echo "  Nothing showed? System Settings > Notifications > Urd Notifications > Allow notifications, and check Focus is off."
else
  echo "  (Desktop notifications start next time you log in)"
fi

sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" doctor || true
echo
if WHY=$(unsafe_parent /usr/local/bin); then :; else
  echo "Note: $WHY isn't owned by root, so another program could replace the urd command there."
  echo "      For anything with sudo, use the full path: sudo $LIB/bin/urd ..."
fi
# The lookout, if you turned it on: start it again with the new version.
if [[ -f /Library/LaunchDaemons/dev.urd.lookout.plist || -f /etc/systemd/system/urd-lookout.service ]]; then
  "$LIB/bin/urd" lookout on --update || echo "  (The lookout didn't start again. Run: sudo urd lookout on)"
fi
echo "Done: Urd $VERSION. Restart Claude Code and Cursor so they load the new hooks."
echo "Edit the policy with: sudo nano $ETC/policy.yaml   (changes apply on the next tool call)"
