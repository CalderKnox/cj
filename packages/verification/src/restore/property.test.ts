import vm from "node:vm";

import {
  cleanBundle,
  createClosedRuntime,
  replayProgram,
  restoreProgram,
  verifyEquivalence,
} from "@cj/restore";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const RANDOM_TIME_LEAVES = [
  "Math.random()",
  "(Math.random() * 100)",
  "Date.now()",
  "(Date.now() % 1000)",
  "performance.now()",
  "(performance.now() / 2)",
  "0",
  "1",
  "2",
  "7",
];

const INTEGER_LEAVES = ["0", "1", "2", "3", "5", "8", "-1", "-3"];

const ARITHMETIC_OPS = ["+", "-", "*"];

interface GeneratorEntry {
  op: string;
  term: string;
}

function buildExpression(entries: readonly GeneratorEntry[]) {
  const [first, ...rest] = entries;

  if (!first) {
    throw new Error("expression needs at least one term");
  }

  let expression = first.term;

  for (const entry of rest) {
    expression = `(${expression} ${entry.op} ${entry.term})`;
  }

  return expression;
}

function expressionGenerator(leaves: readonly string[]) {
  return fc
    .array(
      fc.record({
        op: fc.constantFrom(...ARITHMETIC_OPS),
        term: fc.constantFrom(...leaves),
      }),
      { minLength: 1, maxLength: 5 }
    )
    .map(buildExpression);
}

const randomTimeExpression = expressionGenerator(RANDOM_TIME_LEAVES);
const deterministicExpression = expressionGenerator(INTEGER_LEAVES);

const randomTimeScript = randomTimeExpression.map(
  (expression) => `(function () { return ${expression}; })();`
);

const deterministicScript = deterministicExpression.map(
  (expression) => `(function () { return ${expression}; })();`
);

const smallScript = fc.oneof(randomTimeScript, deterministicScript);

type DeadCodePattern = (position: number, value: number) => string;

const DEAD_CODE_PATTERNS: readonly DeadCodePattern[] = [
  (position: number, value: number) => `var u${position} = ${value};`,
  (_position: number, value: number) => `${value} + ${value + 1};`,
  (position: number) => `"pure-${position}";`,
  (_position: number, value: number) => `if (false) { a = a + ${value}; }`,
  (_position: number, value: number) => `if (true) { a = a + ${value}; }`,
  (_position: number, value: number) =>
    `if (${value}) { b = b + ${value}; } else { b = b - ${value}; }`,
  (_position: number, value: number) =>
    `if (0) { b = b + ${value}; } else { a = a + ${value}; }`,
  (position: number) => `if (false) { throw new Error("dead-${position}"); }`,
];

const deadCodeStatement = fc.record({
  pattern: fc.integer({ min: 0, max: DEAD_CODE_PATTERNS.length - 1 }),
  value: fc.integer({ min: 1, max: 99 }),
});

interface DeadCodeStatement {
  pattern: number;
  value: number;
}

function renderDeadCode(sequence: readonly DeadCodeStatement[]) {
  const body = sequence
    .map(({ pattern, value }, position) => {
      const render = DEAD_CODE_PATTERNS[pattern];

      if (!render) {
        throw new Error(`invalid dead-code pattern: ${pattern}`);
      }

      return render(position, value);
    })
    .join("\n  ");

  return `(function () {
  var a = 3, b = 4;
  ${body}
  return a * 1000 + b;
})();`;
}

