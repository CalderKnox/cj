import { sha256, stableStringify } from "../../vv/harness/stable.js";
import { variantAt } from "./contract.js";
import type { CaseVariant } from "./contract.js";

/**
 * Class reconstruction 语料（P3-H）。
 *
 * 每个变体是一对 (original, obfuscated)：
 * - accept：`original` 是目标 class 形态，`obfuscated` 是等价的
 *   「构造函数 + 原型方法」ES5 形态；pass 必须恢复出可执行等价结果。
 * - refuse：`original === obfuscated`，即 pass 必须保持输入不变；`config`
 *   记录期望的 `reason` / `check` / `code`。
 *
 * 模块按 P3-C 契约导出 `id` / `kind` / `resolver` / `variants` / `generate`；
 * 额外的 `benchmark` 只声明建议指标，不在本任务里注册到 cases/index.js。
 */

const SUBSET = "cj-core-stmt-tested-v0";

export const CLASS_BENCHMARK = Object.freeze({
  metric: "classCanonicalExactRate",
  status: "open",
  note: "P3-H narrow class subset (constructor + prototype methods); not registered in rebuild yet.",
});

interface BuiltClassCase {
  original: string;
  obfuscated: string;
}

interface ClassVariant extends CaseVariant {
  readonly build: (seed?: number, index?: number) => BuiltClassCase;
}

