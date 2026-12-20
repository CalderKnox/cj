import type { IROp, IRRegion, IRSegment, ModuleIR } from "./ir-core.js";

/** op 级 CFG 边类别。 */
export type OpCFGEdgeKind = "next" | "true" | "false" | "back" | "case";

/** 单条 op 级 CFG 边。 */
export interface OpCFGEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: OpCFGEdgeKind;
}

/** op 级控制流图。 */
export interface OpCFG {
  readonly edges: OpCFGEdge[];
  readonly entry: string;
  readonly exit: string;
  readonly opByPoint: Map<string, IROp>;
  readonly succ: Map<string, OpCFGEdge[]>;
}

type AddEdge = (
  from: number | null | undefined,
  to: number | null | undefined,
  kind: OpCFGEdgeKind
) => void;

type ControlHandler = (
  op: IROp,
  targets: readonly number[],
  add: AddEdge
) => void;

/**
 * 从 CJIR v2 的 Region 结构派生 op 级控制流图。
 *
 * 程序点是 op 的入口（`n<id>`）；终止点是合成点 `exit`。
 * 边种类：next / true / false / back / case。
 *
 * @module insights/ir-cfg
 */

const CONTROL = new Set([
  "jsir.if_statement",
  "jsir.while_statement",
  "jsir.do_while_statement",
  "jsir.for_statement",
  "jsir.for_in_statement",
  "jsir.for_of_statement",
  "jsir.switch_statement",
  "jsir.try_statement",
  "jsir.logical_expression",
  "jsir.conditional_expression",
]);

const STOP = new Set([
  "jsir.return_statement",
  "jsir.throw_statement",
  "jsir.break_statement",
  "jsir.continue_statement",
]);

const LOOP = new Set([
  "jsir.while_statement",
  "jsir.do_while_statement",
  "jsir.for_statement",
  "jsir.for_in_statement",
  "jsir.for_of_statement",
]);

const FUNCTION_LIKE = new Set([
  "jsir.function_declaration",
  "jsir.function_expression",
  "jsir.arrow_function_expression",
  "jsir.object_method",
  "jsir.class_method",
  "jsir.class_private_method",
]);

const CLASS_ELEMENTS = new Set([
  "jsir.class_method",
  "jsir.class_private_method",
  "jsir.class_property",
  "jsir.class_private_property",
  "jsir.static_block",
]);

// 可在 try 块中隐式抛出的 op；简单赋值/声明另行判断以保留已知非抛出路径。
const MAY_THROW = new Set([
  "jsir.call_expression",
  "jsir.optional_call_expression",
  "jsir.new_expression",
  "jsir.tagged_template_expression",
  "jsir.await_expression",
  "jsir.yield_expression",
  "jsir.import_expression",
  "jsir.member_expression",
  "jsir.member_expression_ref",
  "jsir.optional_member_expression",
  "jsir.identifier",
  "jsir.update_expression",
  "jsir.unary_expression",
  "jsir.binary_expression",
  "jsir.template_literal",
  "jsir.spread_element",
  "jsir.object_pattern_ref",
  "jsir.array_pattern_ref",
  "jsir.rest_element_ref",
  "jsir.assignment_pattern_ref",
  "jsir.class_declaration",
  "jsir.class_expression",
  "jsir.for_in_statement",
  "jsir.for_of_statement",
  "jsir.coercion_boundary",
]);

const COMPUTED_KEY_OPS = new Set([
  "jsir.object_property",
  "jsir.object_property_ref",
  "jsir.object_method",
  "jsir.class_method",
  "jsir.class_private_method",
  "jsir.class_property",
]);

const simpleRef = (segment: IRSegment | undefined) => {
  if (!segment || typeof segment !== "object" || !("def" in segment)) {
    return false;
  }
  const def = Reflect.get(segment, "def");
  return (
    typeof def === "object" &&
    def !== null &&
    Reflect.get(def, "name") === "jsir.identifier_ref"
  );
};

const valueDef = (segment: IRSegment | undefined) => {
  if (!segment || typeof segment !== "object" || !("def" in segment)) {
    return null;
  }
  const def = Reflect.get(segment, "def");
  // SAFETY: IR value segments are produced with an IROp definition.
  return def && typeof def === "object" ? (def as IROp) : null;
};
/** for-in/of 左值段在块内的范围：右侧表达式之后、循环 op 之前。 */
function iterationLeft(op: IROp) {
  const l = valueDef(op.segments.left);
  const r = valueDef(op.segments.right);
  const b = op.block;
  if (!l || !r || !b || l.block !== b || r.block !== b) return null;
  const f = b.ops[r.index + 1];
  if (!f || f.index > l.index || op.index !== l.index + 1) return null;
  return { first: f, left: l, right: r };
}

