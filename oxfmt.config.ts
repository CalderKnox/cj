import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "sample/**",
    // Preserve upstream bytes and generated benchmark snapshots.
    "corpus/real/bundles/**",
    "corpus/real/baseline*.json",
    ".mcp.json",
  ],
});
