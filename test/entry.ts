// Test bundle entry — re-exports the modules under test (built by esbuild.mjs).
export { RpcClient } from "../src/rpc/client";
export type { ExitInfo } from "../src/rpc/client";
export { locatePi, probeVersion, clearVersionCache } from "../src/rpc/locator";
export type { PiLaunch } from "../src/rpc/locator";
export { Controller } from "../src/host/controller";
export { resolveStartCwd } from "../src/host/workdir";
export { resolvePathKey } from "../src/host/pathKey";
export { queueItemText } from "../src/rpc/types";
export { buildLaunchArgs } from "../src/host/controller";
export { default as bridgeFactory } from "../src/bridge/pi-vscode-bridge";
export { applyEdits, proposedContent, bashPrefix } from "../src/host/review";
export { parseMeta, describeCommand } from "../src/shared/format";
export { invalidateSessions } from "../src/host/sessions";
export { readConfig, writeConfig, DEFAULT_CONFIG } from "../src/host/permissionConfig";
export { listSessions, sessionRoot } from "../src/host/sessions";