const LOGICAL_ASSIGNMENT_OPS = new Set(["&&=", "||=", "??="]);

/** 逻辑赋值的左值、右值范围：跳过右值时要直达赋值之后的程序点。 */
function logicalAssignmentSite(op: IROp) {
  const operator = op.attributes.operator;
  if (op.name !== "jsir.assignment_expression") return null;
  if (typeof operator !== "string" || !LOGICAL_ASSIGNMENT_OPS.has(operator)) {
    return null;
  }
  const left = valueDef(op.segments.left);
  const right = valueDef(op.segments.right);
  const block = op.block;
  if (!left || !right || !block) return null;
  if (left.block !== block || right.block !== block) return null;
  if (op.index !== right.index + 1 || left.index + 1 > right.index) return null;
  const firstRight = block.ops[left.index + 1];
  return firstRight ? { assignment: op, firstRight, left, operator } : null;
}

type LogicalAssignmentSite = NonNullable<
  ReturnType<typeof logicalAssignmentSite>
>;

const mayThrowOp = (op: IROp) => {
  if (MAY_THROW.has(op.name)) return true;
  if (op.name === "jsir.assignment_expression") {
    const operator = op.attributes.operator;
    const logical =
      typeof operator === "string" && LOGICAL_ASSIGNMENT_OPS.has(operator);
    return !simpleRef(op.segments.left) || (operator !== "=" && !logical);
  }
  if (op.name === "jsir.variable_declarator") {
    return op.segments.id != null && !simpleRef(op.segments.id);
  }
  if (COMPUTED_KEY_OPS.has(op.name)) {
    return op.attributes.computed === true;
  }
  return false;
};

// 定义时求值的 Region：声明符、对象属性、解构默认值。
const RUNTIME_REGIONS = {
  "jsir.block_statement": ["directives", "body"],
  "jsir.static_block": ["body"],
  "jsir.switch_case": ["test", "consequent"],
  "jsir.variable_declaration": ["declarations"],
  "jsir.object_expression": ["properties"],
  "jsir.object_pattern_ref": ["properties"],
  "jsir.catch_clause": ["body"],
  "jsir.with_statement": ["body"],
  "jsir.labeled_statement": ["body"],
  "jsir.class_declaration": ["body"],
  "jsir.class_expression": ["body"],
  "jsir.export_named_declaration": ["declaration"],
  "jsir.export_default_declaration": ["declaration"],
} satisfies Readonly<Record<string, readonly string[]>>;

interface Ancestor {
  readonly op: IROp;
  readonly field: string;
}

type CompletionKind = "return" | "throw" | "break" | "continue";

interface CompletionPlan {
  readonly first: number[];
  readonly through: { readonly tryOp: IROp; readonly targets: number[] }[];
}

interface ClassOverride {
  readonly next: number | null;
  readonly body: IROp;
}

interface ClassBodyPlan {
  readonly firstEntry: number | null;
}

class OpCFGBuilder {
  private readonly module: ModuleIR;
  readonly edges: OpCFGEdge[] = [];
  readonly opByPoint = new Map<string, IROp>();
  private readonly edgeKeys = new Set<string>();
  readonly add: AddEdge = (from, to, kind) => {
    if (from == null || to == null) {
      return;
    }

    const key = `${from}:${to}:${kind}`;

    if (!this.edgeKeys.has(key)) {
      this.edgeKeys.add(key);
      this.edges.push({
        from: pointOf({ id: from }),
        to: pointOf({ id: to }),
        kind,
      });
    }
  };

  private readonly continuationCache = new Map<number, number[]>();
  private readonly completionCache = new Map<number, boolean>();
  private readonly ancestorCache = new Map<number, Ancestor[]>();
  private readonly finalizerPostTargets = new Map<number, Set<number>>();
  private readonly plans = new Map<number, CompletionPlan>();
  private readonly breakTargetIds = new Set<number>();
  private readonly continueTargetIds = new Set<number>();
  private readonly classPlans = new Map<number, ClassBodyPlan>();
  private readonly classOverrides = new Map<number, ClassOverride>();
  private readonly logicalAssignments = new Map<
    number,
    LogicalAssignmentSite
  >();

