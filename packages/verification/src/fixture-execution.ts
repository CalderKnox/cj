import vm from "node:vm";

/** 归一生成源码中的空白，供文本断言使用。 */
export function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

/** 在独立上下文执行可信夹具并记录结果或异常类型。 */
export function execute(code: string) {
  return executeWithGlobals(code);
}

/** 在独立上下文执行可信夹具并记录结果或异常类型。 */
export function executeWithGlobals(code: string, globals: vm.Context = {}) {
  try {
    return { ok: true, value: vm.runInNewContext(code, globals) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    return { ok: false, error: (error as Error).name };
  }
}

/** 限时执行可信脚本夹具。 */
export function run(code: string) {
  return vm.runInNewContext(code, {}, { timeout: 1000 });
}

/** 记录限时执行的结果或异常名称和消息。 */
export function runOutcome(code: string) {
  try {
    return { ok: true, value: run(code) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    const failure = error as Error;

    return { ok: false, error: `${failure.name}:${failure.message}` };
  }
}

/** 记录脚本正常或异常完成值。 */
export function observe(code: string) {
  try {
    return {
      status: "normal",
      value: vm.runInNewContext(code, {}, { timeout: 1000 }),
    };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    return {
      status: "throw",
      value: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 在同一上下文中执行夹具并读取指定表达式。 */
export function evaluateExpression(code: string, expression: string) {
  return run(`(() => { ${code}; return (${expression}); })()`);
}

/** 执行可信脚本并收集 console.log 输出。 */
export function captureLogs(code: string) {
  const lines: string[] = [];
  const sandbox = {
    console: {
      log(...args: unknown[]) {
        lines.push(args.map(String).join(" "));
      },
    },
  };

  vm.runInNewContext(code, sandbox);

  return lines;
}
