import { GLOBAL_MEMBER_WILDCARD } from "../../../utils/globals.js";
import { recordDecision } from "../../model/stats.js";

/**
 * 间接调用 / 间接跳转 resolver 的共享纯辅助。
 *
 * 这里只放**无副作用、无状态**的判定与数据构造函数：resolver、pass 与后续
 * 重构共用同一实现，避免结构相同的函数被复制到多个文件。
 *
 * 通用 AST / 脚本全局 / fuzz 边界值辅助位于 `src/shared/`（更底层，避免
 * `analysis → inline/control-flow` 或 `insights → restore` 的依赖倒置）；
 * 本模块为 resolver 侧消费者重新导出，保持既有导入路径稳定。
 *
 * 本模块不得依赖 `inline/` 或 `control-flow/` 下的任何模块，以免形成环。
 */

export {
  isArithmeticBody,
  isWritePosition,
} from "../../../shared/ast-predicates.js";
export { boundaryValues } from "../../../shared/boundary-values.js";

/**
 * 脚本顶层 `var` / 函数声明同时是全局对象属性；`globalThis.name = ...`
 * 或 `globalThis.name.x = ...` 会绕过本地 binding 的常量性。let/const 不是
 * 全局对象属性，不受此路径影响（动态代码另行由 program taint 拒绝）。
 *
 * `resolve-function.js` 与间接 callee resolver 共用同一实现。
 *
 * @param {object} binding Babel Binding
 * @param {Set<string>} memberWrites
 * @returns {boolean}
 */
export function isScriptGlobalAliasWritten(binding, memberWrites) {
  if (!binding || !memberWrites?.size) {
    return false;
  }

  const programPath = binding.scope?.path;

  if (!programPath?.isProgram?.() || programPath.node.sourceType === "module") {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  const name = binding.identifier?.name;

  return Boolean(
    name && (memberWrites.has(name) || memberWrites.has(GLOBAL_MEMBER_WILDCARD))
  );
}

/**
 * 由 NodePath 父链生成稳定位置串（仅用于无 span 的防御分支）。
 *
 * @param {import("@babel/traverse").NodePath} path
 * @returns {string}
 */
export function decisionPath(path) {
  if (!path || !path.node) {
    return "Program";
  }

  const segments = [];
  let current = path;

  while (current && current.parentPath) {
    if (
      current.listKey !== null &&
      current.listKey !== undefined &&
      current.key !== null &&
      current.key !== undefined
    ) {
      segments.unshift(`${current.listKey}[${current.key}]`);
    } else if (current.key !== null && current.key !== undefined) {
      segments.unshift(String(current.key));
    }

    current = current.parentPath;
  }

  segments.unshift("Program");

  return segments.join(".");
}

/**
 * 构造一条纯 JSON 裁决记录，供 `recordDecision()` 转发。
 *
 * span 存在时用 span 作 anchor；缺失时退回稳定 `decisionPath()`。返回对象
 * 不含 AST / NodePath，可直接写入 decision log。
 *
 * @param {{
 *   pass: string,
 *   kind: string,
 *   candidate: object,
 *   verdict: string,
 *   check: string,
 *   code: string | null,
 *   evidence?: object,
 * }} input
 * @returns {object}
 */
export function buildVerdictDecision({
  pass,
  kind,
  candidate,
  verdict,
  check,
  code,
  evidence,
}) {
  const { nodeType, start, end, ordinal } = candidate;
  const locationPath = candidate.callPath ?? candidate.loopPath;
  const hasSpan = start !== null && end !== null;

  return {
    pass,
    kind,
    nodeType,
    start,
    end,
    ...(hasSpan ? {} : { path: decisionPath(locationPath) }),
    ordinal,
    verdict,
    check,
    code,
    ...(evidence ? { evidence } : {}),
  };
}

/**
 * 记录一条裁决。span 存在时用 span 作 anchor；缺失时退回稳定 path。
 *
 * 这是间接调用 / 间接跳转 pass 共用的唯一实现：`candidate` 可携带
 * `callPath` 或 `loopPath`，二者只用于无 span 分支的稳定位置串。
 *
 * @param {object} stats `createStats()` 产物或 decision log
 * @param {object} candidate
 * @param {{
 *   pass: string,
 *   kind: string,
 *   verdict: string,
 *   check: string,
 *   code: string | null,
 *   evidence?: object,
 * }} input
 */
export function recordVerdict(
  stats,
  candidate,
  { pass, kind, verdict, check, code, evidence }
) {
  recordDecision(
    stats,
    buildVerdictDecision({
      pass,
      kind,
      candidate,
      verdict,
      check,
      code,
      evidence,
    })
  );
}
