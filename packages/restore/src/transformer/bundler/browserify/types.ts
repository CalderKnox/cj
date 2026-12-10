import type * as t from "@babel/types";

/** Stable Browserify analyzer / emitter contracts shared across the pass. */

/** A single static `require` edge emitted by a Browserify factory. */
export interface BrowserifyRequireEdge {
  readonly to: string;
  readonly start: number | null;
  readonly end: number | null;
}

/** A require edge attributed to its owning module id. */
export interface BrowserifyEdge extends BrowserifyRequireEdge {
  readonly from: string;
}

/** A statically identified Browserify module factory. */
export interface BrowserifyModule {
  readonly id: string;
  readonly factoryNode: t.FunctionExpression;
  readonly start: number | null;
  readonly end: number | null;
}

/** Generated internal binding names for the unpacked bundle. */
export interface BrowserifyNames {
  readonly modulesName: string;
  readonly cacheName: string;
  readonly requireName: string;
  readonly moduleNames: readonly string[];
}

/** Binding names plus the flat list of all internal names. */
export interface InternalBindingNames extends BrowserifyNames {
  readonly all: readonly string[];
}

/** Read-only result of analyzing a Browserify bundle envelope. */
export interface BrowserifyAnalysis {
  readonly candidate: boolean;
  readonly ok: boolean;
  readonly reason: string | null;
  readonly check: string | null;
  readonly code: string | null;
  readonly modules: readonly BrowserifyModule[];
  readonly edges: readonly BrowserifyEdge[];
  readonly entry: string | null;
  readonly entryNode: t.Expression | null;
  readonly internalBindings: readonly string[];
  readonly callStart: number | null;
  readonly callEnd: number | null;
  readonly callPath: string | null;
  readonly callNodeType: string;
  readonly shimNode: t.Node | null;
  readonly modulesNode: t.ObjectExpression | null;
  readonly names: InternalBindingNames | null;
}
