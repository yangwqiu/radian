/**
 * H1/H2: workspace-level permission config, shared with the pi bridge extension.
 * The plugin is the only writer; the bridge re-reads the file on every tool_call,
 * so mode / always-allow changes apply without restarting pi.
 */
import fs from "node:fs";
import path from "node:path";
import { PermissionConfig, PermissionMode } from "../shared/protocol";

export const CONFIG_FILENAME = "permission-config.json";

export const DEFAULT_CONFIG: PermissionConfig = { mode: "default", alwaysTools: [], alwaysPrefixes: [] };

export function configPath(storageDir: string): string {
  return path.join(storageDir, CONFIG_FILENAME);
}

export function readConfig(file: string): PermissionConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PermissionConfig>;
    const mode: PermissionMode =
      raw.mode === "acceptEdits" || raw.mode === "fullAuto" ? raw.mode : "default";
    return {
      mode,
      alwaysTools: Array.isArray(raw.alwaysTools) ? raw.alwaysTools.filter((s) => typeof s === "string") : [],
      alwaysPrefixes: Array.isArray(raw.alwaysPrefixes) ? raw.alwaysPrefixes.filter((s) => typeof s === "string") : [],
    };
  } catch {
    return { ...DEFAULT_CONFIG, alwaysTools: [], alwaysPrefixes: [] };
  }
}

export function writeConfig(file: string, config: PermissionConfig): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
}