  private readonly ancestorsOf: (op: IROp) => Ancestor[] = (op) => {
    const cached = this.ancestorCache.get(op.id);

    if (cached) {
      return cached;
    }

    const result: Ancestor[] = [];
    const seen = new Set<number>([op.id]);
    let block = op.block;

    while (block) {
      const region = block.region;
      const parent = region?.parent;

      if (
        !region ||
        !parent ||
        seen.has(parent.id) ||
        FUNCTION_LIKE.has(parent.name)
      ) {
        break;
      }

      seen.add(parent.id);
      result.push({ op: parent, field: region.field });
      block = parent.block;
    }

    this.ancestorCache.set(op.id, result);

    return result;
  };

  private readonly loopContinueTargets: (op: IROp) => number[] = (op) =>
    op.name === "jsir.for_statement"
      ? [
          regionEntry(op.regions.update) ??
            regionEntry(op.regions.test) ??
            regionEntry(op.regions.body) ??
            op.id,
        ]
      : [regionEntry(op.regions.test) ?? op.id];

  private readonly continuationTargets: (op: IROp) => number[] = (op) => {
    const cached = this.continuationCache.get(op.id);

    if (cached) {
      return cached;
    }

    this.continuationCache.set(op.id, []);
    const override = this.classOverrides.get(op.id);

    if (override) {
      const overridden =
        override.next == null
          ? this.continuationTargets(override.body)
          : [override.next];

      this.continuationCache.set(op.id, overridden);

      return overridden;
    }

    const block = op.block;
    const next = block?.ops[op.index + 1];
    let result: number[] = [];

    if (next) {
      result = [runtimeEntryId(next)];
    } else {
      const region = block?.region;
      const parent = region?.parent;

      if (region && parent && !FUNCTION_LIKE.has(parent.name)) {
        result = this.fieldContinuationTargets(parent, region.field);
      }
    }

    this.continuationCache.set(op.id, result);

    return result;
  };

  private readonly fieldContinuationTargets: (
    parent: IROp,
    field: string
  ) => number[] = (parent, field) => {
    switch (parent.name) {
      case "jsir.try_statement": {
        if (field === "finalizer") {
          return this.finalizerContinuation(parent);
        }

        if (field !== "block" && field !== "handler") {
          return [];
        }

        const finalizer = parent.regions.finalizer;
        const entry = finalizer ? regionEntry(finalizer) : null;

        return entry == null ? this.continuationTargets(parent) : [entry];
      }

      case "jsir.if_statement":
      case "jsir.conditional_expression":
      case "jsir.logical_expression": {
        return this.continuationTargets(parent);
      }

      case "jsir.while_statement":
      case "jsir.do_while_statement": {
        return field === "body" ? this.loopContinueTargets(parent) : [];
      }

      case "jsir.for_statement": {
        if (field === "test") return [];
        if (field === "init") {
          return [
            regionEntry(parent.regions.test) ??
              regionEntry(parent.regions.body) ??
              parent.id,
          ];
        }
        if (field === "body") {
          return [
            regionEntry(parent.regions.update) ??
              regionEntry(parent.regions.test) ??
              regionEntry(parent.regions.body) ??
              parent.id,
          ];
        }
        return field === "update"
          ? [
              regionEntry(parent.regions.test) ??
                regionEntry(parent.regions.body) ??
                parent.id,
            ]
          : [];
      }

      case "jsir.for_in_statement":
      case "jsir.for_of_statement": {
        if (field === "left") {
          return [regionEntry(parent.regions.body) ?? parent.id];
        }
        return field === "body" ? [parent.id] : [];
      }

      case "jsir.switch_statement": {
        return field === "cases" ? this.continuationTargets(parent) : [];
      }

      default: {
        const runtime = runtimeFields(parent.name);
        const index = runtime.indexOf(field);

        if (index < 0) {
          return this.continuationTargets(parent);
        }

        for (const nextField of runtime.slice(index + 1)) {
          const entry = regionEntry(parent.regions[nextField]);

          if (entry != null) {
            return [entry];
          }
        }

        return [parent.id];
      }
    }
  };

  private readonly regionMayCompleteNormally: (
    region: IRRegion | undefined
  ) => boolean = (region) =>
    (region?.block?.ops ?? []).every(this.opMayCompleteNormally);

