#!/bin/bash
# Runs every hour from launchd (see install.sh): asks GitHub to run the monitor workflow now.
# GitHub's own schedule is best-effort and often skips runs; this makes the hourly check reliable
# whenever the Mac is awake. It only starts the workflow: no data, keys or numbers touch this Mac.
set -u
REPO="${CC_REPO:-pawankumar-bnb/call-connectivity}"
GH="${GH_BIN:-$(command -v gh)}"
ts() { date '+%Y-%m-%d %H:%M:%S'; }

if [ -z "$GH" ] || [ ! -x "$GH" ]; then echo "$(ts) gh CLI not found; reinstall with mac/install.sh"; exit 1; fi

# Right after the Mac wakes the network may not be up yet: try a few times.
for attempt in 1 2 3 4; do
  if out=$("$GH" workflow run monitor.yml -R "$REPO" --ref main 2>&1); then
    echo "$(ts) monitor run requested"
    exit 0
  fi
  echo "$(ts) attempt $attempt failed: $(echo "$out" | tail -1)"
  sleep 45
done
exit 1
