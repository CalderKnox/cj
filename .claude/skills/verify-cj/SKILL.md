---
name: verify-cj
description: Verify cj CLI changes through the built executable when checking static analysis, rebuilding, clean replay or audit files.
---

## Launch

From the repo root use Node matching packages/cj/package.json and pnpm. Run `pnpm install --frozen-lockfile` on a fresh checkout, then `pnpm build`. Serialize builds: they replace dist. Drives may share a finished build, never output directories. No service, auth or database. This exercises the CLI, not direct library imports.

## Doctor

Run first on trouble. Require zero exit and the package version:

```sh
node -e 'const v=require("node:child_process").execFileSync(process.execPath,["packages/cj/dist/cli.js","--version"],{encoding:"utf8"}).trim(); console.log(v); require("node:assert").strictEqual(v,require("./packages/cj/package.json").version)'
```

## Drive

Read [the map](features/README.md). Run this setup and the chosen recipe in one Bash shell. This uses the same executable as `pnpm cj` with separate pipes rather than a shared terminal. The first successful report proves readiness.

```bash
set -eu
proof=$(mktemp -d "${TMPDIR:?}/cj-proof.XXXXXXXX")
printf '%s\n' "$proof"
printf '%s\n' 'console.log(6 * 7);' > "$proof/input.js"
drive() {
  local d="$proof/$1" rc=0
  shift
  mkdir "$d"
  local cmd=(node packages/cj/dist/cli.js "$proof/input.js" "$@" -o "$d/result")
  printf '%q ' "${cmd[@]}" > "$d/command"
  "${cmd[@]}" </dev/null > "$d/stdout" 2> "$d/stderr" || rc=$?
  printf '%s\n' "$rc" > "$d/exit"
  test "$rc" = 0 && test -s "$d/result"
}
```

## Evidence

Report the printed directory and each entry point. Read back result and audit files independently; require the mapped outcomes, unchanged input and no unexpected files. Inspect both streams for diagnostics or leaked fixture output. A quiet stream alone cannot establish non-execution. For dry-run claims observe the relevant filesystem or network effects. Use real CLI actions, not internal setters; mock only at existing external boundaries.

## Cleanup

On success or failure exit the drive shell. Each foreground process exits on its own; all created files are evidence, no scratch or daemon remains. Never kill by name. From a fresh shell list the printed directory and confirm command, exit, streams and expected outputs survived, reporting missing artifacts as failures.

## Helpers

`drive` is inline. Start a new proof directory for retries.