  private readonly controlMayCompleteNormally = (op: IROp) => {
    switch (op.name) {
      case "jsir.if_statement": {
        return (
          this.regionMayCompleteNormally(op.regions.consequent) ||
          (op.regions.alternate
            ? this.regionMayCompleteNormally(op.regions.alternate)
            : true)
        );
      }

      case "jsir.do_while_statement": {
        return (
          this.regionMayCompleteNormally(op.regions.body) ||
          this.breakTargetIds.has(op.id) ||
          this.continueTargetIds.has(op.id)
        );
      }

      case "jsir.try_statement": {
        const normal =
          this.regionMayCompleteNormally(op.regions.block) ||
          (op.regions.handler
            ? this.regionMayCompleteNormally(op.regions.handler)
            : false);

        return (
          normal &&
          (op.regions.finalizer
            ? this.regionMayCompleteNormally(op.regions.finalizer)
            : true)
        );
      }

      default: {
        return true;
      }
    }
  };

  private readonly opMayCompleteNormally: (op: IROp) => boolean = (op) => {
    const cached = this.completionCache.get(op.id);

    if (cached !== undefined) {
      return cached;
    }

    this.completionCache.set(op.id, true);
    let result = true;

    if (STOP.has(op.name)) {
      result = false;
    } else if (op.name === "jsir.labeled_statement") {
      result =
        this.regionMayCompleteNormally(op.regions.body) ||
        this.breakTargetIds.has(op.id);
    } else if (op.name === "jsir.class_body") {
      result = this.classBodyMayCompleteNormally(op);
    } else if (CONTROL.has(op.name)) {
      result = this.controlMayCompleteNormally(op);
    } else {
      result = runtimeFields(op.name).every((field) =>
        this.regionMayCompleteNormally(op.regions[field])
      );
    }

    this.completionCache.set(op.id, result);

    return result;
  };

  private readonly labelNameOf = (op: IROp) => {
    const segment = op.segments.label;

    if (!segment || typeof segment !== "object" || !("def" in segment)) {
      return null;
    }

    const attributes = Reflect.get(Reflect.get(segment, "def"), "attributes");

    if (typeof attributes !== "object" || attributes === null) {
      return null;
    }

    const name = Reflect.get(attributes, "name");

    return typeof name === "string" ? name : null;
  };

  private readonly classBodyMayCompleteNormally = (bodyOp: IROp) => {
    let keyOps: IROp[] = [];

    for (const op of bodyOp.regions.body?.block?.ops ?? []) {
      if (!CLASS_ELEMENTS.has(op.name)) {
        keyOps.push(op);

        continue;
      }

      const computed = op.attributes.computed === true;

      if (
        computed &&
        keyOps.some((keyOp) => !this.opMayCompleteNormally(keyOp))
      ) {
        return false;
      }

      keyOps = [];

      if (
        op.name === "jsir.static_block" &&
        !this.regionMayCompleteNormally(op.regions.body)
      ) {
        return false;
      }

      if (
        (op.name === "jsir.class_property" ||
          op.name === "jsir.class_private_property") &&
        op.attributes.static === true &&
        op.regions.value != null &&
        !this.regionMayCompleteNormally(op.regions.value)
      ) {
        return false;
      }
    }

    return true;
  };

  private readonly labeledLoop: (labeled: IROp) => IROp | null = (labeled) => {
    for (const op of labeled.regions.body?.block?.ops ?? []) {
      if (LOOP.has(op.name)) {
        return op;
      }

      if (op.name === "jsir.labeled_statement") {
        const nested = this.labeledLoop(op);

        if (nested) {
          return nested;
        }
      }
    }

    return null;
  };

  private readonly jumpTarget = (op: IROp, kind: "break" | "continue") => {
    const label = this.labelNameOf(op);
    const ancestors = this.ancestorsOf(op);

    if (label != null) {
      const labeled = ancestors.find(
        (ancestor) =>
          ancestor.op.name === "jsir.labeled_statement" &&
          this.labelNameOf(ancestor.op) === label
      )?.op;

      return labeled
        ? kind === "break"
          ? labeled
          : this.labeledLoop(labeled)
        : null;
    }

    const matching = (name: string) =>
      kind === "continue"
        ? LOOP.has(name)
        : LOOP.has(name) || name === "jsir.switch_statement";

    return ancestors.find((ancestor) => matching(ancestor.op.name))?.op ?? null;
  };

