import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sourceHash } from "@cj/analysis/dynamic.js";
import { parseArgs, runCli } from "cj/cli.js";
import { afterAll, describe, expect, it } from "vitest";

import { makeIo } from "../cli/fixture-io.js";

/** 断言解析结果不是 --help，并返回归一化模型。 */
function parsedModel(parsed: ReturnType<typeof parseArgs>) {
  if ("help" in parsed) {
    throw new Error("unexpected help result");
  }

  return parsed;
}

const FIXTURE = `
  function handle(input) {
    var raw = document.cookie;
    if (input) { eval(raw); }
    return raw;
  }
  function constantBranch() {
    var flag = true;
    if (flag) { return 1; }
    return 2;
  }
`;

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-analyze-cli-"));
const inputPath = path.join(directory, "input.js");
const outputPath = path.join(directory, "analysis.json");

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("analyze CLI options", () => {
  it("parses --analyze and a comma-separated --analyses list", () => {
    const parsed = parsedModel(
      parseArgs(["in.js", "--analyze", "--analyses", "dataflow, taint"])
    );

    expect(parsed.mode).toBe("analyze");
    expect(parsed.analysis.layers).toEqual(["dataflow", "taint"]);
  });

  it("rejects --analyses without --analyze", () => {
    expect(() => parseArgs(["in.js", "--analyses", "dataflow"])).toThrow(
      /requires --analyze/
    );
  });

  it("parses --dynamic observations for --analyze", () => {
    const parsed = parsedModel(
      parseArgs(["in.js", "--analyze", "--dynamic", "observations.json"])
    );

    expect(parsed.analysis.dynamicPath).toBe("observations.json");
    expect(() =>
      parseArgs(["in.js", "--dynamic", "observations.json"])
    ).toThrow(/requires --analyze/);
  });

  it("parses --cpg for --analyze", () => {
    const parsed = parsedModel(parseArgs(["in.js", "--analyze", "--cpg"]));

    expect(parsed.analysis.cpg).toBe(true);
    expect(() => parseArgs(["in.js", "--cpg"])).toThrow(/requires --analyze/);
  });

  it("parses --trace for --analyze and verified modes only with --insight", () => {
    const parsed = parsedModel(
      parseArgs(["in.js", "--analyze", "--insight", "--trace", "trace.json"])
    );

    expect(parsed.analysis.tracePath).toBe("trace.json");
    expect(
      parsedModel(
        parseArgs(["in.js", "--rebuild", "--insight", "--trace", "trace.json"])
      ).analysis.tracePath
    ).toBe("trace.json");
    // 没有 --insight 时 trace 会被消费方忽略：必须显式拒绝。
    expect(() =>
      parseArgs(["in.js", "--analyze", "--trace", "trace.json"])
    ).toThrow(/requires --insight/);
    expect(() => parseArgs(["in.js", "--trace", "trace.json"])).toThrow(
      /requires --insight/
    );
  });

  it("parses runtime trace and fuzz for verified modes", () => {
    const parsed = parsedModel(
      parseArgs(["in.js", "--restore", "--runtime-trace", "--fuzz"])
    );

    expect(parsed.evidence.runtimeTrace).toBe(true);
    expect(parsed.evidence.fuzz).toBe(true);
    expect(() => parseArgs(["in.js", "--analyze", "--fuzz"])).toThrow(
      /require --restore or --clean/
    );
  });

  it("parses --insight for --analyze and verified modes", () => {
    const parsed = parsedModel(parseArgs(["in.js", "--analyze", "--insight"]));

    expect(parsed.analysis.insight).toBe(true);
    expect(
      parsedModel(parseArgs(["in.js", "--rebuild", "--insight"])).analysis
        .insight
    ).toBe(true);
    expect(
      parsedModel(parseArgs(["in.js", "--restore", "--insight"])).analysis
        .insight
    ).toBe(true);
    expect(
      parsedModel(parseArgs(["in.js", "--clean", "--insight"])).analysis.insight
    ).toBe(true);
    expect(() => parseArgs(["in.js", "--deobfuscate", "--insight"])).toThrow(
      /requires --analyze/
    );
  });

  it("keeps cpg out of the --analyses vocabulary", () => {
    expect(() =>
      parseArgs(["in.js", "--analyze", "--analyses", "cpg"])
    ).toThrow(/unknown analyses/);
  });

  it("rejects unknown analyses before doing any IO", () => {
    expect(() =>
      parseArgs(["in.js", "--analyze", "--analyses", "nope"])
    ).toThrow(/unknown analyses/);
  });

  it("rejects mixing --analyze with transform and verification options", () => {
    expect(() => parseArgs(["in.js", "--analyze", "--clean"])).toThrow(
      /cannot be combined/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--deobfuscate"])).toThrow(
      /cannot be combined/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--rebuild"])).toThrow(
      /cannot be combined/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--restore"])).toThrow(
      /cannot be combined/
    );
    expect(() =>
      parseArgs(["in.js", "--analyze", "--audit", "a.json"])
    ).toThrow(/cannot be combined/);
    expect(() => parseArgs(["in.js", "--analyze", "--replays", "2"])).toThrow(
      /cannot be combined/
    );
  });
});

