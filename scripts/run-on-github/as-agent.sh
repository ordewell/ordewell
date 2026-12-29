#!/usr/bin/env bash
# Runs agent.sh under the account machine.sh made, and takes over what it left.
#
#   as-agent.sh plan|run <folder for what comes back>
#
# Read back as that account too: a link left in place of a file then reaches
# nothing the account could not read itself.
set -euo pipefail

work=$1 out=$2
path="/home/agent/opencode/node_modules/.bin:${PATH//\/home\/runner/\/etc\/skel}"
# What an agent prints is only text: GitHub acts on lines of a log that look like its commands.
quiet=$(cat /proc/sys/kernel/random/uuid)
echo "::stop-commands::$quiet"
(cd / && sudo --user=agent --set-home --preserve-env=TEXT,MODEL,MODEL_KEY,FINGERPRINT,BASE,BRANCH \
  env PATH="$path" bash /opt/run-on-github/agent.sh "$work") || echo "agent.sh ended with $?"
sudo pkill -KILL -u agent || true
echo "::$quiet::"

mkdir -p "$out"
for file in code session.json said.txt log.txt run.json after.json result.bundle; do
  sudo --user=agent test -f "/home/agent/out/$file" || continue
  # shellcheck disable=SC2024 # The file is meant to be the runner's own.
  # One byte over the most a file may have, so that the next job sees it was cut.
  sudo --user=agent head -c 100000001 "/home/agent/out/$file" > "$out/$file"
done
# In a public repository anyone may read these, and GitHub masks a secret in logs alone.
node "$(dirname "${BASH_SOURCE[0]}")/redact.mjs" "$out"
