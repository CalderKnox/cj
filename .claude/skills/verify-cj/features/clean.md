# Clean replay

Check a candidate against the original in the closed runtime.

## Sub-features

- clean: Check a candidate against the original in the closed runtime.

## How to get to it (user POV)

Omit the mode, then explicitly select --clean.

## Driving it with Bash

Preconditions: fresh map baseline.

- clean: `drive clean --audit "$proof/clean/audit.json"`
- clean-extra: `drive clean-extra --clean --audit "$proof/clean-extra/audit.json"`

Require identical result files, a log of 42 in the emitted source and both audits reporting mode clean and status verified.

## Gotchas

Use only the trusted fixture. A reverted output is not acceptance; inspect rejection details.
