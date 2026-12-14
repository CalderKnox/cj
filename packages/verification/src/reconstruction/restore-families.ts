import {
  generateAliasTableCase,
  generateFactoryTableCase,
  generateNestedTableCase,
  generateSliceTableCase,
  generateArrayMethodCase,
  generateJsonLiteralCase,
  generateNumericBuiltinCase,
  generateObjectGlobalCase,
  generateSplitStringCase,
  generateArrayProjectionCase,
  generateSequenceSplitCase,
} from "./generator.js";

/** 按报告顺序注册共享 restoreProgram 验证流程的语料。 */
export const RESTORE_FAMILIES = {
  aliasTable: {
    kind: "alias-table",
    variant: "alias-chain",
    generate: generateAliasTableCase,
    enabled: "includeAliasTable",
  },
  factoryTable: {
    kind: "factory-table",
    variant: "factory-return",
    generate: generateFactoryTableCase,
    enabled: "includeFactoryTable",
  },
  nestedTable: {
    kind: "nested-table",
    variant: "nested-chain",
    generate: generateNestedTableCase,
    enabled: "includeNestedTable",
  },
  sliceTable: {
    kind: "slice-table",
    variant: "slice-projection",
    generate: generateSliceTableCase,
    enabled: "includeSliceTable",
  },
  arrayMethodTable: {
    kind: "array-method-table",
    variant: "array-method-projection",
    generate: generateArrayMethodCase,
    enabled: "includeArrayMethodTable",
  },
  jsonLiteral: {
    kind: "json-literal",
    variant: "json-stringify",
    generate: generateJsonLiteralCase,
    enabled: "includeJsonLiteral",
  },
  numericBuiltin: {
    kind: "numeric-builtin",
    variant: "numeric-builtin-call",
    generate: generateNumericBuiltinCase,
    enabled: "includeNumericBuiltin",
  },
  objectGlobal: {
    kind: "object-global",
    variant: "object-global-projection",
    generate: generateObjectGlobalCase,
    enabled: "includeObjectGlobal",
  },
  splitString: {
    kind: "split-string",
    variant: "split-projection",
    generate: generateSplitStringCase,
    enabled: "includeSplitString",
  },
  arrayProjection: {
    kind: "array-projection",
    variant: "array-projection",
    generate: generateArrayProjectionCase,
    enabled: "includeArrayProjection",
  },
  sequenceSplit: {
    kind: "sequence-split",
    variant: "sequence-split",
    generate: generateSequenceSplitCase,
    enabled: "includeSequenceSplit",
  },
} as const;
