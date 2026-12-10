import { apiCompatLane } from "./api-compat.js";
import { codeSmellLane } from "./code-smell.js";
import { complexityLane } from "./complexity.js";
import { deadCodeLane } from "./dead-code.js";
import { documentationLane } from "./documentation.js";
import { duplicateLane } from "./duplicate.js";
import { formatLane } from "./format.js";
import { lintLane } from "./lint.js";
import { ontologyLane } from "./ontology.js";
import { outputLintLane } from "./output-lint.js";
import { staticLane } from "./static.js";
import { syntaxLane } from "./syntax.js";
import { typesLane } from "./types.js";

/**
 * 13 项代码质量检查，顺序与需求分类一致：
 * format / lint / output-lint / types / syntax / static / dead-code /
 * duplicate / complexity / code-smell / api-compat / documentation / ontology。
 */
export const CHECK_LANES = [
  formatLane,
  lintLane,
  outputLintLane,
  typesLane,
  syntaxLane,
  staticLane,
  deadCodeLane,
  duplicateLane,
  complexityLane,
  codeSmellLane,
  apiCompatLane,
  documentationLane,
  ontologyLane,
];
