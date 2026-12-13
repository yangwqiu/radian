/**
 * Pi bridge extension — loaded by pi via `-e <path>` (jiti, raw TypeScript).
 *
 * E1/E2 + H1/H2: gate mutating tool calls behind user confirmation, with
 * workspace-level permission modes and always-allow rules. pi has no built-in
 * permission system; the blockable `tool_call` hook + `ctx.ui.confirm` becomes an
 * `extension_ui_request` record in RPC mode that the VSCode extension renders as
 * a native card. Timeout auto-resolves to false (= deny, safe default).
 *
 * Config: the plugin writes permission-config.json (workspace storage) and passes
 * its path via PI_VSCODE_PERMISSION_CONFIG. Re-read on every tool_call so changes
 * apply without restarting pi. Missing/unreadable config = conservative default.
 *
 * The confirm message starts with a `@@meta {json}` line carrying tool name,
 * toolCallId and suggested bash prefix so the plugin can correlate the dialog
 * with the pending diff review and offer "always allow". Plugin strips it.
 *
 * Self-typed apart from node:fs (pi maps its own API objects in; node builtins
 * are available to extensions).
 */
import fs from "node:fs";
import path from "node:path";

interface ToolCallEvent {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  parentToolCallId?: string;
}

interface BridgeContext {
  hasUI: boolean;
  mode: string;
  cwd: string;
  ui: {
    confirm(title: string, message?: string, options?: { timeout?: number }): Promise<boolean>;
  };
}

interface NavigateContext {
  waitForIdle(): Promise<void>;
  navigateTree(targetId: string, options?: { summarize?: boolean; label?: string }): Promise<unknown>;
  ui: { notify(message: string, level?: string): void };
}

interface BridgeApi {
  on(
    event: "tool_call",
    handler: (event: ToolCallEvent, ctx: BridgeContext) => Promise<{ block: boolean; reason?: string } | void>,
  ): void;
  on(event: "session_start", handler: (event: unknown, ctx: BridgeContext) => Promise<void> | void): void;
  registerCommand(
    name: string,
    options: { description: string; handler: (args: string, ctx: NavigateContext) => Promise<void> },
  ): void;
  getAllTools(): { name: string; exposure?: string; annotations?: { readOnlyHint?: boolean } }[];
  getCommands(): { name: string; source?: string; sourceInfo?: { path?: string; scope?: string } }[];
}

interface BridgeConfig {
  mode: "default" | "acceptEdits" | "fullAuto";
  alwaysTools: string[];
  alwaysPrefixes: string[];
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "tool_search"]);
const CONFIRM_TIMEOUT_MS = 10 * 60 * 1000; // 10 min; expiry denies the call
const PREVIEW_LIMIT = 1600;
const CONFIG_ENV = "PI_VSCODE_PERMISSION_CONFIG";

function readConfig(): BridgeConfig {
  const fallback: BridgeConfig = { mode: "default", alwaysTools: [], alwaysPrefixes: [] };
  const file = process.env[CONFIG_ENV];
  if (!file) return fallback;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BridgeConfig>;
    return {
      mode: raw.mode === "acceptEdits" || raw.mode === "fullAuto" ? raw.mode : "default",
      alwaysTools: Array.isArray(raw.alwaysTools) ? raw.alwaysTools.filter((s) => typeof s === "string") : [],
      alwaysPrefixes: Array.isArray(raw.alwaysPrefixes) ? raw.alwaysPrefixes.filter((s) => typeof s === "string") : [],
    };
  } catch {
    return fallback;
  }
}

function truncate(text: string, limit = PREVIEW_LIMIT): string {
  return text.length > limit ? text.slice(0, limit) + `\n… (${text.length - limit} more chars)` : text;
}

function firstWord(command: string): string | undefined {
  const m = /^\s*([A-Za-z0-9_./-]+)/.exec(command);
  return m ? m[1] : undefined;
}

/** N11: resolve symlinks so an in-workspace link to ~/.ssh is not "inside". */
/**
 * 把路径规范化到磁盘上的真实形态（长名 + 真实大小写 + 链接展开）。
 *
 * 【为什么必须逐级向上解析，而不能写成 `try { realpath } catch { return p }`】
 * `fs.realpathSync.native()` 返回的是规范形式；catch 分支若原样返回入参，
 * 就会让「同一棵树上的两条路径」得到两种写法：
 *   · 已存在的目录（cwd）→ 没规范化，保持短名/小写
 *   · 不存在的目标文件   → 走 realpath 失败分支，保持原样
 * 一旦 cwd 本身不是规范形式，`insideWorkspace()` / `sensitivePath()` 里的
 * `startsWith` 和 `path.relative` 就全部失效 —— 工作区内的文件被当成外部路径，
 * 每个 write/edit/read 都无意义地弹确认框。
 *
 * 实测触发条件（CI 的 Windows runner 上 100% 命中）：
 *   os.tmpdir() → `C:\Users\RUNNER~1\AppData\Local\Temp`      （8.3 短名）
 *   base        → `C:\Users\runneradmin\AppData\Local\Temp`   （realpath 展开长名）
 *   resolved    → `C:\Users\RUNNER~1\AppData\Local\Temp\a.txt`（不存在，原样保留短名）
 *   → startsWith 恒为 false，permissions 的 7 个用例集体失败。
 * macOS 的 `/var` → `/private/var` 符号链接同样会中招（CI 上 controller 用例全红）。
 *
 * 修法：目标不存在时，向上找最近一个**真实存在**的祖先做 realpath，
 * 再把缺失的后缀接回去。这样存在与不存在的路径落在同一种规范形态上。
 *
 * @param p 任意路径（调用方传的都是绝对路径）
 * @returns 规范化的绝对路径；连根都不存在时返回 resolve 后的字面量
 */
