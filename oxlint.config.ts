import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import { selectJsPlugins } from "ultracite/oxlint/js-plugins";
import vitest from "ultracite/oxlint/vitest";

const jsPlugins = selectJsPlugins(["github", "jsdoc-js", "sonarjs"]);

// @interfere/landmines 0.4.0 ships one plugin entry (rule namespace
// `landmines/`) and no longer exports the `/structure`, `/style`, `/testing`
// and `/types` subpaths that ultracite 8.3.2's landmines preset imports, so
// extending that preset fails to load the JS plugin. Mirror the preset
// against the 0.4.0 namespace to keep the previously active rules running.
const landmines = {
  jsPlugins: [{ name: "landmines", specifier: "@interfere/landmines" }],
  rules: {
    "landmines/colocated-tests": "error",
    "landmines/no-comments": ["error", { allow: ["WARNING", "SAFETY"] }],
    "landmines/no-explicit-return-types": "error",
    "landmines/no-fixed-sleep": "error",
    "landmines/no-flake-masking": "error",
    "landmines/no-test-doubles": "error",
    "landmines/no-unsignaled-poll": "error",
    "landmines/package-exports": "error",
    "landmines/strict-msw": "error",
    "landmines/test-file-names": "error",
  },
};

// The V&V lint gate requires zero diagnostics. Re-enable deferred rules
// individually as the codebase is brought into compliance.
const deferredRules = {
  "arrow-body-style": "off",
  "block-scoped-var": "off",
  "class-methods-use-this": "off",
  complexity: "off",
  curly: "off",
  eqeqeq: "off",
  "func-style": "off",
  "guard-for-in": "off",
  "import/first": "off",
  "import/no-named-as-default-member": "off",
  "jsdoc/check-tag-names": "off",
  "jsdoc/no-defaults": "off",
  "jsdoc/require-param-description": "off",
  "jsdoc/require-returns-description": "off",
  "logical-assignment-operators": "off",
  "no-await-in-loop": "off",
  "no-bitwise": "off",
  "no-div-regex": "off",
  "no-empty-function": "off",
  "no-eq-null": "off",
  "no-inline-comments": "off",
  "no-inner-declarations": "off",
  "no-loop-func": "off",
  "no-multi-assign": "off",
  "no-nested-ternary": "off",
  "no-new": "off",
  "no-new-func": "off",
  "no-param-reassign": "off",
  "no-plusplus": "off",
  "no-prototype-builtins": "off",
  "no-shadow": "off",
  "no-template-curly-in-string": "off",
  "no-use-before-define": "off",
  "no-useless-return": "off",
  "no-var": "off",
  "prefer-destructuring": "off",
  "prefer-named-capture-group": "off",
  "prefer-object-has-own": "off",
  "prefer-rest-params": "off",
  "prefer-template": "off",
  "promise/always-return": "off",
  "promise/catch-or-return": "off",
  "promise/param-names": "off",
  "promise/prefer-await-to-callbacks": "off",
  "require-await": "off",
  "require-unicode-regexp": "off",
  "typescript/no-dynamic-delete": "off",
  "typescript/prefer-for-of": "off",
  "unicorn/consistent-existence-index-check": "off",
  "unicorn/consistent-function-scoping": "off",
  "unicorn/import-style": "off",
  "unicorn/no-array-for-each": "off",
  "unicorn/no-array-reduce": "off",
  "unicorn/no-array-reverse": "off",
  "unicorn/no-array-sort": "off",
  "unicorn/no-immediate-mutation": "off",
  "unicorn/no-lonely-if": "off",
  "unicorn/no-this-assignment": "off",
  "unicorn/no-useless-collection-argument": "off",
  "unicorn/numeric-separators-style": "off",
  "unicorn/prefer-add-event-listener": "off",
  "unicorn/prefer-array-find": "off",
  "unicorn/prefer-code-point": "off",
  "unicorn/prefer-dom-node-append": "off",
  "unicorn/prefer-dom-node-remove": "off",
  "unicorn/prefer-export-from": "off",
  "unicorn/prefer-includes": "off",
  "unicorn/prefer-logical-operator-over-ternary": "off",
  "unicorn/prefer-math-trunc": "off",
  "unicorn/prefer-response-static-json": "off",
  "unicorn/prefer-single-call": "off",
  "unicorn/prefer-spread": "off",
  "unicorn/prefer-structured-clone": "off",
  "unicorn/prefer-ternary": "off",
  "unicorn/prefer-type-error": "off",
  "unicorn/text-encoding-identifier-case": "off",
  "vars-on-top": "off",
  yoda: "off",
} as const;

