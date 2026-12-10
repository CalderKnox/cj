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
    include: ["packages/verification/src/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.git/**",
      "**/.claude/**",
      "**/.orca/**",
      "**/coverage/**",
    ],
  },
};
