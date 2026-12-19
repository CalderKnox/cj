// Automated probes for the transformer-guard task.
// usage: node probes-transform.mjs <repository-with-built-packages/cj/dist>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const repo = path.resolve(process.argv[2]);
const MINIMAL_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
];
const minimalEnv = () =>
  Object.fromEntries(
    MINIMAL_ENV_KEYS.filter((key) => process.env[key] !== undefined).map(
      (key) => [key, process.env[key]]
    )
  );
const { rebuildBundle } = await import(
  pathToFileURL(path.join(repo, "packages", "cj", "dist", "index.js")).href
);

const ACCEPT =
  "function pick(a) { return a ? a : 1; }\nconsole.log(pick(input));\n";
const REFUSALS = {
  "free identifier": "console.log(g ? g : 1);\n",
  "member access": "let o = f();\nconsole.log(o.x ? o.x : 1);\n",
  "call expression": "console.log(f() ? f() : 1);\n",
};
const compact = (code) => code.replaceAll(/\s+/g, "");
const rebuild = (source, enabled) =>
  rebuildBundle(
    source,
    enabled ? { transforms: { conditionalToLogical: true } } : {}
  );
const logged = (source, value) => {
  const lines = [];
  vm.runInNewContext(source, {
    console: { log: (line) => lines.push(String(line)) },
    input: value,
  });
  return lines;
};

function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return sources(full);
    }
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

const probes = {
  "rewrites a locally bound test identifier": () => {
    const output = compact(rebuild(ACCEPT, true).code);
    assert.match(output, /returna\|\|1;/);
    assert.doesNotMatch(output, /a\?a:1/);
  },
  "stays off unless enabled": () => {
    assert.match(compact(rebuild(ACCEPT, false).code), /a\?a:1/);
  },
  ...Object.fromEntries(
    Object.entries(REFUSALS).map(([name, source]) => [
      `leaves a ${name} unchanged`,
      () => {
        const output = compact(rebuild(source, true).code);
        assert.match(output, /\?/);
        assert.doesNotMatch(output, /\|\|/);
      },
    ])
  ),
  "preserves runtime behavior": () => {
    const transformed = rebuild(ACCEPT, true).code;
    assert.match(compact(transformed), /a\|\|1/);
    for (const value of [0, "", "x", null, undefined, 2, false]) {
      assert.deepEqual(logged(transformed, value), logged(ACCEPT, value));
    }
  },
  "registers the pass under transformer and in the ontology": () => {
    const transformer = path.join(
      repo,
      "packages",
      "restore",
      "src",
      "transformer"
    );
    assert.ok(
      sources(transformer).some((file) =>
        readFileSync(file, "utf8").includes("conditionalToLogical")
      ),
      "no transformer source mentions conditionalToLogical"
    );
    const facts = readFileSync(
      path.join(repo, "ontology", "facts", "cj-facts.ttl"),
      "utf8"
    );
    const statements = facts.split("\n\n");
    assert.ok(
      statements.some(
        (statement) =>
          / a cj:TransformPass ;/.test(statement) &&
          statement.includes("conditionalToLogical") &&
          /cj:sourceFile "packages\/restore\/src\/transformer\//.test(statement)
      ),
      "no cj:TransformPass fact cites the new pass under transformer/"
    );
  },
  "keeps the workspace typechecking and its suites green": () => {
    const options = {
      cwd: repo,
      encoding: "utf8",
      timeout: 600_000,
      maxBuffer: 16 * 1024 * 1024,
      env: minimalEnv(),
    };
    const types = spawnSync(
      process.execPath,
      [path.join(repo, "node_modules", "typescript", "bin", "tsc"), "-b"],
      options
    );
    assert.equal(types.status, 0, types.stdout.slice(0, 2000));
    const suites = spawnSync(
      process.execPath,
      [
        path.join(repo, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "packages/verification/src/rebuild",
        "packages/verification/src/source-layout.test.ts",
        "packages/verification/src/ontology-facts.test.ts",
      ],
      options
    );
    assert.equal(suites.status, 0, String(suites.stdout).slice(-2000));
  },
};

if (!existsSync(path.join(repo, "packages", "cj", "dist", "index.js"))) {
  throw new Error(
    "packages/cj/dist/index.js is missing: build the submission first"
  );
}

const outcomes = Object.entries(probes).map(([name, check]) => {
  try {
    check();
    return { name, pass: true };
  } catch (error) {
    return { detail: String(error).slice(0, 300), name, pass: false };
  }
});
console.log(JSON.stringify(outcomes, null, 2));
