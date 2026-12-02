import { evaluateConstant } from "../expression/evaluator.js";
import { toLiteralNode } from "../expression/literal-node.js";

const MAX_ARGUMENTS = 8;

/**
 * 参数必须是可静态求值的原始常量。返回每个参数对应的安全字面量节点。
 *
 * 额外要求调用参数个数与形参完全一致，避免未使用参数 / 多余实参带来的
 * 求值顺序和副作用问题。
 *
 * 传入 `getAnalysis` 时，字面量以外的实参交给混合数据流分析证明：
 * 读取点必须有唯一到达定义，且抽象解释 / 符号执行给出同一常量。没有
 * 分析器时行为保持不变（只接受自包含常量表达式）。
 *
 * @param {import("@babel/traverse").NodePath} callPath
 * @param {object[]} params
 * @param {(() => object | null) | undefined} [getAnalysis]
 * @param {((argumentPath: import("@babel/traverse").NodePath) => boolean) | undefined} [isUnsafeArgument]
 *   返回 true 时拒绝该实参（例如顶层 `var` 可能被全局对象成员写改写）。
 * @returns {object[] | null}
 */
export function getConstantArgumentNodes(
  callPath,
  params,
  getAnalysis,
  isUnsafeArgument
) {
  const args = callPath.get("arguments");

  if (args.length !== params.length || args.length > MAX_ARGUMENTS) {
    return null;
  }

  const nodes = [];

  for (const argumentPath of args) {
    if (!argumentPath?.node || argumentPath.isSpreadElement()) {
      return null;
    }

    const direct = evaluateConstant(argumentPath.node);

    if (direct.ok) {
      const node = toLiteralNode(direct.value);

      if (!node) {
        return null;
      }

      nodes.push(node);
      continue;
    }

    if (typeof getAnalysis !== "function") {
      return null;
    }

    if (
      typeof isUnsafeArgument === "function" &&
      isUnsafeArgument(argumentPath)
    ) {
      return null;
    }

    const analysis = getAnalysis();

    if (!analysis) {
      return null;
    }

    const resolved = analysis.resolveConstant(argumentPath);

    if (!resolved) {
      return null;
    }

    const node = toLiteralNode(resolved.value);

    if (!node) {
      return null;
    }

    nodes.push(node);
  }

  return nodes;
}
