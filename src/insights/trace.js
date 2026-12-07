/**
 * 运行时追踪（trace）层：归一化调用序列、运行时值剖面与动态污点事件，
 * 并与静态调用图 / 类型系统 / 污点 finding 交叉验证。
 *
 * 动态观察由调用方以**纯数据**注入，本模块不执行输入、不创建 VM、不插桩。
 * 追踪证据的作用是：
 * - 静态难以获得的运行时调用 / 参数 / 类型，直接进入证据链；
 * - 与静态结论不一致时披露为 contradiction，而不是静默接受；
 * - 未观察到的静态调用 / sink 只记为 unobserved，不构成反证。
 */

const DEFAULT_MAX_EVENTS = 20_000;

/**
 * 归一化 trace 输入。
 *
 * @param {unknown} value
 * @param {{ sourceHash?: string | null, maxEvents?: number }} [options]
 * @returns {object}
 */
export function normalizeTrace(value, options = {}) {
  const input = value && typeof value === "object" ? value : {};
  const maxEvents = positiveInteger(options.maxEvents, DEFAULT_MAX_EVENTS);
  const expected = options.sourceHash ?? null;
  const provided =
    typeof input.sourceHash === "string" ? input.sourceHash : null;
  const limitations = new Set();
  const bound = expected == null || provided === expected;

  if (!bound) {
    limitations.add("trace-unbound");
  }

  const calls = normalizeEntries(input.calls, callKey, maxEvents, limitations);
  const values = normalizeEntries(
    input.values,
    valueKey,
    maxEvents,
    limitations
  );
  const taint = normalizeEntries(input.taint, taintKey, maxEvents, limitations);
  const truncated = limitations.has("trace-budget");

  return {
    schemaVersion: 1,
    engine: "cj-trace",
    sourceHash: provided,
    bound,
    calls: calls.entries,
    values: values.entries,
    taint: taint.entries,
    complete: bound && input.complete === true && !truncated,
    truncated,
    limitations: [...limitations].sort(),
    stats: {
      calls: calls.entries.length,
      values: values.entries.length,
      taint: taint.entries.length,
      truncated,
    },
  };
}

/**
 * 静态 × 运行时追踪交叉验证。
 *
 * @param {{
 *   trace: object,
 *   callgraph?: object | null,
 *   types?: object | null,
 *   taintFindings?: object[],
 * }} context
 * @returns {object}
 */
export function crossValidateTrace(context = {}) {
  const trace = context.trace ?? normalizeTrace(null);
  const calls = crossValidateCalls(trace.calls, context.callgraph ?? null);
  const values = crossValidateValues(trace.values, context.types ?? null);
  const taint = crossValidateTaint(trace.taint, context.taintFindings ?? []);
  const findings = [
    ...calls.findings,
    ...values.findings,
    ...taint.findings,
  ].sort(compareFindings);
  const limitations = new Set(trace.limitations ?? []);

  if (calls.unmatched > 0) {
    limitations.add("trace-call-unmatched");
  }

  if (calls.ambiguous > 0) {
    limitations.add("trace-call-ambiguous");
  }

  if (values.contradicted > 0) {
    limitations.add("trace-value-contradiction");
  }

  if (taint.dynamicOnly > 0) {
    limitations.add("trace-taint-unexplained");
  }

  return {
    schemaVersion: 1,
    engine: "cj-trace",
    bound: trace.bound === true,
    calls,
    values,
    taint,
    findings,
    complete:
      trace.complete === true &&
      calls.unmatched === 0 &&
      calls.ambiguous === 0 &&
      values.contradicted === 0 &&
      taint.dynamicOnly === 0,
    truncated: trace.truncated === true,
    limitations: [...limitations].sort(),
  };
}

/**
 * @param {object[]} traceCalls
 * @param {object | null} callgraph
 * @returns {object}
 */
function crossValidateCalls(traceCalls, callgraph) {
  const staticCalls = Array.isArray(callgraph?.calls) ? callgraph.calls : [];
  const byNode = new Map();
  const bySite = new Map();

  for (const call of staticCalls) {
    if (Number.isInteger(call.nodeId)) {
      byNode.set(call.nodeId, call);
    }

    const key = `${call.name ?? ""}|${call.loc?.start?.line ?? ""}`;
    const list = bySite.get(key) ?? [];
    list.push(call);
    bySite.set(key, list);
  }

  const observed = new Set();
  const findings = [];
  let matched = 0;
  let ambiguous = 0;
  let unmatched = 0;

  for (const call of traceCalls) {
    let match = Number.isInteger(call.nodeId)
      ? (byNode.get(call.nodeId) ?? null)
      : null;

    if (!match) {
      const key = `${call.name ?? ""}|${call.line ?? ""}`;
      const candidates = bySite.get(key) ?? [];

      if (candidates.length === 1) {
        match = candidates[0];
      } else if (candidates.length > 1) {
        ambiguous++;
        findings.push(
          finding(
            "trace/call-ambiguous",
            "warning",
            call.line,
            `trace call ${call.name ?? "?"} matches multiple static call sites`,
            { candidates: candidates.map((entry) => entry.id) }
          )
        );
        continue;
      }
    }

    if (!match) {
      unmatched++;
      findings.push(
        finding(
          "trace/call-unmatched",
          "warning",
          call.line,
          `trace call ${call.name ?? "?"} has no static call site`,
          { nodeId: call.nodeId ?? null }
        )
      );
      continue;
    }

    matched++;
    observed.add(match.id);
  }

  const unobserved = staticCalls.filter((call) => !observed.has(call.id));

  return {
    matched,
    ambiguous,
    unmatched,
    unobserved: unobserved.length,
    unobservedCalls: unobserved.slice(0, 100).map((call) => call.id),
    findings,
    complete: ambiguous === 0 && unmatched === 0,
  };
}

