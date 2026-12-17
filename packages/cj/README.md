# cj

**结论：`cj` 默认只交付通过静态契约、封闭运行时重放和输出 lint 的候选；任一门禁失败都返回原始源码。**

使用顺序：先按 CLI 文档选择执行边界，再按审计状态判断输出是否可交付，最后用 V&V 文档核对仓库级证据。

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
