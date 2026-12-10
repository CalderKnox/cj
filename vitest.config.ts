import { fileURLToPath } from "node:url";

/**
 * Vitest discovery and workspace package resolution.
 *
 * Agent worktrees (`.claude/`, `.orca/`) contain full repository copies.
 * Excluding them keeps lane classification tied to this checkout. Package
 * aliases point tests at source files while the build resolves published dist
 * exports through project references.
 */
const packageSource = (name: string): string =>
  fileURLToPath(new URL(`./packages/${name}/src`, import.meta.url));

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