/**
 * @param {object[]} traceValues
 * @param {object | null} types
 * @returns {object}
 */
function crossValidateValues(traceValues, types) {
  const staticTypes = collectStaticTypes(types);
  const findings = [];
  let confirmed = 0;
  let refined = 0;
  let contradicted = 0;

  for (const value of traceValues) {
    const entry =
      staticTypes.get(value.bindingKey ?? "") ??
      staticTypes.get(value.name ?? "") ??
      null;

    if (!entry) {
      continue;
    }

    if (entry.types.includes("unknown") || entry.types.length === 0) {
      refined++;
      continue;
    }

    if (value.type && entry.types.includes(value.type)) {
      confirmed++;
      continue;
    }

    if (value.type && entry.types.length > 0) {
      contradicted++;
      findings.push(
        finding(
          "trace/value-contradiction",
          "warning",
          value.line,
          `runtime type ${value.type} contradicts static ${entry.types.join("|")}`,
          { name: value.name ?? null, bindingKey: value.bindingKey ?? null }
        )
      );
    }
  }

  return {
    confirmed,
    refined,
    contradicted,
    unmatched: Math.max(
      0,
      traceValues.length - confirmed - refined - contradicted
    ),
    findings,
    complete: contradicted === 0,
  };
}

/**
 * @param {object[]} traceTaint
 * @param {object[]} staticFindings
 * @returns {object}
 */
function crossValidateTaint(traceTaint, staticFindings) {
  const findings = [];
  const matchedStatic = new Set();
  let corroborated = 0;
  let dynamicOnly = 0;

  for (const event of traceTaint) {
    const match = staticFindings.find(
      (finding) =>
        (event.sink?.name && finding.sink?.name === event.sink.name) ||
        (event.sink?.line && finding.sink?.loc?.start?.line === event.sink.line)
    );

    if (match) {
      corroborated++;
      matchedStatic.add(match);
    } else {
      dynamicOnly++;
      findings.push(
        finding(
          "trace/taint-unexplained",
          "warning",
          event.sink?.line ?? null,
          `runtime taint event at ${event.sink?.name ?? "sink"} has no static finding`
        )
      );
    }
  }

  return {
    corroborated,
    dynamicOnly,
    unobservedStatic: staticFindings.length - matchedStatic.size,
    findings,
    complete: dynamicOnly === 0,
  };
}

/**
 * @param {object[] | unknown} entries
 * @param {(entry: object) => string} keyOf
 * @param {number} maxEvents
 * @param {Set<string>} limitations
 * @returns {{ entries: object[] }}
 */
function normalizeEntries(entries, keyOf, maxEvents, limitations) {
  const source = Array.isArray(entries) ? entries : [];
  const seen = new Set();
  const result = [];

  for (const entry of source) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const key = keyOf(entry);

    if (seen.has(key)) {
      continue;
    }

    if (result.length >= maxEvents) {
      limitations.add("trace-budget");
      break;
    }

    seen.add(key);
    result.push({ ...entry });
  }

  return { entries: result.sort(compareEntries) };
}

/**
 * @param {object} call
 * @returns {string}
 */
function callKey(call) {
  return `call|${call.nodeId ?? ""}|${call.name ?? ""}|${call.line ?? ""}`;
}

/**
 * @param {object} value
 * @returns {string}
 */
function valueKey(value) {
  return `value|${value.bindingKey ?? ""}|${value.name ?? ""}|${value.line ?? ""}|${value.type ?? ""}`;
}

/**
 * @param {object} taint
 * @returns {string}
 */
function taintKey(taint) {
  return `taint|${taint.sink?.name ?? ""}|${taint.sink?.line ?? ""}|${taint.source?.accessPath ?? ""}`;
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareEntries(left, right) {
  return (
    (left.line ?? 0) - (right.line ?? 0) ||
    (left.column ?? 0) - (right.column ?? 0) ||
    String(left.name ?? left.sink?.name ?? "").localeCompare(
      String(right.name ?? right.sink?.name ?? "")
    )
  );
}

/**
 * @param {object | null} types
 * @returns {Map<string, object>}
 */
function collectStaticTypes(types) {
  const map = new Map();
  const byName = new Map();
  const ambiguousNames = new Set();

  for (const fn of types?.functions ?? []) {
    for (const binding of fn.bindings ?? []) {
      const entry = { types: binding.types ?? [] };

      if (binding.key) {
        map.set(binding.key, entry);
      }

      if (!binding.name || ambiguousNames.has(binding.name)) {
        continue;
      }

      // 同名绑定出现在多个函数中时不能按名字匹配：trace 只带 name /
      // line，没有函数身份，名字回退会把 A 函数的值归到 B 函数的类型上。
      if (byName.has(binding.name) && byName.get(binding.name) !== entry) {
        ambiguousNames.add(binding.name);
        byName.delete(binding.name);

        continue;
      }

      byName.set(binding.name, entry);
    }
  }

  for (const [name, entry] of byName) {
    if (!map.has(name)) {
      map.set(name, entry);
    }
  }

  return map;
}

/**
 * @param {string} code
 * @param {"info" | "warning"} severity
 * @param {number | null} line
 * @param {string} message
 * @param {object} [extra]
 * @returns {object}
 */
function finding(code, severity, line, message, extra = {}) {
  return { code, severity, line, message, ...extra };
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareFindings(left, right) {
  return (
    (left.line ?? 0) - (right.line ?? 0) || left.code.localeCompare(right.code)
  );
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
