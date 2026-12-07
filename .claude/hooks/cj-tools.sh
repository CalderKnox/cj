#!/usr/bin/env bash
# cj Claude Code hooks: CodeGraph + Open Ontologies integration.
set -u

mode="${1:-}"
project="${CLAUDE_PROJECT_DIR:-$PWD}"
gate_dir=""
cleanup() { [ -n "$gate_dir" ] && rm -rf "$gate_dir"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$project" 2>/dev/null || exit 0

session_start() {
  local index="codegraph index missing"
  if codegraph status >/dev/null 2>&1; then
    index="codegraph index ready"
  fi
  jq -n --arg ctx "cj tool protocol (${index}): (1) For any code question, or before editing src/ or tests/, call codegraph_explore first. Its output is Read-equivalent; do not re-grep those symbols. (2) Before architecture, transform-pass, analysis, engine/runtime or V&V changes, load ontology/schema/*.ttl + ontology/facts/*.ttl + ontology/shapes/*.ttl via onto_load, run onto_shacl and every ASK in ontology/shapes/cj-invariants.sparql, and update cj-facts.ttl in the same change. Details: .claude/rules/codegraph.md and .claude/rules/open-ontologies.md." \
    '{hookSpecificOutput:{hookEventName:"SessionStart", additionalContext:$ctx}}'
}

ontology_validate() {
  local payload file out err detail
  payload=$(cat)
  file=$(printf '%s' "$payload" | jq -r '.tool_input.file_path // empty' 2>/dev/null)
  [ -n "$file" ] || exit 0
  case "$file" in
    ontology/*.ttl | ontology/*.rdf | ontology/*.owl | ontology/*.nt | ontology/*.n3 | ontology/*.jsonld) ;;
    "$project"/ontology/*.ttl | "$project"/ontology/*.rdf | "$project"/ontology/*.owl | "$project"/ontology/*.nt | "$project"/ontology/*.n3 | "$project"/ontology/*.jsonld) ;;
    *) exit 0 ;;
  esac
  command -v open-ontologies >/dev/null 2>&1 || exit 0
  err=$(mktemp "${TMPDIR:-/tmp}/cj-ontology-validate-XXXXXX") || exit 0
  # 独立 data dir，避免与长期运行的 MCP server 争用持久化 store 锁。
  local validate_dir
  validate_dir=$(mktemp -d "${TMPDIR:-/tmp}/cj-ontology-validate-dir-XXXXXX") || exit 0
  out=$(open-ontologies validate "$file" --data-dir "$validate_dir" --no-connect 2>"$err") || true
  rm -rf "$validate_dir"
  if ! printf '%s' "$out" | jq -e '.ok == true' >/dev/null 2>&1; then
    detail="$out"
    [ -s "$err" ] && detail="${detail:+${detail} }$(cat "$err")"
    jq -n --arg m "Ontology validation failed for ${file}: ${detail}" \
      '{systemMessage:$m, hookSpecificOutput:{hookEventName:"PostToolUse", additionalContext:$m}}'
  fi
  rm -f "$err"
}

ontology_gate() {
  local payload stop_active gate_tmp gate_batch out status failed="" expected actual
  payload=$(cat)
  stop_active=$(printf '%s' "$payload" | jq -r '.stop_hook_active // false' 2>/dev/null)
  [ "$stop_active" = "true" ] && exit 0
  [ -d ontology ] || exit 0
  git status --porcelain -- ontology 2>/dev/null | grep -q . || exit 0
  command -v open-ontologies >/dev/null 2>&1 || exit 0

  gate_dir=$(mktemp -d "${TMPDIR:-/tmp}/cj-ontology-XXXXXX") || exit 0
  gate_tmp="${gate_dir}/combined.ttl"
  gate_batch="${gate_dir}/batch.txt"

  expected=$(grep -c '^[[:space:]]*ASK[[:space:]]*{' ontology/shapes/cj-invariants.sparql 2>/dev/null) || expected=0

  cat ontology/schema/*.ttl ontology/facts/*.ttl ontology/shapes/*.ttl >"$gate_tmp"
  {
    printf 'load %s\n' "$gate_tmp"
    printf 'shacl %s\n' ontology/shapes/cj-shapes.ttl
    awk '
      /^[[:space:]]*ASK[[:space:]]*\{/ { inq = 1; q = $0; next }
      inq {
        q = q " " $0
        if ($0 ~ /^\}/) {
          print "query PREFIX cj: <https://github.com/CalderKnox/cj/ontology#> " q
          inq = 0
        }
      }
    ' ontology/shapes/cj-invariants.sparql
  } >"$gate_batch"

  actual=$(grep -c '^query ' "$gate_batch" 2>/dev/null) || actual=0
  if [ "$expected" -eq 0 ] || [ "$actual" -ne "$expected" ]; then
    failed="invariant extraction: expected ${expected} ASK queries, emitted ${actual}"
  fi

  local batch_err batch_failed detail
  batch_err="${gate_dir}/batch.err"
  # 必须使用独立 data dir：仓库配置的 MCP server 会长期持有
  # ./.open-ontologies 的 store 单写锁；复用同一目录会让 gate 永远失败。
  out=$(open-ontologies batch "$gate_batch" --data-dir "${gate_dir}/data" --no-connect 2>"$batch_err")
  status=$?
  batch_failed=$(printf '%s\n' "$out" | jq -r '
    select(.seq != null)
    | if ((.result.error? // .error) != null) then "\(.command): \(.result.error // .error)"
      elif ((.result | type) == "object") and (.result | has("conforms")) and (.result.conforms == false)
        then "shacl: \((.result.violation_count // "?") | tostring) violation(s)"
      elif ((.result | type) == "object") and (.result | has("result")) and (.result.result == false)
        then "sparql: an ASK invariant returned false"
      else empty end
  ' 2>/dev/null)
  [ -n "$batch_failed" ] && failed="${failed:+${failed}; }${batch_failed}"

  if [ -n "$failed" ] || [ "$status" -ne 0 ]; then
    if [ -z "$failed" ]; then
      detail="$out"
      [ -s "$batch_err" ] && detail="${detail:+${detail} }$(cat "$batch_err")"
      failed="open-ontologies batch exited ${status}: ${detail:0:2000}"
    fi
    jq -n --arg r "Ontology gate failed while ontology/ has uncommitted changes: ${failed:0:2000}. Re-run the SHACL + ASK checks before finishing." \
      '{decision:"block", reason:$r}'
  fi
}

case "$mode" in
  session-start) session_start ;;
  ontology-validate) ontology_validate ;;
  ontology-gate) ontology_gate ;;
  *) exit 0 ;;
esac
