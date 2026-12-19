# cj ontology

**Conclusion: `ontology/` records code-verified semantic facts, not source code; every individual binds a repo-relative `cj:sourceFile`, and every constraint is machine-checkable so contributors can trace architecture, passes, guards, layering and verification claims back to repository evidence.**

```text
Delivery goal: every semantic constraint is traceable to source, test or document evidence and machine-checkable
│
├── 1. Schema     ontology/schema/  — classes and properties for the cj namespace
├── 2. Facts      ontology/facts/   — individuals with repo-relative cj:sourceFile bindings
└── 3. Shapes     ontology/shapes/  — SHACL and ASK invariants checked in the V&V graph
```

Files live in `ontology/schema/`, `ontology/facts/` and `ontology/shapes/`; the query recipe below shows how they combine.

Namespace: `https://github.com/CalderKnox/cj/ontology#`.

## Validate and query

Run `pnpm vv:detect` to combine the graph and execute validate, lint, SHACL and every ASK invariant in an isolated store. The `check/ontology` result records conformance and the number of passing invariants. It also verifies that each recorded `cj:sourceFile` resolves to a repository file and enforces a minimum number of invariants. A missing `open-ontologies` executable fails the lane; the pinned version is the one installed by `.github/actions/setup-environment/action.yml`.

To explore the graph, create a temporary batch with `load` followed by your queries:

```bash
work=$(mktemp -d)
cat ontology/schema/*.ttl ontology/facts/*.ttl ontology/shapes/*.ttl > "$work/all.ttl"
{
  printf 'load %s\n' "$work/all.ttl"
  printf 'query %s\n' 'PREFIX cj: <https://github.com/CalderKnox/cj/ontology#> SELECT ?lane ?count WHERE { ?lane cj:laneCount ?count }'
} > "$work/batch.txt"
open-ontologies batch "$work/batch.txt" --data-dir "$work/store" --no-connect
```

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
