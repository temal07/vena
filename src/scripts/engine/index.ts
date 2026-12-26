/**
 * The engine: walks one parsed file and records every declaration, every use
 * of it, and which declarations each use feeds. See collect.ts for the entry
 * point and walk.ts for the walk.
 */
export { relativeSpecifierResolver } from "./state";
export type { SpecifierResolver } from "./state";
export { argLanding, argShape, argTargets } from "./params";
export { setTraceHook } from "./trace-hook";
export type { TraceEvent } from "./trace-hook";
export { attachUse } from "./uses";
export { strongerShape, withShape, carryLanding, landed } from "./shapes";
export { collectVariables } from "./collect";
export { collectPatternNames } from "./walk";
export { SLOT_BASE } from "./calls";
