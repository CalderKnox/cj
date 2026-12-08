import { cleanLane } from "./clean.js";
import { engineLane } from "./engine.js";
import { formalLane } from "./formal.js";
import { optimizationLane } from "./optimization.js";
import { rebuildLane } from "./rebuild.js";
import { reconstructionLane } from "./reconstruction.js";
import { restoreLane } from "./restore.js";
import { runtimeMonitorLane } from "./runtime-monitor.js";
import { simulationLane } from "./simulation.js";
import { staticAnalysisLane } from "./static-analysis.js";
import { statisticalLane } from "./statistical.js";

/**
 * 11 项验证驱动：
 * formal / simulation / static-analysis / runtime-monitor /
 * statistical / engine / rebuild / reconstruction / restore / clean /
 * optimization。
 */
export const VALIDATE_LANES = [
  formalLane,
  simulationLane,
  staticAnalysisLane,
  runtimeMonitorLane,
  statisticalLane,
  engineLane,
  rebuildLane,
  reconstructionLane,
  restoreLane,
  cleanLane,
  optimizationLane,
];
