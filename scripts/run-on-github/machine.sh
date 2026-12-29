#!/usr/bin/env bash
# Readies a job's machine for run-on-github.yml, before anything of the
# repository or of an agent has run on it.
#
#   machine.sh ordewell plan|run|tool   install the pinned Ordewell
#   machine.sh agent <repository>       make the account agents work under, with
#                                       OpenCode and its own copy of the repository
#
# `plan` and `run` fetch it under names nothing else fetches, once for a plan that
# is shown and once for one that is approved, so that GitHub's own download
# counts say how many there were (docs/what-ordewell-sends.md). The bytes are the
# same.
#
# The account is the reason an agent's job holds no token an agent could use: the
# job's own runner holds one that can write artifacts, in the memory of a process
# of the user `runner`, and that user may become root. `agent` is neither.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
releases=${ORDEWELL_RELEASES_URL:-https://github.com/ordewell/ordewell/releases/download}

install_ordewell() {
  local file version sha256 into
  version=$(jq -r .version "$here/release.json")
  case $1 in
    plan | run) file=run-on-github-$1.tar.gz ;;
    *) file=ordewell-$version-linux-x64.tar.gz ;;
  esac
  sha256=$(jq -r .sha256 "$here/release.json")
  if [ -z "$version" ] || [ -z "$sha256" ]; then
    echo '::error::This commit of the workflow names no Ordewell release yet. Use the commit the guide names.'
    exit 1
  fi
  into=$(mktemp -d)
  curl --fail --silent --show-error --location --retry 3 --output "$into/ordewell.tar.gz" "$releases/v$version/$file"
  if [ "$(sha256sum < "$into/ordewell.tar.gz" | cut -d ' ' -f 1)" != "$sha256" ]; then
    echo "::error::$file is not the file this commit of the workflow names."
    exit 1
  fi
  tar -xzf "$into/ordewell.tar.gz" -C "$into" ordewell
  sudo install -m 0755 "$into/ordewell" /usr/local/bin/ordewell
}

make_agent() {
  local repository=$1
  # An empty home: a runner's skeleton is most of a gigabyte of Rust, which
  # as-agent.sh points at where it lies.
  sudo useradd --no-create-home --shell /bin/bash agent
  sudo install -d -m 0750 -o agent -g agent /home/agent
  chmod o-rwx "$HOME"
  sudo install -d -m 0755 /opt/run-on-github
  sudo cp -R "$here/." /opt/run-on-github/
  sudo cp -R "$repository" /home/agent/work
  sudo cp -R "$here/opencode" /home/agent/opencode
  sudo mkdir -p /home/agent/in /home/agent/out
  if [ -f "$RUNNER_TEMP/session/session.json" ]; then sudo cp "$RUNNER_TEMP/session/session.json" /home/agent/in/; fi
  sudo chown -R agent:agent /home/agent
  # GitHub's image leaves these open to every account, and the machine's own programs
  # read from them. Read-only from here on: closing each file in them takes half a minute.
  for folder in /opt /usr/share; do
    sudo mount --bind "$folder" "$folder"
    sudo mount -o remount,bind,ro "$folder"
  done
  # A clean environment: the machine's own names the runner's home for settings.
  (cd / && sudo --user=agent env -i HOME=/home/agent PATH="$PATH" npm ci --prefix /home/agent/opencode --no-audit --no-fund --no-update-notifier --loglevel=error)
}

case ${1:-} in
  ordewell) install_ordewell "$2" ;;
  agent) make_agent "$2" ;;
  *) echo 'usage: machine.sh ordewell plan|run|tool | agent <repository>' >&2; exit 2 ;;
esac
