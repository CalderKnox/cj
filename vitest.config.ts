import { fileURLToPath } from "node:url";

/**
 * Vitest discovery and workspace package resolution.
 *
 * The test suites live in the `@cj/verification` workspace package. Vitest
 * transpiles the TypeScript sources directly, so package aliases point tests at
 * source files while `tsc -b` checks the same sources against the published
 * `dist` declaration surface through project references.
 *
 * Agent worktrees (`.claude/`, `.orca/`) contain full repository copies.
 * Excluding them keeps lane classification tied to this checkout.
 */
const packageSource = (name: string) =>
  fileURLToPath(new URL(`packages/${name}/src`, import.meta.url));

export default {
  resolve: {
    alias: [
      { find: /^@cj\/core(?=\/|$)/, replacement: packageSource("core") },
      { find: /^@cj\/engine(?=\/|$)/, replacement: packageSource("engine") },
      {
        find: /^@cj\/analysis(?=\/|$)/,
        replacement: packageSource("analysis"),
      },
      {
        find: /^@cj\/restore(?=\/|$)/,
        replacement: packageSource("restore"),
      },
      { find: /^cj(?=\/|$)/, replacement: packageSource("cj") },
    ],
  },
  test: {
    // Hosted CI runners can be much slower than local machines; keep
    // subprocess-heavy integration tests from flaking at the 5s default while
    // individual tests still declare tighter budgets where needed.
    testTimeout: 30_000,
    include: ["packages/verification/src/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.git/**",
      "**/.claude/**",
      "**/.orca/**",
      "**/coverage/**",
    ],
    // V8 coverage is opt-in via `--coverage` and requires the
    // `@vitest/coverage-v8` devDependency (not installed yet). The same
    // per-package/branch policy is enforced fail-closed from evidence by
    // `packages/verification/src/vv/test-lanes/coverage.ts`; keep both lists in
    // sync. Thresholds are per critical package so a high-coverage package
    // cannot mask semantic gaps elsewhere.
    coverage: {
      provider: "v8",
      enabled: false,
      reportsDirectory: "coverage",
      reporter: ["text", "json-summary", "json"],
      reportOnFailure: true,
      include: [
        "packages/core/src/**/*.ts",
        "packages/engine/src/**/*.ts",
        "packages/analysis/src/**/*.ts",
        "packages/restore/src/**/*.ts",
        "packages/cj/src/**/*.ts",
      ],
      exclude: ["**/*.test.ts", "**/*.d.ts", "packages/verification/**"],
      thresholds: {
        "packages/core/src/**/*.ts": {
          lines: 85,
          branches: 75,
          functions: 85,
          statements: 85,
        },
        "packages/engine/src/**/*.ts": {
          lines: 85,
          branches: 75,
          functions: 85,
          statements: 85,
        },
        "packages/analysis/src/**/*.ts": {
          lines: 80,
          branches: 70,
          functions: 80,
          statements: 80,
        },
        "packages/restore/src/**/*.ts": {
          lines: 80,
          branches: 70,
          functions: 80,
          statements: 80,
        },
        "packages/cj/src/**/*.ts": {
          lines: 75,
          branches: 65,
          functions: 80,
          statements: 75,
        },
      },
    },
  },
};
