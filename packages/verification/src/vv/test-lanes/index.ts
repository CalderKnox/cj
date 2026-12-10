import { boundaryLane } from "./boundary.js";
import { combinatorialLane } from "./combinatorial.js";
import { compilationLane } from "./compilation.js";
import { differentialLane } from "./differential.js";
import { fuzzLane } from "./fuzz.js";
import { metamorphicLane } from "./metamorphic.js";
import { propertyLane } from "./property.js";
import {
  interfaceLane,
  moduleLane,
  unitLane,
  acceptanceLane,
  analysisLane,
} from "./suite-groups.js";

/**
 * 12 项测试分类：
 * unit / module / interface / acceptance / analysis / differential /
 * metamorphic / combinatorial / fuzz / property / boundary / compilation。
 */
export const TEST_LANES = [
  unitLane,
  moduleLane,
  interfaceLane,
  acceptanceLane,
  analysisLane,
  differentialLane,
  metamorphicLane,
  combinatorialLane,
  fuzzLane,
  propertyLane,
  boundaryLane,
  compilationLane,
];