function realOrLexical(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    // 已到根（C:\ 或 /）：再往上没有意义了，原样返回以免无限递归
    if (parent === abs) return abs;
    // 递归解析父级，再把当前这一段（可能是文件名，也可能是尚不存在的目录）拼回去。
    // 递归深度 = 路径层数，正常不超过几十。
    return path.join(realOrLexical(parent), path.basename(abs));
  }
}

/** M1/M3: workspace containment + sensitive-path checks. */
function insideWorkspace(cwd: string, rawPath: string): boolean {
  const base = realOrLexical(cwd);
  const resolved = realOrLexical(path.resolve(cwd, rawPath));
  return resolved === base || resolved.startsWith(base + path.sep);
}

function sensitivePath(cwd: string, rawPath: string): boolean {
  const base = realOrLexical(cwd);
  const resolved = realOrLexical(path.resolve(cwd, rawPath));
  const rel = path.relative(base, resolved).replace(/\\/g, "/");
  return rel.startsWith(".vscode/") || rel === ".vscode" || rel.startsWith(".git/hooks/");
}

/** M2: shell metacharacters defeat first-word prefix rules. */
function hasShellMeta(command: string): boolean {
  return /[;&|$><()`\n\r]/.test(command);
}

function describeCall(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case "bash":
      return truncate(String(input.command ?? ""));
    case "write":
      return `${String(input.path ?? "?")}\n\n${truncate(String(input.content ?? ""))}`;
    case "edit": {
      const edits = Array.isArray(input.edits) ? (input.edits as { oldText?: string; newText?: string }[]) : [];
      const parts = edits.map((e, i) => `--- edit ${i + 1} ---\n- ${truncate(String(e.oldText ?? ""), 300)}\n+ ${truncate(String(e.newText ?? ""), 300)}`);
      return `${String(input.path ?? "?")}\n\n${truncate(parts.join("\n\n"))}`;
    }
    default:
      return truncate(JSON.stringify(input ?? {}));
  }
}

export default function (pi: BridgeApi): void {
  // K3: publish tool/extension visibility for the plugin's status panel.
  // RPC has no tool-list command; the bridge snapshots it at session start.
  pi.on("session_start", async () => {
    const configFile = process.env[CONFIG_ENV];
    if (!configFile) return;
    try {
      const tools = pi.getAllTools().map((t) => ({
        name: t.name,
        exposure: t.exposure ?? "direct",
        readOnly: t.annotations?.readOnlyHint === true,
      }));
      const byExt = new Map<string, { path: string; scope?: string; commands: string[] }>();
      for (const c of pi.getCommands()) {
        const p = c.sourceInfo?.path ?? c.source ?? "builtin";
        const entry = byExt.get(p) ?? { path: p, scope: c.sourceInfo?.scope, commands: [] };
        entry.commands.push(c.name);
        byExt.set(p, entry);
      }
      const status = { tools, extensions: [...byExt.values()], timestamp: Date.now() };
      const statusPath = configFile.replace(/[^/\\]+$/, "pi-status.json");
      // N1: per-folder dir may not exist yet on a fresh workspace.
      fs.mkdirSync(path.dirname(statusPath), { recursive: true });
      fs.writeFileSync(statusPath, JSON.stringify(status, null, 2) + "\n", "utf8");
    } catch {
      /* visibility is best-effort */
    }
  });

  // G2: in-session checkpoint navigation (RPC has no navigate command; the TUI
  // /tree uses this API). Keeps abandoned branches in the SAME session file, so
  // the session tree still shows them after an edit+resend rewind.
  pi.registerCommand("vscode-nav", {
    description: "Navigate the session tree to an entry id (used by Radian), optionally summarizing the branch you leave",
    handler: async (args, ctx) => {
      /**
       * 参数格式（刻意保持成“一个 id + 可选 flag”，不用 JSON）：
       *
       *   `/vscode-nav <entryId>`                纯导航（默认，和以前完全一样）
       *   `/vscode-nav <entryId> --summarize`    导航 + 让 pi 给“被离开的分支”生成摘要
       *
       * 为什么用 flag 而不是 JSON：这条命令是 pi 的斜杠命令，参数会原样出现在
       * 输入历史 / 日志里；一个 id 加一个 flag 读起来最清楚，也不会被 shell 引号坑。
       */
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const summarize = parts.includes("--summarize");
      const target = parts.find((p) => !p.startsWith("--"));
      if (!target) return;
      await ctx.waitForIdle();
      /**
       * 关于 `summarize`：默认 **不开**，由用户在树面板里显式勾选
       * （`summarize the branch I leave`）。
       *
       * 开启的副作用（pi 的行为，不是我们造的）：pi 会在**共同祖先**下面新建一个
       * `branch_summary` 条目来放摘要，并把会话叶子指向它 —— 摘要内容从此进入新分支的
       * 上下文（这正是开启它的目的）。
       *
       * 历史踩坑：早期这里写过 `{ summarize: true, label: "vscode-checkpoint" }` 作为
       * **默认**行为，结果每次 rewind 都凭空多一个节点、leaf 落在摘要上，树里 current 错位。
       * 现在宿主侧靠 `leafPin` 把 current 钉在用户点的位置，摘要节点本身也不进树
       * （`buildSessionTreeFromEntries` 只输出提问），所以这个副作用只在“上下文”层面生效。
       */
      try {
        await ctx.navigateTree(target, summarize ? { summarize: true } : undefined);
      } catch (err) {
        /**
         * 失败不要吞：pi 的 navigateTree 在「agent 正在跑 / 正在压缩 / 没有可用模型来生成摘要」
         * 时会 reject，并且**分支保持不变**。告知用户后继续抛出 —— 让宿主那边也知道失败，
         * 不把 spinner 装成成功。
         */
        ctx.ui.notify(`Navigation failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        throw err;
      }
      ctx.ui.notify(summarize ? `Navigated to ${target} (left branch summarized)` : `Navigated to ${target}`, "info");
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!ctx.hasUI) return; // print/json mode: no dialog channel, don't block
    const config = readConfig();
    if (config.mode === "fullAuto") return;
    const cwd = ctx.cwd ?? process.cwd();
    const input = event.input ?? {};
    const rawPath = typeof input.path === "string" ? input.path : undefined;
    // N6: containment/sensitive gate outranks EVERY auto-allow rule (incl. alwaysTools).
    const pathGateBlocked =
      (event.toolName === "write" || event.toolName === "edit") &&
      rawPath !== undefined &&
      (!insideWorkspace(cwd, rawPath) || sensitivePath(cwd, rawPath));

    // M1: read-only tools are free INSIDE the workspace; outside paths still ask
    // (credentials live outside: ~/.pi/agent/auth.json, ~/.ssh, ~/.aws …).
    if (READ_ONLY_TOOLS.has(event.toolName)) {
      if (rawPath === undefined || insideWorkspace(cwd, rawPath)) return;
      const ok = await ctx.ui.confirm(
        `Allow ${event.toolName} outside workspace?`,
        rawPath,
        { timeout: CONFIRM_TIMEOUT_MS },
      );
      if (!ok) return { block: true, reason: "The user denied reading outside the workspace in VSCode." };
      return;
    }

    // M3: acceptEdits only auto-approves contained, non-sensitive paths.
    if (
      !pathGateBlocked &&
      config.mode === "acceptEdits" &&
      (event.toolName === "write" || event.toolName === "edit") &&
      rawPath !== undefined
    ) {
      return;
    }
    if (!pathGateBlocked && config.alwaysTools.includes(event.toolName)) return;

    const command = event.toolName === "bash" ? String(input.command ?? "") : undefined;
    if (command !== undefined && !hasShellMeta(command)) {
      const trimmed = command.trimStart();
      // Whole-first-word match: "git" must not auto-allow "github-cli …".
      if (config.alwaysPrefixes.some((p) => p && (trimmed === p || trimmed.startsWith(p + " ")))) return;
    }

    const meta = JSON.stringify({
      tool: event.toolName,
      id: event.toolCallId,
      prefix: command !== undefined ? firstWord(command) : undefined,
    });
    const isReview = event.toolName === "write" || event.toolName === "edit";
    const title = isReview
      ? `Review ${event.toolName}: ${String(input.path ?? "?")}`
      : `Allow ${event.toolName}?`;
    const message = `@@meta ${meta}\n${describeCall(event.toolName, input)}`;
    const allowed = await ctx.ui.confirm(title, message, { timeout: CONFIRM_TIMEOUT_MS });
    if (!allowed) {
      return {
        block: true,
        reason: "The user denied this tool call in VSCode. Do not retry the identical call; ask how to proceed or choose a different approach.",
      };
    }
  });
}