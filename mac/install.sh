#!/bin/bash
# Installs the hourly trigger on this Mac (a per-user launchd agent; no admin rights needed).
#   bash mac/install.sh            install or update
#   bash mac/uninstall.sh          remove it
# Needs the GitHub CLI signed in to an account that can run workflows in the repository (gh auth login).
set -euo pipefail
LABEL="com.call-connectivity.monitor"
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/Library/Application Support/call-connectivity"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/call-connectivity-monitor.log"

GH="$(command -v gh || true)"
if [ -z "$GH" ]; then echo "GitHub CLI (gh) is not installed: brew install gh, then gh auth login"; exit 1; fi
if ! "$GH" auth status >/dev/null 2>&1; then echo "gh is not signed in: run gh auth login first"; exit 1; fi

mkdir -p "$APP_DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cp "$HERE/trigger-monitor.sh" "$APP_DIR/trigger-monitor.sh"
chmod 755 "$APP_DIR/trigger-monitor.sh"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$APP_DIR/trigger-monitor.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>GH_BIN</key><string>$GH</string>
    <key>PATH</key><string>$(dirname "$GH"):/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <!-- Every hour on the hour; a run missed while the Mac slept happens on wake. -->
  <key>StartCalendarInterval</key><dict><key>Minute</key><integer>0</integer></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST
plutil -lint "$PLIST" >/dev/null

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed: the monitor will be triggered every hour on the hour (and once now)."
echo "Log: $LOG"
