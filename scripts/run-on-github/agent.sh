#!/usr/bin/env bash
# The part an agent takes part in, as an account of its own: makes the plan, or
# runs the approved one. It holds no token. All it says of itself goes to
# ~/out, which the next job reads as a stranger's.
#
#   agent.sh plan|run    with TEXT, MODEL, MODEL_KEY, FINGERPRINT, BASE, BRANCH
#
# ~/out/code is plan's or run's own exit status, or `changed` where the session
# is not the one the person was shown, `time` where the run was ended, or `key`
# where the result holds the person's key.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# Of the machine's environment an agent gets what is named here and nothing else.
for name in $(compgen -e); do
  case $name in
    TEXT | MODEL | MODEL_KEY | FINGERPRINT | BASE | BRANCH | PLAN_LIMIT | RUN_LIMIT) ;;
    PATH | HOME | USER | LOGNAME | SHELL | LANG | JAVA_HOME | ANDROID_HOME | CHROME_BIN) ;;
    *) unset "$name" ;;
  esac
done
export CI=true RUSTUP_HOME=/etc/skel/.rustup

out=~/out
cd ~/work || exit 1
export AI_PROVIDER=opencode ORCHESTRATOR_MODEL=$MODEL ORDEWELL_NO_VERSION_CHECK=1 DO_NOT_TRACK=1
variable=$(node "$here/model.mjs" "$MODEL")
if [ -n "${MODEL_KEY:-}" ] && [ -n "$variable" ]; then export "$variable=$MODEL_KEY"; fi
key=${MODEL_KEY:-}
unset MODEL_KEY
# It would put a newer version in place of the one the lockfile holds.
export OPENCODE_DISABLE_AUTOUPDATE=1
# The planner answers, retries and skips; what runs is the plan that was approved.
if [ "$1" = run ]; then export ORDEWELL_APPROVED_PLAN_ONLY=1; fi

# Commits are made in worktrees and squashed by the job that publishes them.
git config --global user.name Ordewell
git config --global user.email ordewell@users.noreply.github.com
git checkout --quiet -B "$BRANCH" "$BASE"

# Nobody is there to ask: commands run without asking, the planner answers what a
# task asks, and finished work is merged. The machine is thrown away afterwards.
{
  ordewell auto full
  ordewell supervisor act
  ordewell automerge on
  ordewell allowlist set opencode "$MODEL"
} > "$out/setup.txt" 2>&1 || { cp "$out/setup.txt" "$out/log.txt"; echo 1 > "$out/code"; exit 1; }

id=
if [ -n "${FINGERPRINT:-}" ]; then
  id=$(jq -r .meta.id ~/in/session.json)
  if ! ordewell sessions take-over ~/in/session.json --approved "$FINGERPRINT"; then
    echo changed > "$out/code"
    exit 0
  fi
fi

ended() {
  case $1 in 124 | 137) echo time ;; *) echo "$1" ;; esac > "$out/code"
}

# Read once the daemon has let go of it: its last save is what counts.
keep_session() {
  local file
  ordewell stop --server
  for file in .ordewell/sessions/*.json; do
    if [ "$(jq -r .meta.id "$file" 2> /dev/null)" = "$id" ]; then cp "$file" "$out/$1"; fi
  done
}

plan() {
  # A text that starts like a flag would be read as one.
  case $TEXT in -*) TEXT=" $TEXT" ;; esac
  local limit=(timeout --signal=INT --kill-after=30 "${PLAN_LIMIT:-10m}")
  if [ -n "$id" ]; then
    "${limit[@]}" ordewell plan --reply "$TEXT" --session-id "$id" --full
  else
    "${limit[@]}" ordewell plan --goal "$TEXT

$(cat "$here/notes.txt")" --runner opencode --full
  fi < /dev/null > "$out/said.txt" 2> >(tee "$out/log.txt" >&2)
  local code=$?
  [ -n "$id" ] || id=$(jq -r .sessionId .ordewell/last-session.json 2> /dev/null)
  # Some models write that a plan is submitted and submit none. The person would
  # be told to answer a question nobody asked, so the planner is told once.
  local words='?'
  if [ "$code" = 3 ]; then words=$(ordewell plan --json --session-id "$id" | jq -r .message); fi
  if [[ $words != *'?'* && $words != *'？'* ]]; then
    "${limit[@]}" ordewell plan --reply "$(cat "$here/nudge.txt")" --session-id "$id" --full \
      < /dev/null > "$out/said.txt" 2> >(tee "$out/log.txt" >&2)
    code=$?
  fi
  ended "$code"
  keep_session session.json
}

run() {
  timeout --signal=INT --kill-after=60 "${RUN_LIMIT:-50m}" \
    ordewell run --session-id "$id" --unattended --stop-on-limit --json < /dev/null > "$out/run.json" 2> >(tee "$out/log.txt" >&2)
  local code=$?
  ended "$code"
  if [ "$code" = 0 ]; then
    ordewell merge --yes --session-id "$id"
    git branch --force ordewell-result HEAD
    # Empty when nothing was changed: no bundle then.
    git bundle create "$out/result.bundle" "$BASE..ordewell-result" || rm -f "$out/result.bundle"
    if [ ${#key} -ge 8 ] && grep -qF -f <(printf '%s' "$key") < <(git diff --text --no-ext-diff --no-textconv "$BASE" ordewell-result); then
      rm -f "$out/result.bundle"
      echo key > "$out/code"
    fi
  fi
  keep_session after.json
}

"$1"
