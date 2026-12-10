import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "rolldown";

const root = fileURLToPath(new URL("../", import.meta.url));
const packageRoot = path.join(root, "packages/cj");
const compiledRoot = path.join(packageRoot, "dist/tsc");
const outputRoot = path.join(packageRoot, "dist");

await Promise.all([
  rm(path.join(outputRoot, "index.js"), { force: true }),
  rm(path.join(outputRoot, "cli.js"), { force: true }),
  rm(path.join(outputRoot, "cli.js.map"), { force: true }),
  rm(path.join(outputRoot, "index.js.map"), { force: true }),
  rm(path.join(outputRoot, "chunks"), { force: true, recursive: true }),
]);

const compiledCliPath = path.join(compiledRoot, "cli.js");
const cliEntryPath = path.join(compiledRoot, ".bundle-cli.js");
const compiledCli = await readFile(compiledCliPath, "utf8");
await writeFile(cliEntryPath, compiledCli.replace(/^#![^\n]*\n/, ""));

try {
  await build({
    input: {
      index: path.join(compiledRoot, "index.js"),
      cli: cliEntryPath,
    },
    platform: "node",
    external: (id) =>
      id.startsWith("node:") ||
      id.startsWith("@babel/") ||
      id === "quickjs-wasi" ||
      id === "oxlint" ||
      id === "z3-solver",
    output: {
      dir: outputRoot,
      format: "esm",
      entryFileNames: "[name].js",
      chunkFileNames: "chunks/[name]-[hash].js",
      sourcemap: true,
      banner: (chunk) => (chunk.name === "cli" ? "#!/usr/bin/env node" : ""),
    },
  });
} finally {
  await rm(cliEntryPath, { force: true });
}

const cliPath = path.join(outputRoot, "cli.js");
const cli = await readFile(cliPath, "utf8");
const index = await readFile(path.join(outputRoot, "index.js"), "utf8");

if (!cli.startsWith("#!/usr/bin/env node\n")) {
  throw new Error("bundled CLI is missing its Node shebang");
}

for (const [name, source] of [
  ["cli.js", cli],
  ["index.js", index],
]) {
  if (/from\s+["']@cj\//.test(source)) {
    throw new Error(`${name} leaked a private @cj workspace import`);
  }
}

await chmod(cliPath, 0o755);
