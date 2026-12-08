---
applyTo: "src/restore/transformer/**/*.js,src/utils/deobfuscate.js"
---

Follow [AGENTS.md](../../AGENTS.md) and review the [rebuild effect and guard boundaries](../../docs/bundle-rebuild.md). Review interactions with neighboring passes when changing a guard. Assert both output shape and preserved behavior.
