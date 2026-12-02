# cj ontology

Code-verified semantic model for the cj repository. It records **facts**, not source code:
every individual binds a repo-relative `cj:sourceFile`, and every constraint is machine-checkable.

## Layout

| Path                              | Purpose                                                                 |
| --------------------------------- | ----------------------------------------------------------------------- |
| `schema/cj-ontology.ttl`          | OWL classes and properties.                                             |
| `facts/cj-facts.ttl`              | Modules, components, interfaces, passes, guards, analysis layers, V&V.  |
| `shapes/cj-shapes.ttl`            | SHACL shape and layering constraints.                                   |
| `shapes/cj-invariants.sparql`     | ASK invariants for constraints SHACL Core cannot express.               |

Namespace: `https://github.com/CalderKnox/cj/ontology#`.

## Validate and query

`onto_load` replaces the active store, so load the combined graph for queries and SHACL:

```bash
{ cat ontology/schema/cj-ontology.ttl
  cat ontology/facts/cj-facts.ttl
  cat ontology/shapes/cj-shapes.ttl
} > "$TMPDIR/cj-ontology-all.ttl"
```

Then, with Open Ontologies:

1. `onto_validate` each source file or the combined file.
2. `onto_load` the combined file.
3. `onto_lint` the combined file.
4. `onto_shacl` with `ontology/shapes/cj-shapes.ttl` — expect `conforms: true`.
5. Run each ASK query in `ontology/shapes/cj-invariants.sparql` — each must return `true`.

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

Update the facts in the same change as the code. Do not add inferred business rules and do
not paste implementation bodies into the graph; record only what a source file, test or
document proves.
