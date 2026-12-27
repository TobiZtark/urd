#!/bin/bash
# Remove Urd from Linux. Usage: sudo bash ./scripts/uninstall-linux.sh
# Add --keep-record to keep the policy and the record of past agent actions.

set -uo pipefail

if [[ $EUID -ne 0 ]]; then echo "Run with sudo: sudo bash $0" >&2; exit 1; fi
KEEP=0
[[ "${1:-}" == "--keep-record" ]] && KEEP=1
LIB=/opt/urd

# Files locked with `sudo urd lock` would stay locked with nothing to unlock them, so unlock first.
echo "1/5 Unlocking files locked with urd lock"
[[ -x "$LIB/bin/urd" ]] && "$LIB/bin/urd" unlock --all || true

# Joined to a company: leave it, so its admins hear this from Urd rather than wondering why it went quiet.
URD_LIB=/opt/urd
if [[ -f "/var/lib/urd/fleet.json" && -x "$URD_LIB/bin/urd" ]]; then "$URD_LIB/bin/urd" unenroll 2>/dev/null | head -1 || true; fi

# Remove the hooks first, so agents stop waiting on Urd before Urd goes away.
echo "2/5 Disconnecting Claude Code, Cursor and Antigravity"
rm -f /etc/claude-code/managed-settings.d/50-urd.json /etc/claude-code/managed-settings.d/60-urd-sandbox.json
if [[ -x "$LIB/bin/urd" ]]; then
  "$LIB/bin/urd" uninstall-hook --cursor --managed >/dev/null 2>&1 || true
  "$LIB/bin/urd" uninstall-hook --system || true
  if [[ -n "${SUDO_USER:-}" ]]; then
    TARGET_HOME=$(getent passwd "$SUDO_USER" | cut -d: -f6)
    sudo -u "$SUDO_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook >/dev/null 2>&1 || true
    sudo -u "$SUDO_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook --antigravity >/dev/null 2>&1 || true
  fi
fi

# The lookout, if it was turned on.
systemctl disable --now urd-lookout.service 2>/dev/null || true
rm -rf /etc/systemd/system/urd-lookout.service /opt/urd-lookout

echo "3/5 Stopping the daemon"
systemctl disable --now urd.service 2>/dev/null || true
rm -f /etc/systemd/system/urd.service
systemctl daemon-reload 2>/dev/null || true

echo "4/5 Removing Urd's files"
rm -f /usr/local/bin/urd
rm -rf "$LIB" /run/urd
if [[ $KEEP -eq 1 ]]; then
  echo "    Kept the policy (/etc/urd) and the record (/var/lib/urd)"
else
  rm -rf /etc/urd /var/lib/urd
fi

echo "5/5 Removing the urd system user"
if [[ $KEEP -eq 0 ]]; then
  userdel urd 2>/dev/null || true
else
  echo "    Kept the urd user, because it owns the kept record"
fi

echo; echo "Urd has been removed."
