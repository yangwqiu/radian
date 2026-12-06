/**
 * `@` 文件引用 与 `/` 命令 的**输入解析**（纯函数）。
 *
 * 抽出来的理由：这两段正则 + 过滤逻辑原本埋在 `InputBox` 组件里，与 textarea、
 * 键盘事件混在一起。Vue 版要复用同一套行为（例如 `/` 后面大小写不敏感、
 * `@` 后面允许 `\w . / \ -`），如果把正则抄一遍，两边迟早会不一致。
 *
 * 本文件不碰 DOM，只处理“光标前那段文本”这个字符串。
 */

/** 一条斜杠命令（宿主通过 `commands` 消息下发） */
export interface CommandSpec {
  name: string;
  description?: string;
  source?: string;
}

/** `@` 引用的解析结果 */
export interface MentionToken {
  /** `@` 后面已经输入的内容（不含 `@` 本身） */
  query: string;
}

/** `/` 命令的解析结果 */
export interface SlashToken {
  /** `/` 后面已经输入的内容 */
  query: string;
}

/**
 * 匹配光标前的 `@` 引用片段。
 *
 * 规则：`@` 必须紧跟在光标前文本的结尾，允许字符 `\w . / \ -`（Windows 路径里常见反斜杠）。
 *
 * @param caretText 从文本开头到光标位置的子串
 * @returns 命中时返回 query，否则 undefined
 */
export function parseMentionToken(caretText: string): MentionToken | undefined {
  const m = /@([\w./\\-]*)$/.exec(caretText);
  return m ? { query: m[1] } : undefined;
}

/**
 * 匹配光标前的 `/` 命令片段。
 *
 * 规则：`/` 必须出现在开头或空白之后（避免把路径里的斜杠当命令），
 * 后面允许 `-` `\w` `:`（有些命令带命名空间，如 `skill:foo`）。
 *
 * @param caretText 从文本开头到光标位置的子串
 * @returns 命中时返回 query，否则 undefined
 */
export function parseSlashToken(caretText: string): SlashToken | undefined {
  const m = /(?:^|\s)\/([-\w:]*)$/.exec(caretText);
  return m ? { query: m[1] } : undefined;
}

/**
 * 按前缀过滤斜杠命令（大小写不敏感）。
 *
 * @param commands 全部命令
 * @param query `/` 后面已输入的内容
 * @returns 命中的命令（保持原顺序）
 */
export function filterCommands(commands: CommandSpec[], query: string): CommandSpec[] {
  const q = query.toLowerCase();
  return commands.filter((c) => c.name.toLowerCase().startsWith(q));
}

/**
 * 决定输入框顶部该弹哪个补全菜单。
 *
 * 两种菜单互斥：文件引用优先（`@` 比 `/` 更具体，且 `@` 出现在行中时不该被当成命令）。
 *
 * @param args.caretText 光标前文本
 * @param args.mention `@` 解析结果
 * @param args.mentionState 宿主返回的候选（含 query 与 files）
 * @param args.slash `/` 解析结果
 * @param args.commands 全部命令
 * @param args.maxCommands 命令菜单最多展示多少条（默认 12）
 * @returns 该显示哪个菜单，以及要展示的数据
 */
export function pickCompletion(args: {
  caretText: string;
  mentionState?: { query: string; files: string[] };
  commands?: CommandSpec[];
  maxCommands?: number;
}): { kind: "none" } | { kind: "mention"; files: string[] } | { kind: "command"; matches: CommandSpec[] } {
  const mention = parseMentionToken(args.caretText);
  // 只有宿主返回的候选与当前 query 一致时才展示，避免“边打字边闪旧结果”
  if (mention && args.mentionState && args.mentionState.query === mention.query && args.mentionState.files.length > 0) {
    return { kind: "mention", files: args.mentionState.files };
  }

  const slash = parseSlashToken(args.caretText);
  if (slash) {
    const matches = filterCommands(args.commands ?? [], slash.query);
    if (matches.length > 0) {
      return { kind: "command", matches: matches.slice(0, args.maxCommands ?? 12) };
    }
  }
  return { kind: "none" };
}
/**
 * 把光标处的 `@xxx` 补全成 `@<file> `（**保留 `@`**）。
 *
 * 为什么单独抽出来：原实现是把 `@xxx` 整体替换成 `file + " "`，
 * 于是补全后 `@` 消失、变成普通文本 —— pi 收不到文件引用，补全等于没生效。
 * 这里统一修正，并让两套 UI 用同一个正则。
 *
 * @param text 当前输入框全文
 * @param file 选中的文件路径
 */
export function replaceMentionToken(text: string, file: string): string {
  return text.replace(/@([\w./\-]*)$/, `@${file} `);
}

/**
 * 把光标处的 `/xxx` 补全成 `/<name> `（保留前导空格）。
 *
 * @param text 当前输入框全文
 * @param name 命令名（不含 `/`）
 */
export function replaceSlashToken(text: string, name: string): string {
  return text.replace(/(?:^|\s)\/([-\w:]*)$/, (m0) => `${m0.startsWith(" ") ? " " : ""}/${name} `);
}
