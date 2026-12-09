#!/bin/bash
# Removes the hourly trigger installed by mac/install.sh.
LABEL="com.call-connectivity.monitor"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
rm -rf "$HOME/Library/Application Support/call-connectivity"
echo "Removed. (The log stays at ~/Library/Logs/call-connectivity-monitor.log)"
