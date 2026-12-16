/**
 * Class reconstruction 的稳定常量与观测面名称。
 *
 * 这些值同时用于裁决记录（`pass` / `check` / `code`）与静态守卫表；拆分
 * 模块后仍由 `class.js` 统一 re-export，保证公共导出不变。
 */

export const PASS = "classReconstruction";
export const KIND = "class";
export const PLUGIN_NAME = "class-reconstruction";

/** accept：从「构造函数 + 原型方法」恢复出的窄 class 形态。 */
export const ACCEPT_CHECK = "constructor-and-prototype-methods";

export const GUARD_TOP_LEVEL = "top-level";
export const GUARD_HOISTING = "hoisting";
export const GUARD_IMMUTABLE_BINDING = "immutable-binding";
export const GUARD_CLASS_SYNTAX = "class-syntax";
export const GUARD_FUNCTION_SIGNATURE = "function-shape";
export const GUARD_PROTOTYPE_IDENTITY = "prototype-identity";
export const GUARD_PROPERTY_DESCRIPTOR = "property-descriptor";
export const GUARD_SLOPPY_THIS = "sloppy-this";
export const GUARD_STRICT_MODE = "strict-mode";
export const GUARD_DYNAMIC_SCOPE = "dynamic-scope";
export const GUARD_CONSTRUCTOR_IDENTITY = "constructor-identity";
export const GUARD_GUARD = "guard";

export const CODE_PROGRAM_SCOPE = "program-scope";
export const CODE_BLOCK_SCOPE = "block-scope";
export const CODE_NOT_FIRST_STATEMENT = "not-first-statement";
export const CODE_DUPLICATE_DECLARATION = "duplicate-declaration";
export const CODE_NON_CONTIGUOUS_METHODS = "non-contiguous-methods";
export const CODE_BINDING_REASSIGNED = "binding-reassigned";
export const CODE_UNSUPPORTED_CONSTRUCTOR = "unsupported-constructor";
export const CODE_UNSUPPORTED_METHOD = "unsupported-method";
export const CODE_DYNAMIC_MEMBER = "dynamic-member";
export const CODE_COMPUTED_KEY = "computed-key";
export const CODE_NAMED_METHOD = "named-method";
export const CODE_RESERVED_METHOD = "reserved-method";
export const CODE_DUPLICATE_METHOD = "duplicate-method";
export const CODE_PARAMETERS = "unsupported-parameters";
export const CODE_CONSTRUCTOR_ESCAPE = "constructor-escape";
export const CODE_INSTANCEOF = "instanceof";
export const CODE_PROTOTYPE_ESCAPED = "prototype-escaped";
export const CODE_PROTOTYPE_REPLACED = "prototype-replaced";
export const CODE_STATIC_MEMBER = "static-member";
export const CODE_CALL_WITHOUT_NEW = "call-without-new";
export const CODE_CALL_APPLY_BIND = "call-apply-bind";
export const CODE_NAME_LENGTH = "name-length";
export const CODE_METHOD_ESCAPE = "method-escape";
export const CODE_ACCESSOR = "accessor";
export const CODE_DESCRIPTOR_OBSERVATION = "descriptor-observation";
export const CODE_DESCRIPTOR_WRITE = "descriptor-write";
export const CODE_ENUMERABLE_OBSERVATION = "enumerable-observation";
export const CODE_PROTOTYPE_REFLECTION = "prototype-reflection";
export const CODE_PRIVATE_FIELD = "private-field";
export const CODE_ARGUMENTS = "arguments";
export const CODE_RESERVED_IDENTIFIER = "reserved-identifier";
export const CODE_DUPLICATE_PARAMETERS = "duplicate-parameters";
export const CODE_NESTED_THIS = "nested-this";
export const CODE_UNDECLARED_ASSIGNMENT = "undeclared-assignment";
export const CODE_DELETE_IDENTIFIER = "delete-identifier";
export const CODE_DELETE_MEMBER = "delete-member";
export const CODE_NEW_TARGET = "new-target";
export const CODE_LEGACY_OCTAL = "legacy-octal";
export const CODE_BLOCK_FUNCTION = "block-function";
export const CODE_UNSUPPORTED_BODY = "unsupported-body";
export const CODE_WITH_STATEMENT = "with-statement";
export const CODE_EVAL = "eval";
export const CODE_GUARD_THREW = "guard-threw";
export const CODE_APPLY_FAILED = "apply-failed";

export const PROTOTYPE = "prototype";
export const NAME_LENGTH = new Set(["name", "length"]);
export const CALL_APPLY_BIND = new Set(["call", "apply", "bind"]);
export const PRIVATE_BINDINGS = new Set(["WeakMap", "WeakSet", "Symbol"]);

/** 在 sloppy 源码里可作标识符、在 strict / class body 里禁止的名字。 */
export const STRICT_RESERVED = new Set([
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
  "yield",
]);

export const FUNCTION_IDENTITY_MEMBERS = new Set([
  "toString",
  "caller",
  "callee",
]);

export const CONSTRUCTOR_RESERVED_MEMBERS = new Set([
  "arguments",
  "caller",
  "callee",
  "prototype",
]);

export const REFLECT_OBJECT = Object.freeze({
  getPrototypeOf: [GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION],
  setPrototypeOf: [GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION],
  getOwnPropertyDescriptor: [
    GUARD_PROPERTY_DESCRIPTOR,
    CODE_DESCRIPTOR_OBSERVATION,
  ],
  getOwnPropertyDescriptors: [
    GUARD_PROPERTY_DESCRIPTOR,
    CODE_DESCRIPTOR_OBSERVATION,
  ],
  getOwnPropertyNames: [GUARD_PROPERTY_DESCRIPTOR, CODE_DESCRIPTOR_OBSERVATION],
  defineProperty: [GUARD_PROPERTY_DESCRIPTOR, CODE_DESCRIPTOR_WRITE],
  defineProperties: [GUARD_PROPERTY_DESCRIPTOR, CODE_DESCRIPTOR_WRITE],
  create: [GUARD_CLASS_SYNTAX, CODE_PROTOTYPE_REPLACED],
});

export const REFLECT_MEMBERS = Object.freeze({
  getPrototypeOf: [GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION],
  setPrototypeOf: [GUARD_PROTOTYPE_IDENTITY, CODE_PROTOTYPE_REFLECTION],
  getOwnPropertyDescriptor: [
    GUARD_PROPERTY_DESCRIPTOR,
    CODE_DESCRIPTOR_OBSERVATION,
  ],
  ownKeys: [GUARD_PROPERTY_DESCRIPTOR, CODE_DESCRIPTOR_OBSERVATION],
  defineProperty: [GUARD_PROPERTY_DESCRIPTOR, CODE_DESCRIPTOR_WRITE],
});

/** 查找反射调用对应的拒绝原因。 */
export function mappedRefusal({
  object,
  property,
}: {
  object: string;
  property: string;
}) {
  if (object !== "Object" && object !== "Reflect") {
    return null;
  }

  const table = object === "Object" ? REFLECT_OBJECT : REFLECT_MEMBERS;
  const value: unknown = Reflect.get(table, property);

  const mapped: readonly [string, string] | null =
    Array.isArray(value) &&
    typeof value[0] === "string" &&
    typeof value[1] === "string"
      ? [value[0], value[1]]
      : null;

  return mapped;
}
