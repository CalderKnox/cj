import type { SourceLocation } from "@babel/types";

import type { ReferenceAccess, ReferenceDef } from "./references.js";

/** 数据流定义来源类别。 */
export type DefinitionKind =
  | "declaration"
  | "assignment"
  | "update"
  | "param"
  | "var-hoist"
  | "function-hoist"
  | "import"
  | "catch";

/** 归一化后的唯一定义点。 */
export interface DefinitionSite {
  readonly id: string;
  readonly nodeId: number;
  readonly bindingKey: string;
  readonly accessPath: string;
  readonly name: string;
  readonly defKind: string;
  readonly kind: DefinitionKind;
  readonly operator: string | null;
  readonly field: boolean;
  readonly loc: SourceLocation | null;
}

/** 定义到达的读取点。 */
export interface DefUseRecord {
  readonly nodeId: number;
  readonly kind: "read";
  readonly name: string;
  readonly bindingKey: string;
  readonly accessPath: string;
  readonly loc: SourceLocation | null;
}

/** 数据流层消费的引用索引投影。 */
export interface DataflowReferenceIndex {
  readonly entryDefs?: readonly ReferenceDef[];
  readonly defs?: readonly ReferenceDef[];
  readonly writes?: readonly ReferenceAccess[];
  readonly reads?: readonly ReferenceAccess[];
  readonly externalWrites?: readonly ReferenceAccess[];
  readonly table: object;
}
