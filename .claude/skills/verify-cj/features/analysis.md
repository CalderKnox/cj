# Static analysis

Inspect program structure without rewriting it.

## Sub-features

- analysis: Inspect program structure without rewriting it.

## How to get to it (user POV)

Select --analyze, then add --insight.

## Driving it with Bash

Preconditions: fresh map baseline.

- analysis: `drive analysis --analyze`
- analysis-extra: `drive analysis-extra --analyze --insight`

Parse both results as JSON. Require cj-analysis with summary.state degraded, summary.complete false and unresolved-call in summary.provenance.limitations. Require cj-insight with a cpg-incomplete warning in insights.

## Gotchas

The console.log call is unresolved. This fixture fails a complete-analysis requirement; report that separately. Missing evidence is not proof of unreachable code.
