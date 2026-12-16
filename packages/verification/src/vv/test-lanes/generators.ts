/** 生成器使用的确定性随机源。 */
type Random = () => number;

/**
 * 确定性随机程序生成器。
 *
 * 只生成自包含、无 IO、可在 node:vm 中运行的小程序；seed 固定时序列完全
 * 可复现。fuzz / property / statistical 三个 lane 共用。
 */

/** 创建 mulberry32 PRNG；相同 seed 产生相同序列。 */
export function mulberry32(seed: number) {
  let state = seed >>> 0;

  return function next() {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** 生成 `count` 个可复现的随机程序。 */
export function generatePrograms({
  count,
  seed,
  useLetEvery = 4,
}: {
  count: number;
  seed: number;
  useLetEvery?: number;
}) {
  const random = mulberry32(seed);
  const programs: string[] = [];

  for (let index = 0; index < count; index++) {
    programs.push(makeProgram(random, { useLet: index % useLetEvery === 0 }));
  }

  return programs;
}

/** 生成单个自包含程序。 */
export function makeProgram(random: Random, { useLet }: { useLet: boolean }) {
  const variables = ["a", "b", "c"];
  const body: string[] = [];

  if (useLet) {
    body.push(makeDeclaration(random, variables, "let"));
  } else {
    for (let index = 0; index < 3; index++) {
      body.push(makeDeclaration(random, variables, "var"));
    }
  }

  const statementCount = 2 + Math.floor(random() * 6);

  for (let index = 0; index < statementCount; index++) {
    body.push(makeAssignmentStatement(random, variables, index));

    if (!useLet && random() < 0.25) {
      body.push(makeDeclaration(random, variables, "var"));
    }
  }

  const reads = variables
    .map((variable) => `String(${variable})`)
    .join(' + "," + ');

  return `(function () {
    var log = [];
    ${body.join("\n    ")}
    return log.join("|") + "#" + ${reads};
  })()`;
}

function pick<T>(random: Random, values: readonly T[]) {
  const index = Math.floor(random() * values.length);
  const value = values[index];

  if (value === undefined) {
    throw new Error("pick() requires a non-empty values array");
  }

  return value;
}

function makeExpression(random: Random, variables: readonly string[]) {
  const kind = pick(random, ["literal", "literal", "read", "binary", "call"]);
  const literal = pick(random, ["0", "1", "2", '"x"', "true", "null"]);
  const variable = pick(random, variables);

  switch (kind) {
    case "read": {
      return variable;
    }

    case "binary": {
      return `${pick(random, variables)} + ${literal}`;
    }

    case "call": {
      return `String(${pick(random, variables)})`;
    }

    default: {
      return literal;
    }
  }
}

function makeAssignmentStatement(
  random: Random,
  variables: readonly string[],
  counter: number
) {
  const variable = pick(random, variables);
  const expression = makeExpression(random, variables);

  const templates: readonly ((
    variable: string,
    expression: string
  ) => string)[] = [
    (v, e) => `${v} = ${e};`,
    (v, e) => `${v} = ${e}, log.push(String(${v}));`,
    (v, e) => `log.push("s"), ${v} = ${e};`,
    (v, e) => `if (${pick(random, ["true", "false"])}) ${v} = ${e};`,
    (v, e) => `if (${pick(random, ["true", "false"])}) { ${v} = ${e}; }`,
    (v, e) => `{ ${v} = ${e}; }`,
    (v, e) =>
      `for (var i${counter} = 0; i${counter} < 2; i${counter}++) { ${v} = ${e}; }`,
    (v, e) => `function f${counter}() { ${v} = ${e}; } f${counter}();`,
    (v, e) => `try { ${v} = ${e}; } catch (error) {}`,
    (v, e) =>
      `switch (${pick(random, ["1", "2"])}) { case 1: ${v} = ${e}; break; default: log.push(String(${v})); }`,
  ];

  return pick(random, templates)(variable, expression);
}

function shuffle<T>(random: Random, values: readonly T[]) {
  const copy = [...values];

  for (let index = copy.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    const current = copy[index];
    const other = copy[swap];

    if (current !== undefined && other !== undefined) {
      copy[index] = other;
      copy[swap] = current;
    }
  }

  return copy;
}

function makeDeclaration(
  random: Random,
  variables: readonly string[],
  kind: "var" | "let"
) {
  const count = random() < 0.35 ? 2 : 1;
  const chosen = shuffle(random, variables).slice(0, count);
  const declarators = chosen.map((variable) => {
    if (random() < 0.5) {
      return variable;
    }

    const initializer =
      kind === "var"
        ? makeExpression(random, variables)
        : pick(random, ["0", "1", '"x"']);

    return `${variable} = ${initializer}`;
  });

  return `${kind} ${declarators.join(", ")};`;
}
