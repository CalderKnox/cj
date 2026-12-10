import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import { runPass } from "./run-pass.js";

interface MergeDeclarationOptions {
  maxPasses?: number;
}

/**
 * 通用 “声明 + 赋值” 合并 pass。
 *
 * 目标形态：
 *
 *     var a, b;
 *     a = 1;
 *     b = 2;
 *     // =>
 *     var a = 1, b = 2;
 *
 * 但混淆器经常把声明和赋值拆得很远，甚至把赋值放进条件分支、循环体：
 *
 *     var x;
 *     init();
 *     if (cond) x = compute();   // 不能把 compute() 上移！
 *
 * 因此实现的核心策略是 **把声明向下移动到赋值处**，而不是把赋值向上
 * 移动到声明处：
 *
 *     init();
 *     if (cond) var x = compute();
 *
 * 为什么对 `var` 安全？
 *
 * 1. `var` 的绑定在进入函数（或 Program / StaticBlock）时就已经创建并
 *    初始化为 undefined，声明语句的文本位置不影响任何绑定行为。
 * 2. 赋值的求值位置完全没变，因此副作用、控制流、循环次数都不变。
 * 3. 删除一个没有初始化器的 `var x;` declarator 本身没有运行时效果。
 *
 * 不适用的场景（pass 会自动跳过）：
 *
 * - 赋值位于**嵌套函数**中：`var x; function f(){ x = 1; }`。把 var 移进
 *   f 会创建新的内层绑定，语义完全不同。
 * - 赋值解析到的**不是同一个绑定**（被 let/const/参数/函数声明遮蔽）。
 * - `let` / `const`：存在 TDZ，不能把声明向下移动；只允许“紧邻赋值”的
 *   就地合并，并且右值必须是不会执行用户代码、也不读取目标绑定的静态
 *   表达式。详细讨论见 `fold-adjacent.js`。
 * - 导出声明：`export var x;` 不能把 declarator 移走（会丢失导出），
 *   只允许紧邻赋值的就地合并。
 * - 声明位于 `for (var x;;)` 等头部位置。
 * - 解构赋值、复合赋值、非语句位置的赋值（如函数实参中的 `x = 1`）。
 *
 * 作用域安全检查完全基于 Babel 的绑定对象身份（binding identity），
 * 而不是简单的同名比较。
 *
 * 具体职责拆分：
 * - `collect-candidates.js` 收集声明与赋值候选；
 * - `process-declaration.js` 逐 declarator 调度；
 * - `fold-adjacent.js` 处理紧邻赋值；
 * - `move-to-assignment.js` 把 var 下移到远处赋值；
 * - `run-pass.js` 组合一轮完整处理。
 */
export function mergeDeclarationAndAssignment(
  options: MergeDeclarationOptions = {}
) {
  const maxPasses = options.maxPasses ?? 10;

  return {
    name: "merge-declaration-and-assignment",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          for (let pass = 0; pass < maxPasses; pass++) {
            // 每轮都重新爬取作用域：上一轮的替换/删除会让 binding 信息过期
            if (pass > 0) {
              programPath.scope.crawl();
            }

            if (!runPass(programPath)) {
              break;
            }
          }
        },
      },
    },
  };
}