  private readonly chainPlan: (
    finalizers: readonly IROp[],
    targets: readonly number[]
  ) => CompletionPlan = (finalizers, targets) => {
    const chain = finalizers
      .map((tryOp) => {
        const finalizer = tryOp.regions.finalizer;
        const entry = finalizer ? regionEntry(finalizer) : null;

        return entry == null ? null : { tryOp, entry };
      })
      .filter((item): item is { tryOp: IROp; entry: number } => item != null);

    if (chain.length === 0) {
      // 空 finalizer 是 no-op：完成去向直接是最终目标，不能被丢弃。
      return { first: [...targets], through: [] };
    }

    const through: { tryOp: IROp; targets: number[] }[] = [];

    for (let index = 0; index < chain.length; index++) {
      const item = chain[index];

      if (!item) {
        continue;
      }

      const next = chain[index + 1];

      through.push({
        tryOp: item.tryOp,
        targets: next ? [next.entry] : [...targets],
      });
    }

    const [head] = chain;

    return { first: head ? [head.entry] : [], through };
  };

  private readonly completionPlan = (op: IROp, kind: CompletionKind) => {
    const finalizers: IROp[] = [];
    const ancestors = this.ancestorsOf(op);
    const canEnterFinalizer = (ancestor: Ancestor) =>
      ancestor.op.name === "jsir.try_statement" &&
      ancestor.field !== "finalizer" &&
      Boolean(ancestor.op.regions.finalizer);

    if (kind === "throw") {
      for (const ancestor of ancestors) {
        const tryOp = ancestor.op;

        if (
          tryOp.name !== "jsir.try_statement" ||
          ancestor.field === "finalizer"
        ) {
          continue;
        }

        if (ancestor.field === "block" && tryOp.regions.handler) {
          const entry = regionEntry(tryOp.regions.handler);

          return this.chainPlan(
            finalizers,
            entry == null ? this.continuationTargets(tryOp) : [entry]
          );
        }

        if (tryOp.regions.finalizer) {
          finalizers.push(tryOp);
        }
      }

      return this.chainPlan(finalizers, []);
    }

    if (kind === "return") {
      for (const ancestor of ancestors) {
        if (canEnterFinalizer(ancestor) && ancestor.op.regions.finalizer) {
          finalizers.push(ancestor.op);
        }
      }

      return this.chainPlan(finalizers, []);
    }

    const target = this.jumpTarget(op, kind);

    if (!target) {
      return { first: [], through: [] };
    }

    for (const ancestor of ancestors) {
      if (ancestor.op.id === target.id) {
        break;
      }

      if (canEnterFinalizer(ancestor)) {
        finalizers.push(ancestor.op);
      }
    }

    return this.chainPlan(
      finalizers,
      kind === "continue" && LOOP.has(target.name)
        ? this.loopContinueTargets(target)
        : this.continuationTargets(target)
    );
  };

  private readonly finalizerContinuation = (tryOp: IROp) => {
    if (!tryOp.regions.finalizer) {
      return [];
    }

    const targets = new Set<number>(
      this.finalizerPostTargets.get(tryOp.id) ?? []
    );
    const normal =
      this.regionMayCompleteNormally(tryOp.regions.block) ||
      (tryOp.regions.handler
        ? this.regionMayCompleteNormally(tryOp.regions.handler)
        : false);

    if (normal) {
      for (const target of this.continuationTargets(tryOp)) {
        targets.add(target);
      }
    }

    return [...targets];
  };

  private readonly scanCompletions = () => {
    this.plans.clear();
    this.finalizerPostTargets.clear();
    this.breakTargetIds.clear();
    this.continueTargetIds.clear();

    for (const op of this.module.ops) {
      if (op.name === "jsir.break_statement") {
        const target = this.jumpTarget(op, "break");

        if (target) {
          this.breakTargetIds.add(target.id);
        }
      } else if (op.name === "jsir.continue_statement") {
        const target = this.jumpTarget(op, "continue");

        if (target) {
          this.continueTargetIds.add(target.id);
        }
      }
    }

    for (const op of this.module.ops) {
      const kind: CompletionKind | null =
        op.name === "jsir.return_statement"
          ? "return"
          : op.name === "jsir.throw_statement" || mayThrowOp(op)
            ? "throw"
            : op.name === "jsir.break_statement"
              ? "break"
              : op.name === "jsir.continue_statement"
                ? "continue"
                : null;

      if (!kind) {
        continue;
      }

      const plan = this.completionPlan(op, kind);

      this.plans.set(op.id, plan);

      for (const entry of plan.through) {
        const bucket =
          this.finalizerPostTargets.get(entry.tryOp.id) ?? new Set();

        for (const target of entry.targets) {
          bucket.add(target);
        }

        this.finalizerPostTargets.set(entry.tryOp.id, bucket);
      }
    }
  };

