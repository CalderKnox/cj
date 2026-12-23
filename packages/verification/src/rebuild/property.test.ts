import { parse } from "@babel/parser";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { execute } from "../vv/harness/execute.js";
import { generatePrograms } from "../vv/test-lanes/generators.js";
import { expectSameBehavior } from "./helpers.js";

const STATEMENTS: ((n: number) => string)[] = [
  (_n) => `a = a + 1;`,
  (_n) => `log.push("v" + a);`,
  (_n) => `0;`,
  (n) => `"pure-${n}";`,
  (_n) => `if (false) { log.push("dead"); }`,
  (_n) => `if (true) { a = a + 1; }`,
  (n) => `{ a = a + 1; var u${n} = 1; }`,
  (n) => `var u${n} = 1;`,
  (n) => `function f${n}() { return a; }`,
  (_n) => `try { a = a + 1; } finally { log.push("f"); }`,
  (n) => `for (var i${n} = 0; i${n} < 2; i${n}++) { a = a + 1; }`,
  (_n) => `a = a + (true ? 1 : 2);`,
  (_n) => `b = b + a; c = c + b;`,
];

const at: <T>(items: readonly T[], index: number) => T = (items, index) => {
  const item = items.at(index);

  if (item === undefined) {
    throw new RangeError(`missing index ${index}`);
  }

  return item;
};

function render(sequence: number[]) {
  const body = sequence
    .map((index, position) => at(STATEMENTS, index)(position))
    .join("\n      ");

  return `(function () {
      var a = 0, b = 0, c = 0;
      var log = [];
      ${body}
      return log.join(",") + "#" + a + "," + b + "," + c;
    })();`;
}

function parseable(code: string) {
  try {
    parse(code, {
      sourceType: "unambiguous",
      allowReturnOutsideFunction: true,
    });

    return true;
  } catch {
    return false;
  }
}

describe("property: rebuild invariants over generated programs", () => {
  it("preserves behavior, idempotence and parseability", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: STATEMENTS.length - 1 }), {
          minLength: 1,
          maxLength: 12,
        }),
        (sequence) => {
          const input = render(sequence);
          const first = rebuildBundle(input);

          expect(first.audit.status).toBe("verified");
          expect(parseable(first.code)).toBe(true);

          expectSameBehavior(
            input,
            first.code,
            `sequence ${sequence.join(",")}`
          );

          const second = rebuildBundle(first.code);

          expect(second.code).toBe(first.code);
          expect(second.audit.idempotent).toBe(true);

          const third = rebuildBundle(input);

          expect(third.code).toBe(first.code);
        }
      ),
      { numRuns: 80, seed: 20_261_201 }
    );
  }, 60_000);

  it("never reports a verified rebuild whose declared transforms lack proofs", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: STATEMENTS.length - 1 }), {
          minLength: 0,
          maxLength: 10,
        }),
        (sequence) => {
          const result = rebuildBundle(render(sequence));

          for (const transform of result.audit.proofs) {
            expect(transform.status).toBe("pass");
            expect(transform.guard).toMatch(/^[a-z][a-z-]*$/);
            expect(transform.effect).toBeTypeOf("string");
          }
        }
      ),
      { numRuns: 40, seed: 7 }
    );
  }, 60_000);

  it("preserves behavior on the repository program generator", () => {
    const programs = generatePrograms({ count: 250, seed: 0x5e_ed });

    for (const [index, code] of programs.entries()) {
      const result = rebuildBundle(code);

      expect(result.audit.status, `index ${index}\n${code}`).toBe("verified");

      const original = execute(code);
      const rebuilt = execute(result.code);

      if (original.truncated || rebuilt.truncated) {
        continue;
      }

      expect(
        rebuilt.fingerprint,
        `differential mismatch at index ${index}\n--- input ---\n${code}\n--- output ---\n${result.code}`
      ).toBe(original.fingerprint);
    }
  }, 60_000);
});
