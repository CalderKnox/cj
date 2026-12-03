# CodeGraph first

`cj` is indexed by CodeGraph (`.codegraph/`). For code questions and code edits, the index is the first stop — not `Read`, `Grep` or `Glob`.

## Required behavior

- Before reading or searching source code under `src/` or `tests/`, call `codegraph_explore` with the relevant symbol, file, flow or natural-language question.
- `codegraph_explore` returns verbatim line-numbered source plus the call path and blast radius. Treat that output as already `Read`; do not re-open the same symbols with `Read`.
- Use `codegraph_node` for one symbol, `codegraph_search` for a name, `codegraph_callers` / `codegraph_callees` for call direction, `codegraph_impact` before changing a public or widely used symbol, and `codegraph_files` for layout.
- Trust the results: they come from a full AST parse. Re-check with `Grep` only for a detail CodeGraph did not cover, or for files it does not index (configs, prose, `.ttl`, `.json`).
- If a query returns nothing, retry with a better symbol or file name before falling back to raw search.

## After edits

- The CodeGraph daemon watches the workspace; the index lags writes by about one second. Do not run `codegraph index` after every edit.
- Check health with `codegraph status`. If the daemon or index is missing, run `codegraph init` (or `codegraph sync`) once, then continue.

## Boundaries

- CodeGraph describes structure, not behavior. Use the runtime/ontology evidence for semantic claims.
- Never use CodeGraph output as a substitute for running the tests or `pnpm vv`.
