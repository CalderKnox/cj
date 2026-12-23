# cj

A JavaScript bundle cleaner and deobfuscator. The default `--clean` mode checks rewritten code against the original in a closed runtime. Use `--analyze` or `--rebuild` when you cannot execute the input.

**cj 重建 JavaScript，并检查改写是否保留了可观察行为。** 默认的 `--clean` 要求变更候选通过静态契约、封闭运行时重放和差分 lint 检查。无法执行输入时，请显式选择静态模式。

## 按执行权限选择命令

```bash
npm install --global https://github.com/CalderKnox/cj/releases/download/v2.1.0/cj-2.1.0.tgz
cj --version

# 不执行输入：选择分析报告或静态重建源码
cj input.js --analyze -o report.json
cj input.js --rebuild -o rebuilt.js --audit rebuild.audit.json

# 允许重放：保存候选与验收记录
cj input.js --clean -o output.js --audit clean.audit.json
```

## 作为库使用

```js
import { cleanBundle, deobfuscate, restoreProgram } from "cj";
```

需要验证和 lint 检查时使用 `cleanBundle`，只需重建与重放时使用 `restoreProgram`。`deobfuscate` 只做快速变换，不验证整份输出。

## 判断输出能否使用

- **CLI**：先检查退出码，再读取本次审计的 `status`。`--clean` 拒绝候选时退出码为 `1`，不写出候选。不要把已有的输出文件当成本次运行成功的依据。
- **库**：`cleanBundle` 在候选未通过验收时返回原始源码。检查 `audit.status` 和 `audit.rejection`，区分验收回退与无需改写。
- **验证范围**：`--rebuild` 的 `verified` 只表示通过静态检查。即使 `--clean` 通过，重放结论也仅适用于给定输入、环境和观测范围。

[CLI 选项与退出码](https://github.com/CalderKnox/cj/blob/main/docs/cli.md) · [库调用示例](https://github.com/CalderKnox/cj/blob/main/docs/program-guide.md#作为库使用) · [运行时隔离与限制](https://github.com/CalderKnox/cj/blob/main/docs/engine-verification.md)
