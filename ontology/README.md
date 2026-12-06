# cj ontology

Code-verified semantic model for the cj repository. It records **facts**, not source code: every individual binds a repo-relative `cj:sourceFile`, and every constraint is machine-checkable.

## Layout

| Path | Purpose |
| --- | --- |
| `schema/cj-ontology.ttl` | OWL classes and properties. |
| `facts/cj-facts.ttl` | Modules, components, interfaces, passes, guards, analysis layers, V&V. |
| `shapes/cj-shapes.ttl` | SHACL shape and layering constraints. |
| `shapes/cj-invariants.sparql` | ASK invariants for constraints SHACL Core cannot express. |

Namespace: `https://github.com/CalderKnox/cj/ontology#`.

## Cut 0 analysis facts

The `js.call + eff` cut adds code-verified analysis facts:

- twenty-seven `cj:AnalysisInfrastructure` components (`eff.js`, `op-ast.js`, `op-symbol.js`, `call-shape.js`, `call-resolve.js`, `call-op.js`, `call-boundary.js`, `ir-verify.js`, `ir.js`, `cpg.js`, `cpg-graph.js`, `dug.js`, `cdg.js`, `cpg-query.js`, `cpg-verify.js`, `cfa.js`, `constraints.js`, `type-system.js`, `probe-plan.js`, `insight-taxonomy.js`, `insight.js`, `cpg-mlir.js`, `restore-evidence.js`, `program-analysis.js`, `patterns.js`, `trace.js`, `fuzz.js`);
- `cj:runtimeInstrumentComponent a cj:Component` for `src/restore/runtime-instrument.js`: in-memory probe instrumentation, quickjs execution, runtime trace and bounded fuzz campaign;
- CLI command facts for `--insight`, `--trace`, `--runtime-trace` and `--fuzz`.
- eighteen `cj:ResolutionReason` individuals (16 unresolved + 2 dynamic), each bound to `src/insights/call-resolve.js`;
- `cj:OpDefinition` now has exactly **two** production individuals: `cj:jsCallOp` (`js.call`, dialect `js`) and `cj:jsTaggedTemplateOp` (`js.tagged_template`, dialect `js`), both sourcing `src/insights/call-op.js`; `callgraph` consumes their `resolution` / `targets` / `effects`;
- `cj:jsCallVerifier a cj:VerifierRule` binds the 12 stable `ir/*` structure codes from `src/insights/ir-verify.js`; `callgraph` fails closed by appending any diagnostic code to `limitations` and setting `complete=false`.

`resolution-conflict` is intentionally absent: its only producer (`joinResolutions`) had no production caller and was removed. It returns with `buildCallOps` in Cut 1.

## Validate and query

`onto_load` replaces the active store, so load the combined graph for queries and SHACL:

```bash
{ cat ontology/schema/cj-ontology.ttl
  cat ontology/facts/cj-facts.ttl
  cat ontology/shapes/cj-shapes.ttl
} > "$TMPDIR/cj-ontology-all.ttl"
```

The repo-local store is persistent RocksDB at `.open-ontologies/triplestore/` (`[storage] mode = "persistent"`). `load` **merges** into the current store: run `open-ontologies clear --data-dir ./.open-ontologies --no-connect` before a full rebuild, then load exactly once. Only one process may hold the store open at a time; V&V uses isolated temp data dirs.

Then, with Open Ontologies:

1. `onto_validate` each source file or the combined file.
2. `onto_load` the combined file.
3. `onto_lint` the combined file.
4. `onto_shacl` with `ontology/shapes/cj-shapes.ttl` — expect `conforms: true`.
5. Run each of the **12** ASK queries in `ontology/shapes/cj-invariants.sparql` — each must return `true`.

Example queries:

```sparql
PREFIX cj: <https://github.com/CalderKnox/cj/ontology#>
SELECT ?module ?path (GROUP_CONCAT(DISTINCT STRAFTER(STR(?dep), "#"); separator=", ") AS ?deps)
WHERE {
  ?module cj:modulePath ?path .
  OPTIONAL { ?module cj:dependsOn ?dep . }
}
GROUP BY ?module ?path
ORDER BY ?path
```

```sparql
PREFIX cj: <https://github.com/CalderKnox/cj/ontology#>
SELECT ?pass ?guard ?effect ?rank
WHERE {
  ?pass cj:hasGuard ?g . ?g cj:guardCode ?guard .
  ?pass cj:hasEffectCategory ?e .
  ?e cj:effectId ?effect ; cj:severityRank ?rank .
}
ORDER BY ?pass
```

## Maintenance

Update the facts in the same change as the code. Do not add inferred business rules and do not paste implementation bodies into the graph; record only what a source file, test or document proves.
