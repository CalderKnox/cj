# Static rebuild

Fold a constant expression and save the reasoning.

## Sub-features

- rebuild: Fold a constant expression and save the reasoning.

## How to get to it (user POV)

Select --rebuild with a separate --audit file.

## Driving it with Bash

Preconditions: fresh map baseline.

- rebuild: `drive rebuild --rebuild --audit "$proof/rebuild/audit.json"`

Require console.log(42) in result and engine cj-rebuild, status verified in audit.json.

## Gotchas

Static acceptance does not establish runtime equivalence.
