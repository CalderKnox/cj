# Open Ontologies first for architecture changes

`ontology/` is the repository's code-verified semantic model. Query it before implementing or reviewing anything that touches architecture, transform passes, analysis layers, public interfaces, `src/engine/`, rebuild/restore/clean, or V&V.

## Required workflow

1. Build the combined graph (loading replaces the active store):
   ```bash
   cat ontology/schema/*.ttl ontology/facts/*.ttl ontology/shapes/*.ttl > "$TMPDIR/cj-ontology-all.ttl"
   ```
2. `onto_load` that file, then use `onto_query` for module dependencies, pass → guard → effect, V&V lane counts, invariant evidence and public API arity.
3. Run `onto_shacl` with `ontology/shapes/cj-shapes.ttl` and require `conforms: true`.
4. Run every ASK query in `ontology/shapes/cj-invariants.sparql`; each must return `true`.
5. Also run `onto_validate` and `onto_lint` on the combined graph.

CLI equivalents: put `load` and every check in one `open-ontologies batch` invocation (`--data-dir ./.open-ontologies --no-connect`) so they share a store. The repo-local config uses persistent RocksDB (`[storage] mode = "persistent"` at `.open-ontologies/triplestore/`), so separate CLI invocations with the same `--data-dir` share the store; only one process may hold RocksDB open at a time. A batch remains the deterministic path for checks, and V&V uses isolated temp data dirs. `validate` and `lint` take a file argument, `shacl` takes the shapes file, and `query` takes the query text.

## Fact discipline

- Add only facts you verified in a source file, test or document; bind each to a repo-relative `cj:sourceFile` and give it at least one `rdfs:label` or `rdfs:comment`.
- Never infer business rules and never paste implementation bodies into the graph.
- If code adds/removes a module, pass, guard, analysis layer, V&V lane, status, invariant or public export, update `ontology/facts/cj-facts.ttl` in the same change, then re-run validate/lint/SHACL/ASK.
- `pnpm vv` is the repository definition of done.

## Where to look

- `AGENTS.md` — agent workflow, layering rules, invariants and V&V.
- `ontology/README.md` — semantic model layout and example queries.
- `.open-ontologies/config.toml` — local store, ontology directory and embedding model.
