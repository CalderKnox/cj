import * as t from "@babel/types";

import { isAlive } from "../../../../utils/path.js";
import { createStats } from "../../../model/stats.js";
import {
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_SHORTHAND,
  applySafely,
  candidateFromPath,
  createContext,
  fail,
  recordVerdict,
} from "./shared.js";

/**
 * (e) 属性简写：`{ x: x }` → `{ x }`。
 *
 * 只处理普通数据属性；getter / setter / method / computed / `__proto__`
 * 都会改变描述符或原型语义，拒绝。
 */

/**
 * 只运行属性简写类别的 Babel pre-pass。
 *
 * 与 `es6SyntaxPass` 的 decision 契约一致（pass / kind / check / code 相同），
 * 但不触发 var→let、箭头、模板、解构、可选链等其它类别。P3-J 可在主
 * pipeline 之前单独接线；与完整 pass 同时运行是幂等的（已简写属性不会再次
 * 进入候选）。
 *
 * @param {{ stats?: ReturnType<typeof createStats> }} [options]
 * @returns {{ name: string, visitor: object }}
 */
export function shorthandPrePass({ stats } = {}) {
  const decisionStats = stats ?? createStats();

  return {
    name: "es6-shorthand-prepass",
    visitor: {
      Program: {
        exit(programPath) {
          runShorthand(createContext(decisionStats, programPath));
        },
      },
    },
  };
}

/** 对 `{ x: x }` 候选执行属性简写恢复并记录裁决。 */
export function runShorthand(context) {
  const candidates = [];

  context.programPath.traverse({
    ObjectExpression(path) {
      for (const propertyPath of path.get("properties")) {
        if (!propertyPath?.node) {
          continue;
        }

        if (propertyPath.isSpreadElement()) {
          continue;
        }

        if (
          (propertyPath.isObjectProperty() && !propertyPath.node.shorthand) ||
          propertyPath.isObjectMethod()
        ) {
          candidates.push(propertyPath);
        }
      }
    },
  });

  for (const path of candidates) {
    if (!isAlive(path)) {
      continue;
    }

    const candidate = candidateFromPath(path);

    if (path.isObjectMethod()) {
      recordVerdict(context, candidate, {
        kind: KIND_SHORTHAND,
        verdict: "reject",
        check: "descriptor-difference",
        code:
          path.node.kind === "get" || path.node.kind === "set"
            ? "accessor"
            : "method-shorthand",
      });
      continue;
    }

    const result = analyzeShorthand(path);

    if (!result.ok) {
      recordVerdict(context, candidate, {
        kind: KIND_SHORTHAND,
        verdict: "reject",
        check: result.check,
        code: result.code,
      });
      continue;
    }

    if (
      !applySafely(() => {
        path.node.shorthand = true;
        path.node.value = t.cloneNode(path.node.key, true);
      })
    ) {
      recordVerdict(context, candidate, {
        kind: KIND_SHORTHAND,
        verdict: "reject",
        check: GUARD_ANALYSIS,
        code: CODE_APPLY_THREW,
      });
      continue;
    }

    recordVerdict(context, candidate, {
      kind: KIND_SHORTHAND,
      verdict: "accept",
      check: "identifier-key-value",
      code: null,
    });
  }
}

function analyzeShorthand(path) {
  const property = path.node;

  if (property.computed) {
    return fail("descriptor-difference", "computed-key");
  }

  if (!t.isIdentifier(property.key)) {
    return fail("descriptor-difference", "non-identifier-key");
  }

  if (property.key.name === "__proto__") {
    return fail("descriptor-difference", "proto-key");
  }

  if (!t.isIdentifier(property.value)) {
    return fail("descriptor-difference", "non-identifier-value");
  }

  if (property.value.name !== property.key.name) {
    return fail("descriptor-difference", "key-value-differ");
  }

  return { ok: true };
}
