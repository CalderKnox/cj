/**
 * Vitest discovery guard.
 *
 * Agent worktrees (`.claude/`, `.orca/`) contain full copies of the repository.
 * Without this exclusion, `vitest run` discovers their tests too, producing
 * duplicate file names that corrupt V&V lane classification and inflate the
 * test count. Only the canonical checkout under the project root is tested.
 */
export default {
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