  private readonly finalizerSignature = () => {
    const entries: string[] = [];

    for (const [id, targets] of this.finalizerPostTargets) {
      entries.push(`${id}:${[...targets].sort((a, b) => a - b).join(",")}`);
    }

    return entries.sort().join(";");
  };

  private readonly buildClassPlans = () => {
    for (const bodyOp of this.module.ops) {
      if (bodyOp.name !== "jsir.class_body") {
        continue;
      }
      const ops = bodyOp.regions.body?.block?.ops ?? [];
      const keys: { entry: number; exit: number }[] = [];
      const statics: { entry: number; exit: number }[] = [];
      const keyPhase = new Set<number>();
      let keyOps: IROp[] = [];

      const setNoNext = (op: IROp) => {
        this.classOverrides.set(op.id, { next: null, body: bodyOp });
      };

      for (const op of ops) {
        if (!CLASS_ELEMENTS.has(op.name)) {
          keyOps.push(op);

          continue;
        }

        const computed = op.attributes.computed === true;

        if (computed && keyOps.length > 0) {
          const first = keyOps[0];

          if (first) {
            // 计算键表达式求值后再执行元素 op 完成 ToPropertyKey 边界。
            keys.push({ entry: runtimeEntryId(first), exit: op.id });
            keyPhase.add(op.id);
          }
        } else {
          for (const keyOp of keyOps) {
            setNoNext(keyOp);
          }
        }

        keyOps = [];

        if (op.name === "jsir.static_block") {
          const entry = regionEntry(op.regions.body);

          if (entry == null) {
            if (!keyPhase.has(op.id)) {
              setNoNext(op);
            }
          } else {
            statics.push({ entry, exit: op.id });
          }

          continue;
        }

        if (
          (op.name === "jsir.class_property" ||
            op.name === "jsir.class_private_property") &&
          op.attributes.static === true
        ) {
          const entry = regionEntry(op.regions.value);

          if (entry == null) {
            if (!keyPhase.has(op.id)) {
              setNoNext(op);
            }
          } else {
            // 值与键的阶段解耦：静态值出口独立于计算键强制转换 op。
            statics.push({
              entry,
              exit: regionExit(op.regions.value) ?? op.id,
            });
          }

          continue;
        }

        if (!keyPhase.has(op.id)) {
          setNoNext(op);
        }
      }

      for (const keyOp of keyOps) {
        setNoNext(keyOp);
      }

      const units = [...keys, ...statics];

      this.classPlans.set(bodyOp.id, {
        firstEntry: units[0]?.entry ?? null,
      });

      for (let index = 0; index < units.length; index++) {
        const unit = units[index];

        if (!unit) {
          continue;
        }

        const next = units[index + 1]?.entry ?? null;

        this.classOverrides.set(unit.exit, {
          next,
          body: bodyOp,
        });
      }
    }
  };

  private readonly buildIterationOverrides = () => {
    for (const op of this.module.ops) {
      if (!LOOP.has(op.name)) continue;
      const left = iterationLeft(op);
      if (!left) continue;
      this.classOverrides.set(left.right.id, { next: op.id, body: op });
      this.classOverrides.set(left.left.id, {
        next: regionEntry(op.regions.body) ?? op.id,
        body: op,
      });
    }
  };

  private readonly addClassBodyEdges = (op: IROp) => {
    const targets = this.continuationTargets(op);
    const entry = this.classPlans.get(op.id)?.firstEntry ?? null;

    if (entry == null) {
      addAll(op.id, targets, "next", this.add);

      return;
    }

    this.add(op.id, entry, "next");
  };

