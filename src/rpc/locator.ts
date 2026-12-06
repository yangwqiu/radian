/**
 * A1: locate the pi executable and resolve a robust spawn strategy.
 *
 * Windows managed install (~/.pi/agent/bin): pi (sh), pi.cmd, pi.ps1, pi-launcher.js.
 * pi.cmd runs `node pi-launcher.js`, which spawnSync's the pinned release cli.js.
 * Spawning `node pi-launcher.js` directly avoids cmd.exe quoting issues entirely.
 * npm-global installs have a pi.cmd without a sibling launcher → shell fallback.
 * POSIX: the `pi` sh script execs node itself; spawn it directly.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PiLaunch {
  command: string;
  prefixArgs: string[];
  shell?: boolean;
  display: string;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function toLaunch(file: string, platform: NodeJS.Platform): PiLaunch {
  const base = path.basename(file).toLowerCase();
  const launcher = path.join(path.dirname(file), "pi-launcher.js");
  if (base === "pi-launcher.js") {
    return { command: "node", prefixArgs: [file], display: file };
  }
  if (platform === "win32") {
    if (isFile(launcher)) {
      return { command: "node", prefixArgs: [launcher], display: launcher };
    }
    if (base.endsWith(".cmd") || base.endsWith(".bat")) {
      return { command: file, prefixArgs: [], shell: true, display: file };
    }
    return { command: file, prefixArgs: [], display: file };
  }
  return { command: file, prefixArgs: [], display: file };
}

export function locatePi(
  configuredPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): PiLaunch | undefined {
  if (configuredPath && configuredPath.trim()) {
    const p = expandHome(configuredPath.trim());
    if (isFile(p)) return toLaunch(p, platform);
    return undefined; // explicit config wins; don't silently fall back
  }

  const names = platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return toLaunch(candidate, platform);
    }
  }

  const fallbacks =
    platform === "win32"
      ? [path.join(homedir, ".pi", "agent", "bin", "pi.cmd")]
      : [
          path.join(homedir, ".pi", "agent", "bin", "pi"),
          path.join(homedir, ".local", "bin", "pi"),
          "/usr/local/bin/pi",
          "/opt/homebrew/bin/pi",
        ];
  for (const candidate of fallbacks) {
    if (isFile(candidate)) return toLaunch(candidate, platform);
  }
  return undefined;
}

/**
 * `probeVersion` 的进程内缓存（key = command + prefixArgs）。
 *
 * 为什么必须有：每个会话 tab 的 `controller.start()` 都会 probe 一次版本，
 * 而重启恢复时多个 tab 是**并发**启动的 —— N 个 tab 就是 N 次 `spawn pi --version`
 * **同时**跑（每次最多 10s 超时）。在 Windows 上这会让 spawn 排长队，
 * 主进程迟迟起不来，表现为「多标签重启后，切到另一个会话偶尔恢复失败」。
 *
 * 缓存 Promise（而不是结果）：并发调用直接共享同一个探测过程，
 * 既不会重复 spawn，也不会出现"都还没完成就各自 spawn 一遍"。
 * 探测失败时删除缓存，下次还能重试。
 */
const versionCache = new Map<string, Promise<string | undefined>>();

/** 缓存 key：同一个可执行文件 + 同样的前缀参数才复用 */
function versionKey(launch: PiLaunch): string {
  return [launch.command, ...launch.prefixArgs].join("\u0000");
}

/**
 * Probe `pi --version`. Resolves undefined on any failure (best-effort, A1/M2).
 *
 * 带进程内缓存：同一 launch 只真正 spawn 一次（并发调用共享同一个 Promise）。
 */
export function probeVersion(launch: PiLaunch, timeoutMs = 10000): Promise<string | undefined> {
  const key = versionKey(launch);
  const hit = versionCache.get(key);
  if (hit) return hit;
  const pending = probeVersionUncached(launch, timeoutMs);
  versionCache.set(key, pending);
  // 探测失败（超时 / spawn 出错）不留缓存，下次启动还能再试
  void pending.then((v) => {
    if (!v) versionCache.delete(key);
  });
  return pending;
}

/** 清空版本缓存（测试用；正常运行不需要） */
export function clearVersionCache(): void {
  versionCache.clear();
}

/** 真正的探测逻辑（不做缓存） */
function probeVersionUncached(launch: PiLaunch, timeoutMs: number): Promise<string | undefined> {
  const { spawn } = require("node:child_process") as typeof import("node:child_process");
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v: string | undefined) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(v);
      }
    };
    let child: import("node:child_process").ChildProcess;
    try {
      child = spawn(launch.command, [...launch.prefixArgs, "--version"], {
        shell: launch.shell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return finish(undefined);
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(undefined);
    }, timeoutMs);
    child.stdout?.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.on("error", () => finish(undefined));
    child.on("exit", () => finish(out.trim().split("\n")[0]?.trim() || undefined));
  });
}