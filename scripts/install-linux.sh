#!/bin/bash
# Install Urd on Linux (systemd) so the daemon runs as its own system user (urd).
# See install-macos.sh for why. Usage: sudo ./scripts/install-linux.sh

set -euo pipefail

if [[ $EUID -ne 0 ]]; then echo "Run with sudo: sudo $0" >&2; exit 1; fi
TARGET_USER="${SUDO_USER:-}"
if [[ -z "$TARGET_USER" || "$TARGET_USER" == "root" ]]; then
  echo "Run this with sudo from your own account, so Urd knows whose agents to watch." >&2
  exit 1
fi
TARGET_HOME=$(getent passwd "$TARGET_USER" | cut -d: -f6)
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(sudo -u "$TARGET_USER" bash -lc 'command -v node' || true)"
[[ -n "$NODE_BIN" ]] || { echo "Node.js 22.13 or later is needed." >&2; exit 1; }
[[ -f "$SRC_DIR/dist/src/cli.js" ]] || { echo "Build Urd first: npm install && npm run build" >&2; exit 1; }

LIB=/opt/urd
ETC=/etc/urd
VAR=/var/lib/urd
SOCK=/run/urd/urd.sock

echo "1/5 Creating the urd system user"
id urd >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin urd

echo "2/5 Copying Urd and Node.js to $LIB"
rm -rf "$LIB"; mkdir -p "$LIB/bin"
cp -R "$SRC_DIR/dist" "$SRC_DIR/node_modules" "$SRC_DIR/dashboard" "$SRC_DIR/package.json" "$LIB/"
cp "$(readlink -f "$NODE_BIN")" "$LIB/node"
cat > "$LIB/bin/urd" <<EOF
#!/bin/sh
: "\${URD_SOCKET:=$SOCK}"
: "\${URD_POLICY:=$ETC/policy.yaml}"
: "\${URD_HOME:=$VAR}"
export URD_SOCKET URD_POLICY URD_HOME
exec "$LIB/node" --no-warnings "$LIB/dist/src/cli.js" "\$@"
EOF
mkdir -p "$LIB/shims"; "$LIB/node" --no-warnings "$LIB/dist/src/cli.js" install-shims "$LIB/shims" --command "/usr/bin/env URD_SOCKET=$SOCK URD_PORT= $LIB/bin/urd" >/dev/null
chown -R root:root "$LIB"; chmod -R go-w "$LIB"; chmod 755 "$LIB/bin/urd" "$LIB/node"
ln -sf "$LIB/bin/urd" /usr/local/bin/urd

echo "3/5 Creating the policy"
mkdir -p "$ETC"; chmod 755 "$ETC"
if [[ ! -f "$ETC/policy.yaml" ]]; then
  URD_POLICY="$ETC/policy.yaml" URD_HOME=/tmp "$LIB/node" --no-warnings "$LIB/dist/src/cli.js" init
  chmod 644 "$ETC/policy.yaml"
fi

echo "4/5 Starting the daemon with systemd"
cat > /etc/systemd/system/urd.service <<EOF
[Unit]
Description=Urd agent control layer
After=network.target

[Service]
User=urd
Group=urd
Environment=URD_HOME=$VAR
Environment=URD_POLICY=$ETC/policy.yaml
Environment=URD_USER_HOME=$TARGET_HOME
ExecStart=$LIB/node --no-warnings $LIB/dist/src/cli.js daemon --socket $SOCK
StateDirectory=urd
StateDirectoryMode=0700
RuntimeDirectory=urd
RuntimeDirectoryMode=0755
Restart=always
RestartSec=1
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
# Antigravity: its hooks file is in your home folder; Urd blocks agents from changing it.
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" install-hook --antigravity --command "$LIB/bin/urd hook --socket $SOCK" || echo "  (Antigravity hooks not installed; run: urd install-hook --antigravity)"
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook --cursor >/dev/null 2>&1 || true
# Remove any development-mode hook from the user's own settings.
sudo -u "$TARGET_USER" URD_USER_HOME="$TARGET_HOME" "$LIB/bin/urd" uninstall-hook >/dev/null || true
echo; echo "Done. Check it with: urd doctor"