describe("property: restore pipeline invariants over generated programs", () => {
  it("fingerprints identically across fresh closed runtimes with the same options", async () => {
    await fc.assert(
      fc.asyncProperty(
        randomTimeScript,
        fc.integer({ min: 0, max: 0x7f_ff_ff_ff }),
        async (code, seed) => {
          const first = await createClosedRuntime({ seed });
          const second = await createClosedRuntime({ seed });

          try {
            expect(first.runtime).toBe("quickjs");
            expect(second.configHash).toBe(first.configHash);
            expect(second.environmentHash).toBe(first.environmentHash);
            expect(second.fingerprint(code)).toBe(first.fingerprint(code));
          } finally {
            await first.dispose();
            await second.dispose();
          }
        }
      ),
      { numRuns: 30, seed: 0x5e_ed_01 }
    );
  }, 60_000);

  it("reproduces digests for the same seed and records distinct seed metadata", async () => {
    await fc.assert(
      fc.asyncProperty(
        randomTimeScript,
        fc.integer({ min: 0, max: 0x7f_ff_ff_ff }),
        fc.integer({ min: 1, max: 0xff_ff }),
        async (code, seed, delta) => {
          const first = await replayProgram(code, { seed, replays: 1 });
          const second = await replayProgram(code, { seed, replays: 1 });

          expect(first.runtime.seed).toBe(seed);
          expect(second.fingerprints[0]).toBe(first.fingerprints[0]);
          expect(second.digest).toBe(first.digest);

          const otherSeed = seed ^ delta;

          const other = await replayProgram(code, {
            seed: otherSeed,
            replays: 1,
          });

          expect(other.runtime.seed).toBe(otherSeed);
          expect(other.runtime.seed).not.toBe(first.runtime.seed);
        }
      ),
      { numRuns: 20, seed: 0x5e_ed_02 }
    );
  }, 60_000);

  it("returns exactly n stable fingerprints for deterministic programs", async () => {
    await fc.assert(
      fc.asyncProperty(
        deterministicScript,
        fc.integer({ min: 1, max: 4 }),
        async (code, replays) => {
          const report = await replayProgram(code, { replays });

          expect(report.replays).toBe(replays);
          expect(report.fingerprints).toHaveLength(replays);
          expect(report.stable).toBe(true);
          expect(new Set(report.fingerprints).size).toBe(1);
        }
      ),
      { numRuns: 20, seed: 0x5e_ed_03 }
    );
  }, 60_000);

  it("reports a symmetric status for verifyEquivalence on generated script pairs", async () => {
    await fc.assert(
      fc.asyncProperty(smallScript, smallScript, async (left, right) => {
        const forward = await verifyEquivalence(left, right, { replays: 1 });
        const backward = await verifyEquivalence(right, left, { replays: 1 });

        expect(forward.status).toBe(backward.status);
        expect(["equivalent", "different", "unstable"]).toContain(
          forward.status
        );
      }),
      { numRuns: 15, seed: 0x5e_ed_04 }
    );
  }, 60_000);

  it("restores generated dead-code programs deterministically", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(deadCodeStatement, { minLength: 1, maxLength: 10 }),
        async (sequence) => {
          const input = renderDeadCode(sequence);
          const first = await restoreProgram(input, { replays: 1 });
          const second = await restoreProgram(input, { replays: 1 });

          expect(first.audit.status).toBe("verified");
          expect(first.audit.equivalence.status).toBe("equivalent");
          expect(second.code).toBe(first.code);
          expect(second.audit.outputHash).toBe(first.audit.outputHash);
          expect(second.audit.inputHash).toBe(first.audit.inputHash);
        }
      ),
      { numRuns: 12, seed: 0x5e_ed_05 }
    );
  }, 60_000);
});

function runLogging(code: string) {
  const logs: string[] = [];
  vm.runInNewContext(
    code,
    { console: { log: (...args: unknown[]) => logs.push(args.join(" ")) } },
    { timeout: 1000 }
  );

  return logs;
}

describe("clean sandbox property invariants", () => {
  it("verified outputs are behaviorally equivalent; otherwise input is returned", async () => {
    const decoderProgram = fc
      .array(fc.stringMatching(/^[a-z]{1,4}$/), {
        minLength: 1,
        maxLength: 4,
      })
      .chain((table) =>
        fc.nat({ max: table.length - 1 }).map(
          (index) => `function dec(i) {
              return TABLE[i];
            }
            const TABLE = ${JSON.stringify(table)};
            var out = dec(${index});
            console.log(out);`
        )
      );

    await fc.assert(
      fc.asyncProperty(decoderProgram, async (code) => {
        const result = await cleanBundle(code, {
          sandbox: true,
          sandboxOptions: { timeoutMs: 500 },
          replays: 2,
        });

        if (result.audit.status === "verified") {
          // SAFETY: the verified branch always returns a success-variant audit,
          // which carries the required `prepare` evidence.
          const audit = result.audit as Extract<
            (typeof result)["audit"],
            { prepare: object }
          >;

          expect(runLogging(result.code)).toEqual(runLogging(code));
          expect(audit.equivalence.status).toBe("equivalent");
          expect(["verified", "skipped"]).toContain(audit.prepare.status);
          expect(audit.clean.lint?.status).toBe("pass");
        } else {
          expect(result.audit.status).toBe("reverted");
          expect(result.code).toBe(code);
        }
      }),
      { numRuns: 6, seed: 0xc1_e4_05 }
    );
  }, 60_000);
});
