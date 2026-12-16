import type * as t from "@babel/types";
import type { JsonSerializable } from "@cj/engine/hash.js";

/** 调用方声明的内部绑定增删权限。 */
export interface InternalBindingPermission {
  [key: string]: boolean;
  readonly added: boolean;
  readonly removed: boolean;
}

/** 内部绑定计划对象形态。 */
export interface InternalBindingPlan {
  readonly names?: readonly string[];
  readonly internal?: readonly string[];
  readonly added?: readonly string[];
  readonly removed?: readonly string[];
}

/** 内部绑定计划：名字数组或带方向的计划对象。 */
export type InternalBindings = readonly string[] | InternalBindingPlan;

/** 构建契约的选项。 */
export interface BuildContractOptions {
  readonly internalBindings?: InternalBindings;
}

/** 单个内部绑定的静态观测面（全部保守近似）。 */
export interface InternalBindingSafety {
  [key: string]: boolean;
  exported: boolean;
  dynamicRead: boolean;
  hostObserved: boolean;
}

/** 扩展路径附带的内部绑定事实。 */
export interface ContractInternalBindingFacts {
  [key: string]: JsonSerializable | undefined;
  readonly sourceType: t.Program["sourceType"];
  readonly kinds: Record<string, string[]>;
  readonly safety: Record<string, InternalBindingSafety>;
  readonly permissions: Record<string, InternalBindingPermission>;
}

/** import 说明符的规范化描述。 */
export interface ImportSpecifierDescription {
  [key: string]: string | null | undefined;
  kind: string;
  local: string;
  imported: string | null;
  importKind?: string;
}

/** 模块连接项的规范化描述（import / export）。 */
export type ModuleLinkageEntry =
  | {
      type: "import";
      source: string;
      importKind: string;
      specifiers: ImportSpecifierDescription[];
    }
  | {
      type: "export-named";
      source: string | null;
      exportKind: string;
      declaration: string[] | null;
      specifiers: {
        kind: string;
        local: string | null;
        exported: string | null;
        exportKind?: string;
      }[];
    }
  | {
      type: "export-default";
      declarationType: string;
      name: string | null;
    }
  | {
      type: "export-all";
      source: string;
      exported: string | null;
      exportKind?: string;
    };

/**
 * 结构契约快照。显式索引签名让它可以直接作为 `hashJson()` 的 JSON 输入，
 * 而不必在调用点做类型断言。
 */
export interface Contract {
  [key: string]: JsonSerializable | undefined;
  readonly directives: string[];
  readonly moduleLinkage: ModuleLinkageEntry[];
  readonly programBindings: string[];
  internalBindingFacts?: ContractInternalBindingFacts;
}

/** 契约拒绝详情。 */
export interface ContractFailure {
  readonly check: string;
  readonly code: string;
  readonly reason?: string;
  readonly message: string;
}

/** `checkContract()` 的结果。 */
export interface ContractCheck {
  readonly ok: boolean;
  readonly checks: Record<string, "pass" | "fail">;
  readonly failure: ContractFailure | null;
}

/** `checkInternalBindings()` 的结果。 */
export interface InternalBindingCheck {
  readonly ok: boolean;
  readonly checks: { readonly internalBindings: "pass" | "fail" };
  readonly failure: {
    readonly check: string;
    readonly code: string;
    readonly reason: string;
    readonly message: string;
  } | null;
}

/** 单个内部绑定守卫评估的结果。 */
export type InternalBindingEvaluation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly message: string };

/** 评估内部绑定事实时共享的上下文。 */
export interface InternalBindingContext {
  readonly inputNames: Set<string>;
  readonly outputNames: Set<string>;
  readonly inputFacts: ContractInternalBindingFacts | null;
  readonly outputFacts: ContractInternalBindingFacts | null;
  readonly inputKinds: Record<string, string[]>;
  readonly outputKinds: Record<string, string[]>;
  readonly inputSafety: Record<string, InternalBindingSafety>;
  readonly outputSafety: Record<string, InternalBindingSafety>;
  readonly outputAst: t.File;
}

/** `checkInternalBindings()` 第三参数的可能形态。 */
export type InternalBindingsPlanLike = InternalBindings | BuildContractOptions;
