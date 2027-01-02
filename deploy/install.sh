#!/bin/sh
# Installs the JibJarb daemon for the current user. Nothing runs as root.
set -eu
HUB="${SESSIONS_HUB:-__HUB__}"
[ "$(id -u)" -ne 0 ] || { echo "Run this as the unprivileged user that will run the agents, not root." >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js 24 or newer is required." >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || { echo "Node.js 24 or newer is required, found $(node -v)." >&2; exit 1; }
command -v npm >/dev/null || { echo "npm is required." >&2; exit 1; }
command -v git >/dev/null || { echo "git is required." >&2; exit 1; }
LIB="$HOME/.local/lib/sessions"; BIN="$HOME/.local/bin"; UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$LIB" "$BIN" "$UNIT"
curl -fsSL "$HUB/download/sessions.mjs" -o "$LIB/sessions.new.mjs"
[ -z "${SESSIONS_BUILD:-}" ] || echo "$SESSIONS_BUILD  $LIB/sessions.new.mjs" | sha256sum -c - >/dev/null || { echo "The download is not the version the hub announced." >&2; exit 1; }
# Published by Anthropic under its own terms, so it comes from npm and not from the hub.
# Left alone if it is there, and otherwise replaced as a whole, because a turn may be starting at this moment.
if [ "$(node -p 'require(process.argv[1]).version' "$LIB/node_modules/@anthropic-ai/claude-agent-sdk/package.json" 2>/dev/null)" != "__SDK__" ]; then
  rm -rf "$LIB/next" "$LIB/old"; mkdir "$LIB/next"
  npm install --prefix "$LIB/next" --omit=optional --no-audit --no-fund --silent "@anthropic-ai/claude-agent-sdk@__SDK__"
  if [ -d "$LIB/next/node_modules" ]; then
    [ ! -d "$LIB/node_modules" ] || mv "$LIB/node_modules" "$LIB/old"
    mv "$LIB/next/node_modules" "$LIB/node_modules"
  fi
  rm -rf "$LIB/next" "$LIB/old"
fi
# Replaced only once the new version is known to start.
node "$LIB/sessions.new.mjs" --help >/dev/null; chmod 755 "$LIB/sessions.new.mjs"
mv "$LIB/sessions.new.mjs" "$LIB/sessions.mjs"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v node)" "$LIB/sessions.mjs" > "$BIN/jibjarb"; chmod 755 "$BIN/jibjarb"
# The app used to be called Sessions. Its command and service are left for the daemon, which replaces them when it starts.
# Changes that someone made to the old service are kept.
[ ! -d "$UNIT/sessions.service.d" ] || [ -e "$UNIT/jibjarb.service.d" ] || cp -R "$UNIT/sessions.service.d" "$UNIT/jibjarb.service.d"
cat > "$UNIT/jibjarb.service" <<UNITFILE
[Unit]
Description=JibJarb daemon
After=network-online.target sessions.service
Conflicts=sessions.service

[Service]
ExecStart=$BIN/jibjarb run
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
# Boxes, the containers sessions can run in, need Podman without root. Sessions directly on the machine work without it, so nothing here stops an installation or an update.
# An update runs this too: it does not start Podman, which can take seconds, and its output is not shown to anyone.
boxes() {
  me="$(id -un)"; add=""; todo=""
  # Arch and Fedora have newuidmap anyway, Debian in a package of its own that Podman only recommends.
  if ! command -v podman >/dev/null || ! command -v newuidmap >/dev/null; then
    case "$(. /etc/os-release 2>/dev/null; echo " ${ID:-} ${ID_LIKE:-} ")" in
      *" debian "*|*" ubuntu "*) todo="sudo apt-get install -y podman uidmap passt dbus-user-session" ;;
      *" fedora "*|*" rhel "*) todo="sudo dnf install -y podman" ;;
      *" arch "*) todo="sudo pacman -S --needed podman" ;;
      *) todo="# install podman and newuidmap with the package manager of this machine" ;;
    esac
  fi
  # Numbers for the users inside a container. New ones start after everybody else's.
  from="$(cat /etc/subuid /etc/subgid 2>/dev/null | awk -F: 'BEGIN { m = 100000 } $2 + $3 > m { m = $2 + $3 } END { printf "%d", m }')"
  for k in uid gid; do
    awk -F: -v n="$me" -v i="$(id -u)" '$1 == n || $1 == i { f = 1 } END { exit !f }' "/etc/sub$k" 2>/dev/null || add="$add --add-sub${k}s $from-$((from + 65535))"
  done
  [ -z "$add" ] || todo="${todo:+$todo
  }sudo usermod$add $me
  podman system migrate"
  if [ -z "$todo" ]; then
    # To keep it off, mask it: systemctl --user mask podman.socket
    if [ -S "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock" ] || timeout 10 systemctl --user enable --now podman.socket >/dev/null 2>&1; then echo "Podman is ready: sessions can run in boxes."; return; fi
  fi
  echo "Sessions can run directly on this machine. To run them in boxes too, which needs Podman:"
  echo "  ${todo:+$todo
  }systemctl --user enable --now podman.socket"
}
boxes || true
echo "Installed. Next: $BIN/jibjarb enroll $HUB"
echo "To keep it running after you log out: loginctl enable-linger"
