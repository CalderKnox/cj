#!/usr/bin/env bash
# Stop hook: keeps the atomic-commit goal registered as a hook.
#
# Blocks stopping ({"decision":"block", ...}) while any goal condition is
# unmet, re-issuing the prompt so Claude continues working toward it:
#   1. no uncommitted tracked changes        (all split into atomic commits)
#   2. no unpushed commits on main           (pushed to the remote)
#   3. the latest CI run on HEAD succeeded   (CI passes)
#   4. only "main" exists locally/remotely   (retain only the main branch)
# CHANGELOG.md freshness is part of the re-issued prompt text rather than a
# mechanical check. Every condition degrades gracefully: repo-less trees,
# missing gh, or network failures let the stop through instead of deadlocking.

set -o pipefail

PROMPT="Goal: split all tracked working-tree changes into logically independent, atomic commits using git, push them to the remote repository, ensure CI passes on the latest push, retain only the main branch locally and remotely, and keep CHANGELOG.md upgraded to describe the changes."

emit_block() {
  jq -n --arg reason "$1" '{decision: "block", suppressOutput: true, reason: $reason}'
  exit 0
}

# Not a git repo (or git unusable): nothing to enforce.
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

branch=$(git branch --show-current 2>/dev/null)
[ "$branch" = "main" ] || emit_block "$PROMPT (current branch is '$branch', not main)"

# 1. Uncommitted tracked changes (untracked scratch files do not block).
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  emit_block "$PROMPT (uncommitted tracked changes remain — split them into atomic commits)"
fi

# 2. Unpushed commits. Refresh origin/main best-effort; a failed fetch keeps
# the last known state rather than blocking forever.
git fetch origin main --quiet >/dev/null 2>&1 || true
if [ -n "$(git rev-list origin/main..main 2>/dev/null)" ]; then
  emit_block "$PROMPT (commits not yet pushed to origin/main)"
fi

# 4 (cheap half). Local branches other than main.
locals=$(git for-each-ref refs/heads --format='%(refname:short)' 2>/dev/null | grep -vx main)
[ -z "$locals" ] || emit_block "$PROMPT (local branches other than main exist: $locals)"

# 3. Latest CI run for HEAD succeeded. Best-effort: if gh is missing or the
# API call fails, do not block on tooling failure.
head_sha=$(git rev-parse HEAD 2>/dev/null) || exit 0
if command -v gh >/dev/null 2>&1; then
  ci=$(gh run list --branch main --limit 15 \
    --json workflowName,headSha,conclusion \
    --jq "[.[] | select(.workflowName == \"CI\" and .headSha == \"$head_sha\")][0].conclusion" 2>/dev/null) || ci=""
  case "$ci" in
    success) ;;
    "") ;; # no run found yet or gh failed — let the stop through
    *) emit_block "$PROMPT (latest CI run for HEAD is '$ci' — fix or wait for it to pass)" ;;
  esac
fi

# 4 (remote half). Remote branches other than main. Best-effort, read-only.
if remotes=$(git ls-remote --heads origin 2>/dev/null) && [ -n "$remotes" ]; then
  others=$(printf '%s\n' "$remotes" | awk '$2 != "refs/heads/main" { print $2 }')
  [ -z "$others" ] || emit_block "$PROMPT (remote branches other than main exist: $others)"
fi

exit 0