  run() {
    // 先求最终块的完成去向，再生成边；固定点处理 finally 内嵌套跳转。
    const maxRounds = Math.max(2, this.module.ops.length + 1);
    let previous = "";

    for (let round = 0; round < maxRounds; round++) {
      this.continuationCache.clear();
      this.scanCompletions();
      const signature = this.finalizerSignature();

      if (signature === previous) {
        break;
      }

      previous = signature;
    }

    this.continuationCache.clear();
    this.scanCompletions();

    const continuationKind = (op: IROp) => {
      const block = op.block;
      const region = block?.region;
      const parent = region?.parent;

      if (!block || block.ops[op.index + 1] || !parent) {
        return "next";
      }

      if (parent.name === "jsir.for_statement" && region?.field === "update") {
        return "back";
      }

      return region?.field === "body" &&
        LOOP.has(parent.name) &&
        parent.name !== "jsir.do_while_statement"
        ? "back"
        : "next";
    };

    for (const op of this.module.ops) {
      const throwTargets = this.plans.get(op.id)?.first ?? [];

      if (op.name === "jsir.class_body") {
        this.addClassBodyEdges(op);
        continue;
      }

      if (CONTROL.has(op.name)) {
        addControlEdges(op, this.continuationTargets(op), this.add);
        addAll(op.id, throwTargets, "next", this.add);
        continue;
      }

      if (STOP.has(op.name)) {
        addAll(op.id, throwTargets, "next", this.add);
        continue;
      }

      const site = this.logicalAssignments.get(op.id);
      if (site) {
        const takeKind = site.operator === "&&=" ? "true" : "false";
        const skipKind = takeKind === "true" ? "false" : "true";
        this.add(op.id, runtimeEntryId(site.firstRight), takeKind);
        const skip = this.continuationTargets(site.assignment);
        addAll(op.id, skip, skipKind, this.add);
        if (mayThrowOp(op)) addAll(op.id, throwTargets, "next", this.add);
        continue;
      }

      for (const target of this.continuationTargets(op)) {
        this.add(op.id, target, continuationKind(op));
      }

      if (mayThrowOp(op)) {
        addAll(op.id, throwTargets, "next", this.add);
      }
    }

    const succ = new Map<string, OpCFGEdge[]>();

    for (const edge of this.edges) {
      succ.set(edge.from, [...(succ.get(edge.from) ?? []), edge]);
    }

    const entry = rootEntry(this.module, this.add);

    return {
      edges: this.edges,
      entry,
      exit: "exit",
      opByPoint: this.opByPoint,
      succ,
    };
  }

  constructor(module: ModuleIR) {
    this.module = module;

    for (const block of module.blocks) {
      for (const op of block.ops) {
        this.opByPoint.set(pointOf(op), op);
      }
    }

    this.buildClassPlans();
    this.buildIterationOverrides();

    for (const op of module.ops) {
      const site = logicalAssignmentSite(op);
      if (site) this.logicalAssignments.set(site.left.id, site);
    }
  }
}

/**
 * 构建 op 级 CFG。
 *
 */
export function buildOpCFG(module: ModuleIR) {
  return new OpCFGBuilder(module).run();
}

/**
 * Region 的执行入口；穿透 BlockStatement 等定义时 Region。
 *
 */
export const regionEntry: (region: IRRegion | undefined) => number | null = (
  region
) => {
  const first = region?.block?.ops[0];

  return first ? runtimeEntryId(first) : null;
};

/**
 * Region 的执行出口。
 *
 */
export const regionExit: (region: IRRegion | undefined) => number | null = (
  region
) => {
  const ops = region?.block?.ops ?? [];
  const last = ops.at(-1);

  return last ? runtimeExitId(last) : null;
};

/**
 * 添加控制 op 的分支边。
 *
 */
function addControlEdges(op: IROp, targets: readonly number[], add: AddEdge) {
  const handler = handlerFor(op.name);
  if (handler) handler(op, targets, add);
}

function runtimeFields(name: string) {
  const fields = Reflect.get(RUNTIME_REGIONS, name);
  return Array.isArray(fields) ? fields : [];
}

function handlerFor(name: string) {
  // SAFETY: HANDLERS is a string-keyed table of uniformly typed control handlers.
  return Reflect.get(HANDLERS, name) as ControlHandler | undefined;
}

const runtimeEntryId: (op: IROp) => number = (op) => {
  for (const field of runtimeFields(op.name)) {
    const entry = regionEntry(op.regions[field]);
    if (entry != null) return entry;
  }
  return op.id;
};

const runtimeExitId: (op: IROp) => number = (op) => {
  const fields = runtimeFields(op.name);
  for (let index = fields.length - 1; index >= 0; index--) {
    const field = fields[index];
    const exit = field ? regionExit(op.regions[field]) : null;
    if (exit != null) return exit;
  }
  return op.id;
};

function addAll(
  from: number,
  targets: readonly number[],
  kind: OpCFGEdgeKind,
  add: AddEdge
) {
  for (const target of targets) add(from, target, kind);
}

function addBranch(
  from: number,
  region: IRRegion | undefined,
  targets: readonly number[],
  kind: OpCFGEdgeKind,
  add: AddEdge
) {
  const entry = regionEntry(region);
  if (entry == null) addAll(from, targets, kind, add);
  else add(from, entry, kind);
}

