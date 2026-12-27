#!/bin/bash
# Remove Urd from macOS. Usage: sudo bash ./scripts/uninstall-macos.sh
# Add --keep-record to keep the policy and the record of past agent actions.

set -uo pipefail

if [[ $EUID -ne 0 ]]; then echo "Run with sudo: sudo bash $0" >&2; exit 1; fi
KEEP=0
PREFIX=/usr/local
[[ -d /Library/Urd/lib/urd ]] && PREFIX=/Library/Urd
[[ "${1:-}" == "--keep-record" ]] && KEEP=1

# Files locked with `sudo urd lock` would stay locked with nothing to unlock them, so unlock first.
echo "0/4 Unlocking files locked with urd lock"
[[ -x $PREFIX/lib/urd/bin/urd ]] && $PREFIX/lib/urd/bin/urd unlock --all || true

# Joined to a company: leave it, so its admins hear this from Urd rather than wondering why it went quiet.
URD_LIB=$PREFIX/lib/urd
if [[ -f "$PREFIX/var/urd/fleet.json" && -x "$URD_LIB/bin/urd" ]]; then "$URD_LIB/bin/urd" unenroll 2>/dev/null | head -1 || true; fi

# Remove the hook first, so Claude Code stops waiting on Urd before Urd goes away.
echo "1/4 Disconnecting Claude Code, Cursor and Antigravity"
rm -f "/Library/Application Support/ClaudeCode/managed-settings.d/50-urd.json"
rm -f "/Library/Application Support/ClaudeCode/managed-settings.d/60-urd-sandbox.json"
# Take Urd's hooks out of Cursor's system-wide hooks file, keeping any others.
CURSOR_HOOKS="/Library/Application Support/Cursor/hooks.json"
if [[ -f "$CURSOR_HOOKS" && -x $PREFIX/lib/urd/node ]]; then
  $PREFIX/lib/urd/node --no-warnings $PREFIX/lib/urd/dist/src/cli.js uninstall-hook --cursor --managed || true
fi
# OpenCode, Codex, GitHub Copilot CLI and Gemini CLI: only Urd's part of their system settings.
[[ -x $PREFIX/lib/urd/bin/urd ]] && { $PREFIX/lib/urd/bin/urd uninstall-hook --system || true; }
if [[ -n "${SUDO_USER:-}" && -x $PREFIX/lib/urd/bin/urd ]]; then
  TARGET_HOME=$(dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | awk '{print $2}')
  sudo -u "$SUDO_USER" URD_USER_HOME="$TARGET_HOME" $PREFIX/lib/urd/bin/urd uninstall-hook >/dev/null 2>&1 || true
  sudo -u "$SUDO_USER" URD_USER_HOME="$TARGET_HOME" $PREFIX/lib/urd/bin/urd uninstall-hook --antigravity >/dev/null 2>&1 || true
  # Desktop notifications
  launchctl bootout "gui/$(id -u "$SUDO_USER")/dev.urd.notify" 2>/dev/null || true
  rm -f "$TARGET_HOME/Library/LaunchAgents/dev.urd.notify.plist"
fi

# The lookout, if it was turned on.
[[ -x $PREFIX/lib/urd/bin/urd ]] && { $PREFIX/lib/urd/bin/urd lookout off >/dev/null 2>&1 || true; }
launchctl bootout system /Library/LaunchDaemons/dev.urd.lookout.plist 2>/dev/null || true
rm -rf /Library/LaunchDaemons/dev.urd.lookout.plist $PREFIX/lib/urd-lookout /var/log/urd-lookout.log

echo "2/4 Stopping the daemon"
launchctl bootout system /Library/LaunchDaemons/dev.urd.daemon.plist 2>/dev/null || true
rm -f /Library/LaunchDaemons/dev.urd.daemon.plist

echo "3/4 Removing Urd's files"
rm -f /usr/local/bin/urd
rm -rf $PREFIX/lib/urd $PREFIX/var/run/urd
if [[ $KEEP -eq 1 ]]; then
  echo "    Kept the policy ($PREFIX/etc/urd) and the record ($PREFIX/var/urd)"
else
  rm -rf $PREFIX/etc/urd $PREFIX/var/urd $PREFIX/var/log/urd.log $PREFIX/var/log/urd
  [[ "$PREFIX" == /Library/Urd ]] && rm -rf /Library/Urd
fi

echo "4/4 Removing the _urd system user"
if [[ $KEEP -eq 0 ]]; then
  dscl . -delete /Users/_urd 2>/dev/null || true
  dscl . -delete /Groups/_urd 2>/dev/null || true
else
  echo "    Kept the _urd user, because it owns the kept record"
fi

echo; echo "Urd has been removed."
