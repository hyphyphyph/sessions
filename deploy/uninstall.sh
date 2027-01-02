#!/bin/sh
# Removes the daemon. Provider logins, projects and handoff worktrees are kept unless --purge is given. What is in boxes is always kept.
set -eu
CONF="${XDG_CONFIG_HOME:-$HOME/.config}"; DATA="${XDG_DATA_HOME:-$HOME/.local/share}/sessions"
systemctl --user disable --now jibjarb 2>/dev/null || true
systemctl --user disable --now sessions 2>/dev/null || true # its name before the app was renamed
# Turns have a group of their own each and would go on for a while.
systemctl --user stop 'jibjarb-turn-*.scope' 'sessions-turn-*.scope' 2>/dev/null || true
# Boxes and their image, only those of this installation: others may use Podman too. Through its socket where there is one, as the daemon does.
if command -v podman >/dev/null; then
  SOCK="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock"
  pod() { if [ -S "$SOCK" ]; then podman --url "unix://$SOCK" "$@"; else podman "$@"; fi; }
  for c in $(pod ps -aq --filter "label=jibjarb.data=$DATA" 2>/dev/null); do pod rm -f -t 2 "$c" >/dev/null || echo "The container $c could not be removed." >&2; done
  for i in $(pod images -q --filter "label=jibjarb.data=$DATA" 2>/dev/null | sort -u); do pod rmi "$i" >/dev/null || echo "The image $i could not be removed." >&2; done
fi
rm -f "$CONF/systemd/user/jibjarb.service" "$HOME/.local/bin/jibjarb" "$CONF/systemd/user/sessions.service" "$HOME/.local/bin/sessions"
rm -rf "$HOME/.local/lib/sessions"
systemctl --user daemon-reload 2>/dev/null || true
rm -f "$CONF/jibjarb/credential" "$CONF/sessions/credential" # the second is where it was before
[ -z "$(ls -A "$DATA/boxes" 2>/dev/null)" ] || echo "Kept what was in the boxes, which may hold unfinished work: $DATA/boxes, one folder for each session, with the repositories in home/. Delete it yourself once you have looked."
if [ "${1:-}" = "--purge" ]; then
  if [ -n "$(ls -A "$DATA/boxes" 2>/dev/null)" ]; then echo "Kept $DATA because of the boxes in it." >&2; elif [ -n "$(ls -A "$DATA/worktrees" 2>/dev/null)" ]; then echo "Kept $DATA: it still contains worktrees that may hold unfinished work." >&2; else rm -rf "$DATA"; fi
  echo "Kept $CONF/jibjarb, which may contain provider logins. Delete it yourself if you no longer need them."
fi
echo "Uninstalled. An administrator should also disconnect this machine in JibJarb."