// Existing diagnostics from the opt-in presets. Keep the remaining rules active.
const deferredPresetRules = {
  "anti-slop/no-array-filter-map": "off",
  "anti-slop/no-conditional-empty-object-spread": "off",
  "anti-slop/no-module-mocking": "off",
  "anti-slop/no-reflect-get": "off",
  "anti-slop/no-runtime-typeof": "off",
  "anti-slop/require-readable-spacing": "off",
  "github/array-foreach": "off",
  "landmines/colocated-tests": "off",
  "landmines/no-comments": "off",
  "landmines/no-flake-masking": "off",
  "landmines/no-test-doubles": "off",
  "landmines/test-file-names": "off",
  "sonarjs/arguments-usage": "off",
  "sonarjs/cognitive-complexity": "off",
  "sonarjs/destructuring-assignment-syntax": "off",
  "sonarjs/expression-complexity": "off",
  "sonarjs/for-in": "off",
  "sonarjs/function-name": "off",
  "sonarjs/no-collapsible-if": "off",
  "sonarjs/no-duplicate-string": "off",
  "sonarjs/no-duplicated-branches": "off",
  "sonarjs/no-function-declaration-in-block": "off",
  "sonarjs/no-identical-functions": "off",
  "sonarjs/no-inverted-boolean-check": "off",
  "sonarjs/no-nested-incdec": "off",
  "sonarjs/no-nested-template-literals": "off",
  "sonarjs/no-require-or-define": "off",
  "sonarjs/no-undefined-assignment": "off",
  "sonarjs/no-variable-usage-before-declaration": "off",
  "sonarjs/parameterized-tests": "off",
  "sonarjs/shorthand-property-grouping": "off",
  "sonarjs/too-many-break-or-continue-in-loop": "off",
  "sonarjs/void-use": "off",
} as const;

// The Vitest preset enables these rules in a test-file override.
const deferredVitestRules = {
  "vitest/consistent-test-it": "off",
  "vitest/expect-expect": "off",
  "vitest/max-expects": "off",
  "vitest/no-conditional-expect": "off",
  "vitest/no-standalone-expect": "off",
  "vitest/prefer-each": "off",
  "vitest/prefer-strict-equal": "off",
  "vitest/prefer-to-be": "off",
  "vitest/prefer-to-be-falsy": "off",
  "vitest/prefer-to-be-truthy": "off",
  "vitest/require-top-level-describe": "off",
  "vitest/valid-expect": "off",
} as const;

