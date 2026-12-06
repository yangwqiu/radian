/**
 * 内置斜杠命令的**定义与解析**（宿主与界面共用的纯数据 + 纯函数）。
 *
 * 为什么需要它：
 *   pi 的 `get_commands` RPC **不返回** TUI 内置命令（`/compact`、`/model`、`/new` 等），
 *   文档明确说明它们"只在交互模式处理，通过 prompt 发送也不会执行"。
 *   所以我们自己在宿主侧实现一小套等价命令，并在 `/` 菜单里以 `source: "builtin"` 下发。
 *
 * 三层结构（避免"命令表"和"执行逻辑"漂移）：
 *   1. 本文件：命令清单 + 文本解析 + **纯决策**（planBuiltinCommand，返回要做什么）
 *   2. `chatViewProvider`：按决策调用 controller / vscode
 *   3. 界面：只负责把命令名填进输入框（选择即输入 `/compact `），回车后由宿主拦截
 *
 * 注意：这里**不是**完整的 pi TUI 命令集，只收录"我们能真正执行"的那些。
 * 列一个执行不了的命令比不列更糟。
 */

/** 一条内置命令的元信息（用于 `/` 菜单展示） */
export interface BuiltinCommandSpec {
  /** 不带 `/` 的命令名 */
  name: string;
  /** 菜单里的一句话说明 */
  description: string;
  /** 用法提示（无参数时的 system 消息里用） */
  usage: string;
}

/**
 * 内置命令清单。
 *
 * 顺序 = 菜单里的顺序（高频在前）。新增命令时：
 *  - 在这里加一条；
 *  - 在 `planBuiltinCommand` 里加对应分支；
 *  - 在 `chatViewProvider.runBuiltinCommand` 里执行该分支；
 *  - 补 `test/shared.test.mjs` 的用例。
 */
export const BUILTIN_COMMANDS: BuiltinCommandSpec[] = [
  { name: "compact", description: "Compact the context now", usage: "/compact" },
  { name: "new", description: "Start a new session", usage: "/new" },
  { name: "model", description: "Switch model by name or id", usage: "/model <name|id>" },
  { name: "thinking", description: "Set thinking level (off…max)", usage: "/thinking <level>" },
  { name: "retry", description: "Retry the last prompt", usage: "/retry" },
  { name: "stop", description: "Stop the running turn", usage: "/stop" },
  { name: "restart", description: "Restart the pi process", usage: "/restart" },
  { name: "export", description: "Export the session (html or markdown)", usage: "/export [html|md]" },
  { name: "help", description: "List built-in commands", usage: "/help" },
];

/** 命令名集合（解析时用，O(1) 判断） */
const BUILTIN_NAMES = new Set(BUILTIN_COMMANDS.map((c) => c.name));

/**
 * 判断一段文本是否是「内置命令调用」。
 *
 * 保守匹配（避免把聊天正文里的 `/` 误当命令）：
 *  - 必须**整条消息**就是一个命令（允许前后空白）；
 *  - 只允许单行（含换行的一律不拦截，多行内容当作正常消息发给 pi）；
 *  - 命令名必须在 `BUILTIN_COMMANDS` 里。
 *    （`/skill:xxx`、扩展命令等不在表内 → 返回 undefined，仍按 pi 的约定作为 prompt 发出。）
 *
 * @param text 用户输入的完整文本
 * @returns `{ name, args }` 或 undefined
 */
export function parseBuiltinCommand(text: string): { name: string; args: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  if (trimmed.includes("\n")) return undefined;
  const m = /^\/([a-zA-Z][a-zA-Z0-9-]*)(?:\s+(.*))?$/.exec(trimmed);
  if (!m) return undefined;
  const name = m[1].toLowerCase();
  if (!BUILTIN_NAMES.has(name)) return undefined;
  return { name, args: (m[2] ?? "").trim() };
}

/**
 * 一条内置命令「要做什么」的纯决策。
 *
 * 这里不碰 vscode / controller，只产出意图，便于单测与两版 UI 复用。
 * 真正执行在 `chatViewProvider.runBuiltinCommand()`。
 */
