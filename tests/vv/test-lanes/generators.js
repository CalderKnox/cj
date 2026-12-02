/**
 * 确定性随机程序生成器。
 *
 * 只生成自包含、无 IO、可在 node:vm 中运行的小程序；seed 固定时序列完全
 * 可复现。fuzz / property / statistical 三个 lane 共用。
 */
export function mulberry32(seed) {
  let state = seed >>> 0;

  return function next() {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function generatePrograms({ count, seed, useLetEvery = 4 }) {
  const random = mulberry32(seed);
  const programs = [];

  for (let index = 0; index < count; index++) {
    programs.push(makeProgram(random, { useLet: index % useLetEvery === 0 }));
  }

  return programs;
}

export function makeProgram(random, { useLet }) {
  const variables = ["a", "b", "c"];
  const body = [];

  if (useLet) {
    body.push(makeLetDeclaration(random, variables));
  } else {
    for (let index = 0; index < 3; index++) {
      body.push(makeVarDeclaration(random, variables));
    }
  }

  const statementCount = 2 + Math.floor(random() * 6);

  for (let index = 0; index < statementCount; index++) {
    body.push(makeAssignmentStatement(random, variables, index));

    if (!useLet && random() < 0.25) {
      body.push(makeVarDeclaration(random, variables));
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

function pick(random, values) {
  return values[Math.floor(random() * values.length)];
}

function makeExpression(random, variables) {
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

function makeAssignmentStatement(random, variables, counter) {
  const variable = pick(random, variables);
  const expression = makeExpression(random, variables);

  const templates = [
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

function makeVarDeclaration(random, variables) {
  const count = random() < 0.35 ? 2 : 1;
  const chosen = [...variables].sort(() => random() - 0.5).slice(0, count);

  const declarators = chosen.map((variable) =>
    random() < 0.5
      ? variable
      : `${variable} = ${makeExpression(random, variables)}`
  );

  return `var ${declarators.join(", ")};`;
}

function makeLetDeclaration(random, variables) {
  const count = random() < 0.35 ? 2 : 1;
  const chosen = [...variables].sort(() => random() - 0.5).slice(0, count);

  const declarators = chosen.map((variable) =>
    random() < 0.5
      ? variable
      : `${variable} = ${pick(random, ["0", "1", '"x"'])}`
  );

  return `let ${declarators.join(", ")};`;
}