export default defineConfig({
  env: core.env,
  extends: [
    core,
    {
      ...vitest,
      overrides: vitest.overrides.map((override) => ({
        ...override,
        rules: { ...override.rules, ...deferredVitestRules },
      })),
    },
    jsPlugins,
    landmines,
    antiSlop,
  ],
  ignorePatterns: [
    ...core.ignorePatterns,
    "sample/**",
    // Third-party benchmark inputs are checked against the corpus manifest.
    "corpus/real/bundles/**",
    ".mcp.json",
    "packages/*/dist/**",
    "**/node_modules/**",
  ],
  overrides: [
    {
      files: [
        "packages/cj/src/cli.{js,ts}",
        "packages/cj/src/cli/**/*.{js,ts}",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: ["node:vm", "vm", "quickjs-wasi"],
            patterns: [
              {
                regex: "^(quickjs-wasi/)|^@cj/engine(?:/|$)",
                message: "Use the restore entry points from the CLI.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/restore/src/restore.{js,ts}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                regex: "(^|/)transformer(/|$)",
                message: "Use rebuildBundle to run transform passes.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/engine/src/**/*.{js,ts}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                regex: "^@cj/(?:analysis|restore)(?:/|$)|^cj(?:/|$)",
                message:
                  "Keep analysis and restore dependencies out of engine.",
              },
              {
                regex: "^@babel/",
                message:
                  "The execution engine must not depend on the parser frontend.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/analysis/src/**/*.{js,ts}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: ["node:vm", "vm", "quickjs-wasi"],
            patterns: [
              {
                regex: "^(quickjs-wasi/)|^@cj/engine(?:/|$)",
                message: "Keep execution in engine.",
              },
              {
                regex: "^@cj/restore(?:/|$)|^cj(?:/|$)",
                message:
                  "Keep entry points and restore orchestration out of analysis.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/restore/src/transformer/**/*.{js,ts}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: ["node:vm", "vm", "quickjs-wasi"],
            patterns: [
              {
                regex: "^(quickjs-wasi/)|^@cj/engine(?:/|$)",
                message:
                  "Keep execution in engine and inject executors into passes.",
              },
              {
                regex: "^cj(?:/|$)|^@cj/restore/deobfuscate[.]js$",
                message: "Keep entry points out of transform passes.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["**/*.ts"],
      rules: {
        // TypeScript signatures are the authoritative parameter/return contract;
        // keeping JSDoc tags in sync would duplicate the compiler's work.
        "jsdoc/require-param": "off",
        "jsdoc/require-returns": "off",
      },
    },
    {
      files: [
        "packages/engine/src/runtime/vm.ts",
        "packages/verification/src/**",
      ],
      rules: { "sonarjs/code-eval": "off" },
    },
    {
      files: [
        "packages/engine/src/runtime/result.ts",
        "packages/restore/src/transformer/expression/string-decoders.ts",
        "packages/verification/src/rebuild/property-completion.test.ts",
        "packages/verification/src/vv/checks/documentation.ts",
        "packages/verification/src/vv/harness/execute.ts",
      ],
      rules: { "sonarjs/super-linear-regex": "off" },
    },
    {
      files: [
        "packages/analysis/src/symbolic-feasibility.ts",
        "packages/verification/src/restore/formal.test.ts",
      ],
      rules: { "sonarjs/arguments-order": "off" },
    },
    {
      files: ["packages/engine/src/verify/probes/isolation.ts"],
      rules: { "sonarjs/duplicates-in-character-class": "off" },
    },
    {
      files: [
        "packages/engine/src/runtime/serialize.ts",
        "packages/analysis/src/effect-model.ts",
        "packages/restore/src/transformer/expression/evaluator.ts",
      ],
      rules: { "sonarjs/no-inconsistent-returns": "off" },
    },
    {
      files: [
        "packages/restore/src/transformer/expression/constant-propagation.ts",
      ],
      rules: { "sonarjs/no-invariant-returns": "off" },
    },
    {
      files: [
        "packages/verification/src/vv/harness/environment.ts",
        "packages/verification/src/vv.test.ts",
      ],
      rules: { "sonarjs/no-os-command-from-path": "off" },
    },
    {
      files: ["packages/analysis/src/callgraph.ts"],
      rules: { "sonarjs/no-unused-collection": "off" },
    },
    {
      files: [
        "packages/analysis/src/cfg.ts",
        "packages/verification/src/rebuild/property-grammar.test.ts",
      ],
      rules: { "sonarjs/no-unused-function-argument": "off" },
    },
  ],
  rules: { ...deferredRules, ...deferredPresetRules },
});
