import type { Binding, BindingKind, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import type { CallNode } from "./call-shape.js";
import type { FunctionCFG } from "./cfg.js";
import type { BindingTable } from "./op-symbol.js";

/** Babel path shape carried by reference records after a node is present. */
export type ReferencePath = NodePath<t.Node>;

/** A definition record emitted by the shared reference front end. */
export interface ReferenceDef {
  readonly id: string;
  readonly nodeId: number;
  readonly defKind: string;
  readonly name: string;
  readonly bindingKey: string;
  readonly accessPath: string;
  readonly node: t.Node;
  readonly path: ReferencePath | null;
  readonly loc: t.SourceLocation | null;
}

/** A read or write record emitted by the shared reference front end. */
export interface ReferenceAccess {
  readonly nodeId: number;
  readonly kind: "read" | "write";
  readonly name: string;
  readonly bindingKey: string;
  readonly accessPath: string;
  readonly operator: string | null;
  readonly field: boolean;
  readonly node: t.Node;
  readonly path: ReferencePath | null;
  readonly loc: t.SourceLocation | null;
}

/** A call record emitted by the shared reference front end. */
export interface ReferenceCall {
  readonly nodeId: number;
  readonly name: string | null;
  readonly bindingKey: string | null;
  readonly accessPath: string | null;
  readonly argumentAccessPaths: (string | null)[];
  readonly node: CallNode;
  readonly path: NodePath<CallNode>;
  readonly loc: t.SourceLocation | null;
}

/** A tagged-template call-like record emitted by the reference front end. */
export interface TaggedTemplateReference {
  readonly nodeId: number;
  readonly tag: ReferencePath;
  readonly tagAccessPath: string | null;
  readonly tagName: string | null;
  readonly expressions: readonly ReferencePath[];
  readonly node: t.TaggedTemplateExpression;
  readonly path: NodePath<t.TaggedTemplateExpression>;
  readonly loc: t.SourceLocation | null;
}

/** Records attached to one CFG node. */
export interface ReferenceBucket {
  readonly nodeId: number;
  readonly defs: ReferenceDef[];
  readonly reads: ReferenceAccess[];
  readonly writes: ReferenceAccess[];
  readonly calls: ReferenceCall[];
  readonly taggedTemplates: TaggedTemplateReference[];
}

/** Stable binding metadata retained for diagnostics and graph projection. */
export interface BindingTableEntry {
  readonly key: string;
  readonly name: string;
  readonly kind: BindingKind | null;
  readonly binding: Binding;
}

/** Binding table returned by `createBindingTable()`. */
export interface ReferenceBindingTable extends BindingTable {
  readonly keyOf: (binding: Binding | null | undefined, name: string) => string;
  readonly describe: (key: string) => BindingTableEntry | null;
  readonly entries: Map<string, BindingTableEntry>;
}

/** Read-only reference index for one function CFG. */
export interface ReferenceIndex {
  readonly cfg: FunctionCFG;
  readonly table: ReferenceBindingTable;
  readonly defs: ReferenceDef[];
  readonly reads: ReferenceAccess[];
  readonly writes: ReferenceAccess[];
  readonly calls: ReferenceCall[];
  readonly taggedTemplates: TaggedTemplateReference[];
  readonly entryDefs: ReferenceDef[];
  readonly byNode: Map<number, ReferenceBucket>;
  readonly boundKeys: Set<string>;
  readonly externalReads: ReferenceAccess[];
  readonly externalWrites: ReferenceAccess[];
}

/** Internal mutable traversal context. */
export interface ReferenceContext {
  readonly cfg: FunctionCFG;
  readonly table: ReferenceBindingTable;
  readonly index: ReferenceIndex;
  currentNodeId: number;
  defCounter: number;
}

/** Input used by the definition collector. */
export interface ReferenceDefinitionInput {
  readonly nodeId: number;
  readonly defKind: string;
  readonly identifierPath: ReferencePath | null | undefined;
  readonly identifier: t.Identifier;
  readonly path: ReferencePath | null | undefined;
  readonly accessPath: string | null;
}

/** Callback invoked for each identifier in a binding pattern. */
export type PatternDefinitionVisitor = (
  identifierPath: ReferencePath,
  identifier: t.Identifier
) => void;

/** Keys captured by nested functions. */
export interface ClosureAccessKeys {
  readonly reads: Set<string>;
  readonly writes: Set<string>;
}