describe("analyze CLI output", () => {
  it("writes a deterministic JSON model report to stdout", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const io = makeIo();

    await expect(runCli([inputPath, "--analyze"], io)).resolves.toBe(0);

    expect(io.stderrText()).toBe("");

    const report = JSON.parse(io.stdoutText());

    expect(report.engine).toBe("cj-analysis");
    expect(report.complete).toBe(false);
    expect(
      report.taint.findings.some(
        (finding: { code: string }) => finding.code === "tainted-flow"
      )
    ).toBe(true);
  });

  it("writes the CPG only when --cpg is given", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const plain = makeIo();

    await expect(runCli([inputPath, "--analyze"], plain)).resolves.toBe(0);
    expect(Object.hasOwn(JSON.parse(plain.stdoutText()), "cpg")).toBe(false);

    const withCpg = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--cpg"], withCpg)
    ).resolves.toBe(0);

    const report = JSON.parse(withCpg.stdoutText());

    expect(report.cpg.engine).toBe("cj-cpg");
    expect(report.cpg.nodes.length).toBeGreaterThan(0);
    expect(report.summary.cpg.nodes).toBe(report.cpg.nodes.length);
  });

  it("writes the insight engine JSON only when --insight is given", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--insight"], io)
    ).resolves.toBe(0);

    const result = JSON.parse(io.stdoutText());

    expect(result.engine).toBe("cj-insight");
    expect(result.verbs).toHaveLength(8);
    expect(Array.isArray(result.capabilities)).toBe(true);
    expect(Array.isArray(result.insights)).toBe(true);
    expect(result.judgement.assessment).toMatch(
      /sound-within-bounds|degraded|contradictory/
    );
    expect(result.report).toBeUndefined();
  });

  it("embeds the full report when --insight combines with --cpg", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--insight", "--cpg"], io)
    ).resolves.toBe(0);

    const result = JSON.parse(io.stdoutText());

    expect(result.engine).toBe("cj-insight");
    expect(result.report?.engine).toBe("cj-analysis");
  });

  it("attaches insight evidence and a trace to a rebuild audit", async () => {
    const auditPath = path.join(directory, "rebuild-audit.json");
    const tracePath = path.join(directory, "trace.json");
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");
    fs.writeFileSync(
      tracePath,
      JSON.stringify({
        complete: true,
        sourceHash: sourceHash(FIXTURE),
        calls: [],
        values: [],
        taint: [],
      }),
      "utf-8"
    );

    const io = makeIo();

    await expect(
      runCli(
        [
          inputPath,
          "--rebuild",
          "--insight",
          "--trace",
          tracePath,
          "--audit",
          auditPath,
        ],
        io
      )
    ).resolves.toBe(0);

    const audit = JSON.parse(fs.readFileSync(auditPath, "utf-8"));

    expect(audit.insight.engine).toBe("cj-restore-evidence");
    expect(audit.insight.candidates).toBeTypeOf("object");
    expect(audit.insight.trace.complete).toBe(true);
  });

  it("is read-only and deterministic across runs", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const first = makeIo();
    const second = makeIo();

    await expect(runCli([inputPath, "--analyze"], first)).resolves.toBe(0);
    await expect(runCli([inputPath, "--analyze"], second)).resolves.toBe(0);

    expect(first.stdoutText()).toBe(second.stdoutText());
    expect(fs.readFileSync(inputPath, "utf-8")).toBe(FIXTURE);
  });

  it("runs only the requested analysis layers", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--analyses", "dataflow"], io)
    ).resolves.toBe(0);

    const report = JSON.parse(io.stdoutText());

    expect(report.analyses).toEqual(["dataflow"]);
    expect(report.dataflow).not.toBeNull();
    expect(report.abstract).toBeNull();
    expect(report.symbolic).toBeNull();
    expect(report.taint).toBeNull();
    expect(report.callgraph).toBeNull();
    expect(report.hybrid).toBeNull();
  });

  it("includes hybrid evidence when abstract and symbolic are both requested", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--analyses", "abstract,symbolic"], io)
    ).resolves.toBe(0);

    const report = JSON.parse(io.stdoutText());

    expect(report.hybrid).not.toBeNull();
    expect(report.hybrid.compared).toBeGreaterThan(0);
    expect(report.hybrid.disagreements).toEqual([]);
  });

  it("cross-validates injected runtime observations without executing input", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");
    const dynamicPath = path.join(directory, "observations.json");
    fs.writeFileSync(
      dynamicPath,
      JSON.stringify({
        runtime: "test",
        sourceHash: sourceHash(FIXTURE),
        complete: true,
        branches: [{ line: 9, taken: true }],
      }),
      "utf-8"
    );

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(0);

    const report = JSON.parse(io.stdoutText());

    expect(report.dynamic).not.toBeNull();
    expect(report.dynamic.confirmed).toBe(1);
    expect(report.dynamic.contradicted).toBe(0);
    expect(report.dynamic.complete).toBe(true);
    expect(report.dynamic.observations.unbound).toBe(false);
    expect(report.dynamic.observations.errors).toEqual([]);
    expect(fs.readFileSync(inputPath, "utf-8")).toBe(FIXTURE);
  });

  it("accepts a BOM-prefixed JSON evidence file without changing source identity", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");
    const dynamicPath = path.join(directory, "bom-json-observations.json");
    const evidence = JSON.stringify({
      runtime: "test",
      sourceHash: sourceHash(FIXTURE),
      complete: true,
      branches: [{ line: 9, taken: true }],
    });
    fs.writeFileSync(
      dynamicPath,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(evidence)])
    );

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(0);

    const report = JSON.parse(io.stdoutText());

    expect(report.dynamic.complete).toBe(true);
    expect(report.dynamic.confirmed).toBe(1);
    expect(report.dynamic.observations.unbound).toBe(false);
    expect(report.dynamic.observations.errors).toEqual([]);
    expect(report.dynamic.limitations).not.toContain("dynamic-unbound");
  });

  it("binds BOM-prefixed dynamic evidence to the byte-preserving source hash", async () => {
    const bomFixture = `\uFEFF${FIXTURE}`;
    fs.writeFileSync(inputPath, Buffer.from(bomFixture, "utf8"));
    const dynamicPath = path.join(directory, "bom-observations.json");
    fs.writeFileSync(
      dynamicPath,
      JSON.stringify({
        runtime: "test",
        sourceHash: sourceHash(bomFixture),
        complete: true,
        branches: [{ line: 9, taken: true }],
      }),
      "utf8"
    );

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(0);

    const report = JSON.parse(io.stdoutText());

    expect(report.dynamic).not.toBeNull();
    expect(report.dynamic.confirmed).toBe(1);
    expect(report.dynamic.contradicted).toBe(0);
    expect(report.dynamic.complete).toBe(true);
    expect(report.dynamic.observations.unbound).toBe(false);
    expect(report.dynamic.observations.errors).not.toContainEqual(
      expect.objectContaining({ code: "dynamic-stale" })
    );
    expect(report.dynamic.limitations).not.toContain("dynamic-unbound");
  });

  it("rejects stale dynamic evidence for a BOM-prefixed source", async () => {
    const bomFixture = `\uFEFF${FIXTURE}`;
    fs.writeFileSync(inputPath, Buffer.from(bomFixture, "utf8"));
    const dynamicPath = path.join(directory, "stale-bom-observations.json");
    fs.writeFileSync(
      dynamicPath,
      JSON.stringify({
        runtime: "test",
        // Hashing the BOM-stripped text must not bind to the BOM-preserving source.
        sourceHash: sourceHash(FIXTURE),
        complete: true,
        branches: [{ line: 9, taken: true }],
      }),
      "utf8"
    );

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(0);

    const report = JSON.parse(io.stdoutText());

    expect(report.dynamic.complete).toBe(false);
    expect(report.dynamic.observations.unbound).toBe(true);
    expect(report.dynamic.observations.errors).toContainEqual(
      expect.objectContaining({ code: "dynamic-stale" })
    );
    expect(report.dynamic.limitations).toContain("dynamic-unbound");
    expect(report.complete).toBe(false);
  });

  it("accepts fingerprint-bound dynamic inputs in the insight entry", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");
    const dynamicPath = path.join(directory, "bound-inputs.json");
    fs.writeFileSync(
      dynamicPath,
      JSON.stringify({
        runtime: "test",
        sourceHash: sourceHash(FIXTURE),
        complete: true,
        inputs: { globals: { flag: true } },
      }),
      "utf-8"
    );

    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--analyze", "--insight", "--dynamic", dynamicPath],
        io
      )
    ).resolves.toBe(0);

    const result = JSON.parse(io.stdoutText());

    expect(result.model.types.stats.runtime).toBeGreaterThanOrEqual(1);
    expect(result.model.types.stats.runtimeRejected).toBe(0);
    expect(result.limitations).not.toContain("types-dynamic-stale");
    expect(fs.readFileSync(inputPath, "utf-8")).toBe(FIXTURE);
  });

  it("rejects stale dynamic inputs before they reach the type layer", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");
    const dynamicPath = path.join(directory, "stale-inputs.json");
    fs.writeFileSync(
      dynamicPath,
      JSON.stringify({
        runtime: "test",
        sourceHash: "0000000000000000",
        complete: true,
        inputs: { globals: { flag: true } },
      }),
      "utf-8"
    );

    const io = makeIo();

    await expect(
      runCli(
        [inputPath, "--analyze", "--insight", "--dynamic", dynamicPath],
        io
      )
    ).resolves.toBe(0);

    const result = JSON.parse(io.stdoutText());

    expect(result.model.types.stats.runtime).toBe(0);
    expect(result.model.types.stats.runtimeRejected).toBe(1);
    expect(result.limitations).toContain("types-dynamic-stale");
    expect(result.complete).toBe(false);
    expect(fs.readFileSync(inputPath, "utf-8")).toBe(FIXTURE);
  });

  it("writes the report to a file and keeps stdout empty", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "-o", outputPath], io)
    ).resolves.toBe(0);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toBe("");

    const report = JSON.parse(fs.readFileSync(outputPath, "utf-8"));

    expect(report.engine).toBe("cj-analysis");
  });

  it("emits compact JSON with --compact", async () => {
    fs.writeFileSync(inputPath, FIXTURE, "utf-8");

    const io = makeIo();

    await expect(
      runCli([inputPath, "--analyze", "--compact"], io)
    ).resolves.toBe(0);

    expect(io.stdoutText().trim().split("\n")).toHaveLength(1);
  });

  it("fails closed on unparseable input without writing output", async () => {
    const badInput = path.join(directory, "bad.js");
    const badOutput = path.join(directory, "bad.json");
    fs.writeFileSync(badInput, "var = ;", "utf-8");

    const io = makeIo();

    await expect(
      runCli([badInput, "--analyze", "-o", badOutput], io)
    ).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).not.toBe("");
    expect(fs.existsSync(badOutput)).toBe(false);
  });
});
