#!/bin/bash
# Remove Urd from macOS. Usage: sudo bash ./scripts/uninstall-macos.sh
# Add --keep-record to keep the policy and the record of past agent actions.

set -uo pipefail

if [[ $EUID -ne 0 ]]; then echo "Run with sudo: sudo bash $0" >&2; exit 1; fi
KEEP=0
[[ "${1:-}" == "--keep-record" ]] && KEEP=1

# Files locked with `sudo urd lock` would stay locked with nothing to unlock them, so unlock first.
echo "0/4 Unlocking files locked with urd lock"
[[ -x /usr/local/lib/urd/bin/urd ]] && /usr/local/lib/urd/bin/urd unlock --all || true

# Remove the hook first, so Claude Code stops waiting on Urd before Urd goes away.
echo "1/4 Disconnecting Claude Code, Cursor and Antigravity"
rm -f "/Library/Application Support/ClaudeCode/managed-settings.d/50-urd.json"
# Take Urd's hooks out of Cursor's system-wide hooks file, keeping any others.
CURSOR_HOOKS="/Library/Application Support/Cursor/hooks.json"
if [[ -f "$CURSOR_HOOKS" && -x /usr/local/lib/urd/node ]]; then
  /usr/local/lib/urd/node --no-warnings /usr/local/lib/urd/dist/src/cli.js uninstall-hook --cursor --managed || true
fi
if [[ -n "${SUDO_USER:-}" && -x /usr/local/lib/urd/bin/urd ]]; then
  TARGET_HOME=$(dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | awk '{print $2}')
  sudo -u "$SUDO_USER" URD_USER_HOME="$TARGET_HOME" /usr/local/lib/urd/bin/urd uninstall-hook >/dev/null 2>&1 || true
  sudo -u "$SUDO_USER" URD_USER_HOME="$TARGET_HOME" /usr/local/lib/urd/bin/urd uninstall-hook --antigravity >/dev/null 2>&1 || true
  # Desktop notifications
  launchctl bootout "gui/$(id -u "$SUDO_USER")/dev.urd.notify" 2>/dev/null || true
  rm -f "$TARGET_HOME/Library/LaunchAgents/dev.urd.notify.plist"
fi

echo "2/4 Stopping the daemon"
launchctl bootout system /Library/LaunchDaemons/dev.urd.daemon.plist 2>/dev/null || true
rm -f /Library/LaunchDaemons/dev.urd.daemon.plist

echo "3/4 Removing Urd's files"
rm -f /usr/local/bin/urd
rm -rf /usr/local/lib/urd /usr/local/var/run/urd
if [[ $KEEP -eq 1 ]]; then
  echo "    Kept the policy (/usr/local/etc/urd) and the record (/usr/local/var/urd)"
else
  rm -rf /usr/local/etc/urd /usr/local/var/urd /usr/local/var/log/urd.log /usr/local/var/log/urd
fi

echo "4/4 Removing the _urd system user"
if [[ $KEEP -eq 0 ]]; then
  dscl . -delete /Users/_urd 2>/dev/null || true
  dscl . -delete /Groups/_urd 2>/dev/null || true
else
  echo "    Kept the _urd user, because it owns the kept record"
fi

echo; echo "Urd has been removed."