function addLogicalTargets(
  from: number,
  region: IRRegion | undefined,
  targets: readonly number[],
  kinds: readonly [OpCFGEdgeKind, OpCFGEdgeKind],
  add: AddEdge
) {
  addBranch(from, region, targets, kinds[0], add);
  addAll(from, targets, kinds[1], add);
}

const branchContinuation = (
  op: IROp,
  targets: readonly number[],
  add: AddEdge
) => {
  addBranch(op.id, op.regions.consequent, targets, "true", add);
  addBranch(op.id, op.regions.alternate, targets, "false", add);
};

const HANDLERS = {
  "jsir.if_statement": branchContinuation,
  "jsir.while_statement": (op, targets, add) => {
    const test = op.regions.test;
    const testEntry = regionEntry(test);
    const testExit = regionExit(test);
    if (testEntry != null) add(op.id, testEntry, "next");
    if (testExit != null) {
      add(testExit, regionEntry(op.regions.body) ?? testEntry ?? op.id, "true");
      addAll(testExit, targets, "false", add);
    }
  },
  "jsir.do_while_statement": (op, targets, add) => {
    const test = op.regions.test;
    const testEntry = regionEntry(test);
    const testExit = regionExit(test);
    add(op.id, regionEntry(op.regions.body) ?? testEntry, "next");
    if (testExit != null) {
      add(testExit, regionEntry(op.regions.body) ?? testEntry ?? op.id, "true");
      addAll(testExit, targets, "false", add);
    }
  },
  "jsir.for_statement": (op, targets, add) => {
    const test = op.regions.test;
    const testEntry = regionEntry(test);
    const bodyEntry = regionEntry(op.regions.body);
    const updateEntry = regionEntry(op.regions.update);
    add(
      op.id,
      regionEntry(op.regions.init) ?? testEntry ?? bodyEntry ?? updateEntry,
      "next"
    );
    if (!test) return;
    const testExit = regionExit(test);
    if (testExit != null) {
      add(testExit, bodyEntry ?? updateEntry ?? testEntry ?? op.id, "true");
      addAll(testExit, targets, "false", add);
    }
  },
  "jsir.for_in_statement": forEachHandler,
  "jsir.for_of_statement": forEachHandler,
  "jsir.switch_statement": (op, targets, add) => {
    for (const caseOp of op.regions.cases?.block?.ops ?? []) {
      if (caseOp.name === "jsir.switch_case") {
        add(op.id, runtimeEntryId(caseOp), "case");
      }
    }
    addAll(op.id, targets, "next", add);
  },
  "jsir.try_statement": (op, _targets, add) => {
    const entry = regionEntry(op.regions.block);
    if (entry != null) add(op.id, entry, "next");
  },
  "jsir.logical_expression": (op, targets, add) => {
    const operator = operatorOf(op);
    const kinds: readonly [OpCFGEdgeKind, OpCFGEdgeKind] =
      operator === "&&"
        ? ["true", "false"]
        : operator === "||" || operator === "??"
          ? ["false", "true"]
          : ["next", "next"];

    addLogicalTargets(op.id, op.regions.right, targets, kinds, add);
  },
  "jsir.conditional_expression": branchContinuation,
} satisfies Readonly<Record<string, ControlHandler>>;

/**
 * for-in / for-of：左侧声明或引用后进入循环体，体尾回边。
 *
 */
function forEachHandler(op: IROp, targets: readonly number[], add: AddEdge) {
  const left = iterationLeft(op);
  const entry =
    (left ? runtimeEntryId(left.first) : null) ??
    regionEntry(op.regions.left) ??
    regionEntry(op.regions.body);
  if (entry != null) add(op.id, entry, "next");
  addAll(op.id, targets, "next", add);
}

function operatorOf(op: IROp) {
  const operator = op.attributes.operator;
  return typeof operator === "string" ? operator : "";
}

/**
 * 根入口：先 directive Region，再 body Region。
 *
 */
function rootEntry(module: ModuleIR, add: AddEdge) {
  const root = module.root;
  if (!root) return "exit";
  const directives = root.regions.directives;
  const body = root.regions.body;
  const bodyFirst = body?.block?.ops[0];
  const bodyEntry = bodyFirst ? runtimeEntryId(bodyFirst) : null;
  if (directives && body) add(regionExit(directives), bodyEntry, "next");
  const first = (directives ? regionEntry(directives) : null) ?? bodyEntry;
  return first == null ? "exit" : pointOf({ id: first });
}

/**
 * 计算程序点名称。
 *
 */
export function pointOf(op: Pick<IROp, "id">) {
  return `n${op.id}`;
}