export const CLASS_VARIANTS: readonly ClassVariant[] = Object.freeze([
  {
    name: "constructor-and-methods",
    verdict: "accept",
    reason: null,
    check: "constructor-and-prototype-methods",
    code: null,
    build() {
      return {
        original: `(function () {
  class Point {
    constructor(x, y) {
      this.x = x;
      this.y = y;
    }
    sum() {
      return this.x + this.y;
    }
    scaled(k) {
      return this.sum() * k;
    }
  }
  var p = new Point(2, 3);
  console.log(p.sum());
  console.log(p.scaled(4));
})();`,
        obfuscated: `(function () {
  function Point(x, y) {
    this.x = x;
    this.y = y;
  }
  Point.prototype.sum = function () {
    return this.x + this.y;
  };
  Point.prototype.scaled = function (k) {
    return this.sum() * k;
  };
  var p = new Point(2, 3);
  console.log(p.sum());
  console.log(p.scaled(4));
})();`,
      };
    },
  },
  {
    name: "constructor-single-method",
    verdict: "accept",
    reason: null,
    check: "constructor-and-prototype-methods",
    code: null,
    build() {
      return {
        original: `(function () {
  class Box {
    constructor(value) {
      this.value = value;
    }
    get() {
      return this.value;
    }
  }
  console.log(new Box(7).get());
})();`,
        obfuscated: `(function () {
  function Box(value) {
    this.value = value;
  }
  Box.prototype.get = function () {
    return this.value;
  };
  console.log(new Box(7).get());
})();`,
      };
    },
  },
  {
    name: "strict-constructor",
    verdict: "accept",
    reason: null,
    check: "constructor-and-prototype-methods",
    code: null,
    build() {
      return {
        original: `(function () {
  "use strict";
  class Counter {
    constructor() {
      this.n = 0;
    }
    next() {
      this.n += 1;
      return this.n;
    }
  }
  var c = new Counter();
  console.log(c.next());
  console.log(c.next());
})();`,
        obfuscated: `(function () {
  "use strict";
  function Counter() {
    this.n = 0;
  }
  Counter.prototype.next = function () {
    this.n += 1;
    return this.n;
  };
  var c = new Counter();
  console.log(c.next());
  console.log(c.next());
})();`,
      };
    },
  },
  {
    name: "refuse-program-scope",
    verdict: "refuse",
    reason: "program-scope",
    check: "top-level",
    code: "program-scope",
    build() {
      const source = `function GlobalPoint(x) {
  this.x = x;
}
GlobalPoint.prototype.get = function () {
  return this.x;
};
console.log(new GlobalPoint(1).get());`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-prototype-escape",
    verdict: "refuse",
    reason: "prototype-escaped",
    check: "prototype-identity",
    code: "prototype-escaped",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var proto = P.prototype;
  console.log(new P(1).get(), typeof proto);
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-descriptor-observation",
    verdict: "refuse",
    reason: "enumerable-observation",
    check: "property-descriptor",
    code: "enumerable-observation",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var keys = [];
  for (var key in new P(1)) {
    keys.push(key);
  }
  console.log(keys.join(","));
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-name-length",
    verdict: "refuse",
    reason: "name-length",
    check: "function-shape",
    code: "name-length",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function (y) {
    return this.x + y;
  };
  console.log(P.prototype.get.name);
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-call-without-new",
    verdict: "refuse",
    reason: "call-without-new",
    check: "sloppy-this",
    code: "call-without-new",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var p = P(1);
  console.log(p);
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-call-apply-bind",
    verdict: "refuse",
    reason: "call-apply-bind",
    check: "sloppy-this",
    code: "call-apply-bind",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var p = P.call(null, 1);
  console.log(p);
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-inheritance",
    verdict: "refuse",
    reason: "prototype-replaced",
    check: "class-syntax",
    code: "prototype-replaced",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype = Object.create(Object.prototype);
  P.prototype.get = function () {
    return this.x;
  };
  console.log(new P(1).get());
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-getter",
    verdict: "refuse",
    reason: "accessor",
    check: "property-descriptor",
    code: "accessor",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  Object.defineProperty(P.prototype, "double", {
    get: function () {
      return this.x * 2;
    },
  });
  console.log(new P(1).double);
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-static",
    verdict: "refuse",
    reason: "static-member",
    check: "class-syntax",
    code: "static-member",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  P.create = function () {
    return new P(0);
  };
  console.log(P.create().get());
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-private-field",
    verdict: "refuse",
    reason: "private-field",
    check: "class-syntax",
    code: "private-field",
    build() {
      const source = `(function () {
  function P(x) {
    var store = new WeakMap();
    store.set(this, x);
  }
  P.prototype.get = function () {
    return 1;
  };
  console.log(new P(1).get());
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-arguments",
    verdict: "refuse",
    reason: "arguments",
    check: "strict-mode",
    code: "arguments",
    build() {
      const source = `(function () {
  function P() {
    this.x = arguments.length;
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(new P(0).get());
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-mutable-binding",
    verdict: "refuse",
    reason: "binding-reassigned",
    check: "immutable-binding",
    code: "binding-reassigned",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  P = function (x) {
    this.x = x;
  };
  console.log(new P(1).get());
})();`;

      return { original: source, obfuscated: source };
    },
  },
  {
    name: "refuse-constructor-escape",
    verdict: "refuse",
    reason: "constructor-escape",
    check: "constructor-identity",
    code: "constructor-escape",
    build() {
      const source = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var C = P;
  console.log(new C(1).get());
})();`;

      return { original: source, obfuscated: source };
    },
  },
]);

function provenanceOf<T extends object>(
  original: string,
  obfuscated: string,
  config: T
) {
  return {
    originalHash: sha256(original),
    obfuscatedHash: sha256(obfuscated),
    configHash: sha256(stableStringify(config)),
  };
}

/**
 * 生成一个 class reconstruction case。
 *
 * @param {{ seed?: number, index?: number }} [options]
 * @returns {object}
 */
export function generateClassCase({
  seed = 1,
  index = 0,
}: {
  seed?: number;
  index?: number;
} = {}) {
  const variant = variantAt(CLASS_VARIANTS, index);
  const built = variant.build(seed, index);
  const config = {
    kind: "class",
    tier: "tested",
    seed,
    index,
    variant: variant.name,
    verdict: variant.verdict,
    expected: {
      reason: variant.reason,
      check: variant.check,
      code: variant.code,
    },
    resolver: "classReconstruction",
    obfuscations: [variant.name],
    subset: SUBSET,
  };

  return {
    id: `class-${variant.name}-${seed}-${index}`,
    kind: "class",
    variant: variant.name,
    verdict: variant.verdict,
    tier: "tested",
    env: {},
    original: built.original,
    obfuscated: built.obfuscated,
    config,
    provenance: provenanceOf(built.original, built.obfuscated, config),
  };
}

const CLASS_CASE_MODULE = Object.freeze({
  id: "class",
  kind: "class",
  resolver: "classReconstruction",
  variants: CLASS_VARIANTS,
  generate: generateClassCase,
  benchmark: CLASS_BENCHMARK,
});

export default CLASS_CASE_MODULE;
