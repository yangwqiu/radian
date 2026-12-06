/**
 * 工具卡片的**数据推导**（纯函数，两套 UI 共用）。
 *
 * 解决一个真实的数据缺口：
 *   历史回放（`reset` + `toolsSync`）里的工具状态**经常没有 `args`**，
 *   于是卡片头部没有命令摘要、展开后也看不到 IN —— 用户看到的就是一个只有 `$ bash` 的空壳。
 *   pi 的 bash 输出首行恰好是 `> <完整命令>`（shell 回显），可以直接拿来做回退来源。
 *
 * 为什么放共享层：ToolCard 与测试必须用同一套回退规则，
 * 否则同一条历史记录在两套 UI 里显示不一致。
 */

/**
 * 取出工具调用的命令文本。
 *
 * 优先级：
 *   1. `args.command`（toolStart 带的权威参数）；
 *   2. 输出首行的 shell 回显 `> <command>`（历史回放常见情况）；
 *   3. 空字符串（真的没有信息）。
 *
 * @param args 工具参数（可能是空对象）
 * @param output 工具累计输出
 * @returns 命令文本；没有则返回 ""
 */
export function toolCommand(args: Record<string, unknown>, output: string): string {
  const direct = typeof args.command === "string" ? args.command : "";
  if (direct.trim()) return direct;

  // 只在首行尝试：后面可能是程序输出，误判会给出莫名其妙的摘要
  const firstLine = (output.split("\n", 1)[0] ?? "").trim();
  const echo = /^>\s+(.+)$/.exec(firstLine);
  return echo ? echo[1] : "";
}

/**
 * 取出工具涉及的**文件路径**：先看工具状态，再看参数，最后看输入文本的线索。
 *
 * @param toolFilePath 宿主的 `ToolState.filePath`（工作区相对路径）
 * @param args 工具参数
 */
export function toolFilePath(toolFilePath: string | undefined, args: Record<string, unknown>): string | undefined {
  if (toolFilePath) return toolFilePath;
  const p = args.path ?? args.file_path ?? args.file;
  return typeof p === "string" && p ? p : undefined;
}
/**
 * 合并「消息 block 里的参数」与「宿主 toolStart 上报的参数」。
 *
 * 为什么要合并而不是二选一：
 *   - `toolStart` 的参数是权威的，但它**可能缺失**（历史回放里往往没有 args）；
 *   - 消息 block 里的 `args` 可能是空对象 `{}`，但它也可能带着 toolStart 没给到的字段。
 *   两者取并集（toolStart 优先）才能最大化还原出命令 / 路径 / 内容，
 *   否则就会出现“卡片只有 OUT、没有 IN、头部没有摘要”的空壳。
 *
 * @param blockArgs 消息 block 里的参数（可能为空）
 * @param toolArgs 宿主上报的参数（可能为空或 undefined）
 * @returns 合并后的参数对象（新对象，不修改入参）
 */
export function mergeToolArgs(blockArgs: unknown, toolArgs: Record<string, unknown> | undefined): Record<string, unknown> {
  const base = blockArgs && typeof blockArgs === "object" ? (blockArgs as Record<string, unknown>) : {};
  return { ...base, ...(toolArgs ?? {}) };
}
