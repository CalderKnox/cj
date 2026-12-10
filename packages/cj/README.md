# cj

Fail-closed JavaScript bundle cleaner and deobfuscator.

```bash
npm install --global cj
cj input.js --clean -o output.js --audit clean.audit.json
```

```js
import { cleanBundle, deobfuscate, restoreProgram } from "cj";
```

The default path generates a no-side-effect rebuild, verifies behavior in an isolated QuickJS runtime, and applies an output lint gate. Any failure returns the original source.

See the repository documentation for the CLI matrix, analysis contracts, runtime proof boundaries, and V&V evidence model:

https://github.com/CalderKnox/cj
