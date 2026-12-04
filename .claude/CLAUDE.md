<!-- CODEGRAPH_START -->

## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->

## Open Ontologies

`ontology/` is the repository's code-verified semantic model. Query it BEFORE implementing or reviewing anything that touches architecture, transform passes, analysis layers, public interfaces, `src/engine/`, rebuild/restore/clean, or V&V:

- **MCP tools** (when available): `onto_load` the combined graph, then `onto_query` for module dependencies, pass → guard → effect, V&V lane counts, invariant evidence and public API arity; `onto_shacl` with `ontology/shapes/cj-shapes.ttl` must return `conforms: true`; every ASK in `ontology/shapes/cj-invariants.sparql` must return `true`; also run `onto_validate` and `onto_lint`. If they are listed but deferred, load them by name via tool search.
- **CLI** (always works): put `load` and every check in one `open-ontologies batch` invocation (`--data-dir ./.open-ontologies --no-connect`) so they share a store — separate invocations start empty.

Add only facts verified in a source file, test or document, and update `ontology/facts/cj-facts.ttl` in the same change whenever code adds/removes a module, pass, guard, analysis layer, V&V lane, status, invariant or public export. Details: `.claude/rules/open-ontologies.md`.
