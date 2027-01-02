#!/bin/sh
# Removes the daemon. Provider logins, projects and handoff worktrees are kept unless --purge is given.
set -eu
CONF="${XDG_CONFIG_HOME:-$HOME/.config}"; DATA="${XDG_DATA_HOME:-$HOME/.local/share}/sessions"
systemctl --user disable --now jibjarb 2>/dev/null || true
systemctl --user disable --now sessions 2>/dev/null || true # its name before the app was renamed
# Turns have a group of their own each and would go on for a while.
systemctl --user stop 'jibjarb-turn-*.scope' 'sessions-turn-*.scope' 2>/dev/null || true
rm -f "$CONF/systemd/user/jibjarb.service" "$HOME/.local/bin/jibjarb" "$CONF/systemd/user/sessions.service" "$HOME/.local/bin/sessions"
rm -rf "$HOME/.local/lib/sessions"
systemctl --user daemon-reload 2>/dev/null || true
rm -f "$CONF/jibjarb/credential" "$CONF/sessions/credential" # the second is where it was before
if [ "${1:-}" = "--purge" ]; then
  if [ -n "$(ls -A "$DATA/worktrees" 2>/dev/null)" ]; then echo "Kept $DATA: it still contains worktrees that may hold unfinished work." >&2; else rm -rf "$DATA"; fi
  echo "Kept $CONF/jibjarb, which may contain provider logins. Delete it yourself if you no longer need them."
fi
echo "Uninstalled. An administrator should also disconnect this machine in JibJarb."