export type BuiltinPlan =
  /** 直接调用 controller 上同名方法 */
  | { kind: "call"; method: "compact" | "newSession" | "retryLast" | "abort" | "restart" }
  /** 切换到匹配的模型（query 由执行侧在模型列表里找） */
  | { kind: "setModel"; query: string }
  /** 设置思考级别 */
  | { kind: "setThinking"; level: string }
  /** 导出会话 */
  | { kind: "export"; format: "html" | "markdown" }
  /** 只需要给用户一段提示（例如缺少参数、或列出命令） */
  | { kind: "notice"; text: string };

/**
 * 把解析出的命令映射成执行意图。
 *
 * @param name 命令名（不含 `/`）
 * @param args 命令后的参数（可能为空）
 * @returns 执行意图；未知命令返回 undefined
 */
export function planBuiltinCommand(name: string, args: string): BuiltinPlan | undefined {
  switch (name) {
    case "compact":
      return { kind: "call", method: "compact" };
    case "new":
      return { kind: "call", method: "newSession" };
    case "retry":
      return { kind: "call", method: "retryLast" };
    case "stop":
      return { kind: "call", method: "abort" };
    case "restart":
      return { kind: "call", method: "restart" };
    case "model":
      // 无参时给用法提示：模型列表由界面下拉提供，命令只做"按名字切换"
      return args ? { kind: "setModel", query: args } : { kind: "notice", text: BUILTIN_COMMANDS[2].usage };
    case "thinking":
      return args ? { kind: "setThinking", level: args } : { kind: "notice", text: BUILTIN_COMMANDS[3].usage };
    case "export": {
      const a = args.toLowerCase();
      return { kind: "export", format: a === "md" || a === "markdown" ? "markdown" : "html" };
    }
    case "help":
      return { kind: "notice", text: `Built-in commands: ${BUILTIN_COMMANDS.map((c) => c.usage).join(" · ")}` };
    default:
      return undefined;
  }
}

// ---- 命令分组（`/` 菜单按来源分组）-----------------------------------------

/** 命令来源分类 */
export type CommandKind = "builtin" | "extension" | "prompt" | "skill" | "other";

/** 分组顺序与标题（pi 的四类来源 + 兜底） */
const GROUP_LABELS: { kind: CommandKind; label: string }[] = [
  { kind: "builtin", label: "Built-in" },
  { kind: "extension", label: "Extension" },
  { kind: "prompt", label: "Prompt" },
  { kind: "skill", label: "Skill" },
  { kind: "other", label: "Other" },
];

/**
 * 把 `source` 归一成固定分类。
 *
 * 为什么需要：`/` 菜单里同时有宿主内置命令（source: "builtin"）、扩展命令、提示模板与技能，
 * 平铺在一起用户分不清"这条会不会真的执行"。分组后一眼可辨。
 *
 * @param source `commands` 消息里的 source 字段（可能缺失）
 */
export function commandKindOf(source?: string): CommandKind {
  switch (source) {
    case "builtin":
      return "builtin";
    case "extension":
      return "extension";
    case "prompt":
      return "prompt";
    case "skill":
      return "skill";
    default:
      return "other";
  }
}

/** 一组命令（渲染时组标题 + 组内条目） */
export interface CommandGroup<T> {
  kind: CommandKind;
  label: string;
  items: T[];
}

/**
 * 按来源把命令分组，**保持组内原有顺序**（内置命令在列表最前，来自宿主的合并顺序）。
 *
 * 空组会被丢弃；组的顺序固定为 Built-in → Extension → Prompt → Skill → Other。
 *
 * @param commands 已按输入过滤后的命令列表
 * @returns 非空分组
 */
export function groupCommands<T extends { source?: string }>(commands: T[]): CommandGroup<T>[] {
  const buckets = new Map<CommandKind, T[]>();
  for (const c of commands) {
    const kind = commandKindOf(c.source);
    const list = buckets.get(kind);
    if (list) list.push(c);
    else buckets.set(kind, [c]);
  }
  const out: CommandGroup<T>[] = [];
  for (const { kind, label } of GROUP_LABELS) {
    const items = buckets.get(kind);
    if (items?.length) out.push({ kind, label, items });
  }
  return out;
}
