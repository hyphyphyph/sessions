#!/bin/sh
# Installs the Sessions daemon for the current user. Nothing runs as root.
set -eu
HUB="${SESSIONS_HUB:-__HUB__}"
[ "$(id -u)" -ne 0 ] || { echo "Run this as the unprivileged user that will run the agents, not root." >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js 24 or newer is required." >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || { echo "Node.js 24 or newer is required, found $(node -v)." >&2; exit 1; }
command -v npm >/dev/null || { echo "npm is required." >&2; exit 1; }
command -v git >/dev/null || { echo "git is required." >&2; exit 1; }
LIB="$HOME/.local/lib/sessions"; BIN="$HOME/.local/bin"; UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$LIB" "$BIN" "$UNIT"
curl -fsSL "$HUB/download/sessions.mjs" -o "$LIB/sessions.mjs.new"
# Published by Anthropic under its own terms, so it comes from npm and not from the hub.
npm install --prefix "$LIB" --omit=optional --no-audit --no-fund --silent "@anthropic-ai/claude-agent-sdk@__SDK__"
mv "$LIB/sessions.mjs.new" "$LIB/sessions.mjs"
node "$LIB/sessions.mjs" --help >/dev/null; chmod 755 "$LIB/sessions.mjs"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v node)" "$LIB/sessions.mjs" > "$BIN/sessions"; chmod 755 "$BIN/sessions"
cat > "$UNIT/sessions.service" <<UNITFILE
[Unit]
Description=Sessions daemon
After=network-online.target

[Service]
ExecStart=$BIN/sessions run
Environment=PATH=$PATH
Restart=always
RestartSec=3
KillMode=mixed
TimeoutStopSec=25
NoNewPrivileges=yes

[Install]
WantedBy=default.target
UNITFILE
systemctl --user daemon-reload 2>/dev/null || true
echo "Installed. Next: $BIN/sessions enroll $HUB"
echo "To keep it running after you log out: loginctl enable-linger"
