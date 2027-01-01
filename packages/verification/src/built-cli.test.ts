import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

const cli = path.resolve("packages/cj/dist/cli.js");
const source = "console.log(6 * 7);\n";

function invoke(cwd: string, args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
  });

  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);

  return result.stdout;
}

it("ships the manifest version", () => {
  const manifest = fs.readFileSync("packages/cj/package.json", "utf8");

  expect(invoke(process.cwd(), ["--version"]).trim()).toBe(
    JSON.parse(manifest).version
  );
});

it("resolves the assigned function value, not a subsequent property read", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cj-call-"));
  try {
    const analyze = (code: string) => {
      fs.writeFileSync(path.join(cwd, "input.js"), code);

      expect(invoke(cwd, ["input.js", "--analyze", "-o", "result"])).toBe("");

      return JSON.parse(fs.readFileSync(path.join(cwd, "result"), "utf8"))
        .callgraph;
    };
    for (const op of ["||=", "&&=", "??=", "+="]) {
      const graph = analyze(`let f = () => 1; (f ${op} () => 2)();`);

      expect(graph.calls).toMatchObject([
        { resolved: [], reasonCode: "call/unsupported" },
      ]);
    }
    for (const code of [
      "let f; (f = function hit(){})();",
      "const o = { set f(v) {} }; (o.f = () => 1)();",
    ]) {
      const graph = analyze(code);

      expect(graph.calls).toMatchObject([
        {
          resolution: "iife",
          resolved: [graph.functions.at(-1).id],
          reasonCode: null,
        },
      ]);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

it.each([
  ["analysis", ["--analyze"]],
  ["insight", ["--analyze", "--insight"]],
  ["rebuild", ["--rebuild"]],
  ["default", []],
  ["clean", ["--clean"]],
] as const)(
  "built CLI: %s",
  (mode, flags) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cj-cli-"));
    const read = (name: string) =>
      fs.readFileSync(path.join(cwd, name), "utf8");
    try {
      fs.writeFileSync(path.join(cwd, "input.js"), source);
      const analysis = mode === "analysis" || mode === "insight";
      const audit = analysis ? [] : ["--audit", "audit.json"];

      expect(
        invoke(cwd, ["input.js", ...flags, ...audit, "-o", "result"])
      ).toBe("");
      expect(read("input.js")).toBe(source);
      expect(fs.readdirSync(cwd).sort()).toEqual(
        analysis ? ["input.js", "result"] : ["audit.json", "input.js", "result"]
      );

      const output = read("result");
      if (mode === "analysis") {
        expect(JSON.parse(output)).toMatchObject({
          engine: "cj-analysis",
          summary: {
            state: "degraded",
            complete: false,
            provenance: {
              limitations: expect.arrayContaining(["unresolved-call"]),
            },
          },
        });
      } else if (mode === "insight") {
        expect(JSON.parse(output)).toMatchObject({
          engine: "cj-insight",
          insights: expect.arrayContaining([
            expect.objectContaining({
              code: "cpg-incomplete",
              severity: "warning",
            }),
          ]),
        });
      } else {
        expect(output).toBe("console.log(42);");
        expect(JSON.parse(read("audit.json"))).toMatchObject({
          status: "verified",
          ...(mode === "rebuild"
            ? { engine: "cj-rebuild" }
            : { mode: "clean" }),
        });
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
  20_000
);
