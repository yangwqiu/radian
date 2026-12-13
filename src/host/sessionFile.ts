/**
 * 直接读 pi 的会话文件（JSONL）拿到会话树所需的 entry 列表。
 *
 * ## 为什么不再走 RPC
 *
 * 原来的数据源是 pi 的 `get_entries` / `get_tree` 命令，两条路都有问题：
 *
 * 1. **`get_tree` 返回嵌套树**。pi 的 entry 是链式的，一条会话 N 条消息就有
 *    N 层嵌套；V8 的 `JSON.stringify` 是递归实现，实测 3000 层就 RangeError。
 *    pi 侧序列化时就崩了，用户看到的是「Maximum call stack size exceeded」。
 *
 * 2. **`get_entries` 依赖 pi 进程活着**。用户遇到过
 *    「Couldn't read the session tree: pi stdin pipe closed」——
 *    发起请求的那一刻 pi 已经退出了（崩溃、重启、或 dispose 竞态），
 *    请求根本到不了。而会话文件**还在磁盘上**，随时可读。
 *
 * 直接读文件就有三个好处：pi 崩了照样能看树、能容忍坏行、不占 RPC 带宽。
 *
 * ## 文件在哪
 *
 * 由 pi 的 `get_state` 返回的 `sessionFile` 给出（`sessionManager.getSessionFile()`），
 * 我们**不自己拼路径**：
 *
 *   C:\Users\yangw\.pi\agent\sessions\--E--std-project-extension-std--\2026-…-uuid.jsonl
 *
 * 目录编码规则（cwd 去前导斜杠、`/ \ :` 换成 `-`、前后包 `--`）一旦 pi 改了实现就失效。
 * 而用户可能通过 `PI_CODING_AGENT_DIR`、`pi --session-dir`、`pi --session <file>`
 * 改保存位置 —— 这些情况下 pi 返回的 `sessionFile` 仍然是对的，
 * 我们只要用那个值就永远跟得上。
 *
 * ## 容错
 *
 * - **半行**：pi 是 append 写入的，读的时候最后一行可能还没写完（没有换行符）→ 丢弃；
 * - **坏行**：文件被截断过就会留下非法 JSON（实测用户的一个会话 313 行里有 3 行是坏的）
 *   → 跳过并计数，让 UI 能告诉用户「有 N 条被跳过了」；
 * - **超大文件**：只读尾部，用整行边界对齐。
 */
import fs from "node:fs";

/** 只需要这几个字段，避免把整个 entry 类型拖进来（也让测试好造数据） */
export interface RawSessionEntry {
  id: string;
  parentId?: string | null;
  type: string;
  message?: { role?: string; content?: unknown };
}

export interface SessionFileRead {
  /** 解析成功的 entry（时间顺序，与文件顺序一致） */
  entries: RawSessionEntry[];
  /** 解析失败被跳过的行数 */
  skipped: number;
  /** 是否因为超过大小上限只读了尾部 */
  truncated: boolean;
}

/**
 * 单次读取的字节上限。
 *
 * 50 MB 是个很宽松的界：实测一个 4000 条 entry 的会话文件约 9.7 MB，
 * 真实使用几乎不可能撞到。设上限纯粹是为了防止畸形/被污染的巨型文件
 * 把扩展宿主的内存一次性拉满。
 */
const MAX_BYTES = 50 * 1024 * 1024;

/**
 * 读一个会话文件，返回解析后的 entries。
 *
 * 同步读：会话文件通常在几 MB 级（实测 9.7 MB / 4000 条），
 * 一次读取 10~50ms，比异步 + 事件循环调度更快，也让调用点简单。
 * 真到几十 MB 时只读尾部（见 `MAX_BYTES`），所以不会长时间阻塞。
 *
 * @param file 会话文件的绝对路径（来自 `state.sessionFile`）
 * @returns 解析结果；文件不存在/无权限时返回空结果（**不抛异常**）
 */
export function readSessionEntries(file: string, maxBytes = MAX_BYTES): SessionFileRead {
  let text: string;
  let truncated = false;

  try {
    const stat = fs.statSync(file);
    if (stat.size === 0) return { entries: [], skipped: 0, truncated: false };

    if (stat.size > maxBytes) {
      /**
       * 只读尾部：会话树要的是**最近的**结构，先满足这个。
       * 从 maxBytes 偏移开始读，然后丢掉第一行（可能被切成半个）——
       * 用换行符对齐，避免解析出半截 JSON 并误计入 skipped。
       */
      truncated = true;
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        const read = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
        text = buf.subarray(0, read).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    } else {
      text = fs.readFileSync(file, "utf8");
    }
  } catch {
    // 文件不存在 / 被占用 / 权限不足：交给调用方回退到 RPC
    return { entries: [], skipped: 0, truncated: false };
  }

  const lines = text.split("\n");
  /**
   * 最后一段没有换行符 = pi 正在写这一行（append 到一半）。
   * 直接丢掉，否则会把一条不完整的 JSON 计成“坏行”，
   * 用户会看到一个每次都变的神奇的坏行数。
   */
  const complete = text.endsWith("\n") ? lines : lines.slice(0, -1);

  const entries: RawSessionEntry[] = [];
  let skipped = 0;
  for (const raw of complete) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 被截断/损坏的行：跳过并计数（用户文件里确实存在）
      skipped += 1;
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      skipped += 1;
      continue;
    }
    const e = parsed as Record<string, unknown>;
    // 没有 id 的行无法参与建树，但不算“坏行”（可能是 session header）
    if (typeof e.id !== "string") continue;
    entries.push({
      id: e.id,
      parentId: typeof e.parentId === "string" ? e.parentId : null,
      type: typeof e.type === "string" ? e.type : "unknown",
      message: (e.message ?? undefined) as RawSessionEntry["message"],
    });
  }

  return { entries, skipped, truncated };
}

/**
 * 从一份 entry 列表推断「当前叶子」。
 *
 * 会话文件是 append-only 的，所以**最后写入的那条**就是 pi 当前停的位置
 * （rewind 之后继续对话也是 append，最后一条仍然是新的叶子）。
 *
 * 为什么不在文件里找：pi 的 leaf 是运行时状态，不落盘。
 * 退而求其次用「最后一条 entry」—— 对线性会话和「fork 后继续用新分支」
 * 都成立；只有一种情况会不准：fork 出一条新分支后**没有继续对话**就关掉，
 * 此时文件里最后一条仍是旧分支的末端。这个偏差只影响「当前在哪」的高亮，
 * 不影响树结构本身，可以接受。
 *
 * ⚠ 还有一种更常见的不准：**navigateTree（树里的 `go here` / edit+resend）**
 * 只移动 leaf 指针、**不 append 任何 entry**（实测：pi 的 `sessionManager.branch(id)`
 * 就是 `this.leafId = id`）。这时文件末尾还是被放弃分支的末端，
 * 所以调用方必须先用 `resolveLeafId` 把「运行期钉住的叶子」考虑进来。
 *
 * @param entries 已解析的 entries
 * @returns 最后一条的 id，空列表时 undefined
 */
export function inferLeafId(entries: RawSessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const id = entries[i]?.id;
    // 跳过没有 parentId 的纯 header（session_info 等），它们也可能是最后一行
    if (id && entries[i].parentId !== undefined) return id;
  }
  return entries[entries.length - 1]?.id;
}

/**
 * 「运行期钉住的叶子」。
 *
 * 为什么必须存在：pi 的 leaf 只活在内存里，**不落盘**；而 navigateTree
 * （树里的 `go here` / edit+resend）只把 `leafId` 指针移到目标条目，不写新条目。
 * 于是「回退到第 1 轮」之后，会话文件的最后一行仍然是那条被放弃分支的末端 ——
 * 只按文件末尾推断的话，树里会把**旧分支的最后一轮**标成 current：
 * 用户点了「第一轮 go here」，再打开树却显示「你在最新一轮」（实测反馈）。
 */
/**
 * 查某条 entry 的 parentId。
 *
 * 存在的理由：pi 的 `navigateTree(targetId)` 对 **user message** 并不会把 leaf
 * 设成它自己 —— 内部有个 `resolveTreeNavigationTarget()`：
 *
 *     user message   → { newLeafId: entry.parentId, editorText: 该消息文本 }
 *     custom_message → 同上
 *     其他            → { newLeafId: entry.id }
 *
 * 也就是「选中一条提问」= 回到**它之前**，这样重新发送会产生同级的新分支，
 * 而不是成为原提问的子节点。pi 1.8.0 的 changelog 就是这么写的
 * （"it now moves to the message's parent and puts its text in the editor"）。
 *
 * 我们调用后要钉住 leaf，就必须知道 pi **实际**把它设成了什么，否则
 * 「edit+resend 一条提问」之后 current 会错误地标在那条提问自己身上
 * （用户实测反馈：树显示它是当前节点，但对话其实停在它之前）。
 *
 * @param file 会话文件路径
 * @param entryId 目标 entry
 * @returns 它的 parentId；entry 不存在或没有 parentId 时返回 undefined
 */
export function parentIdOf(file: string, entryId: string): string | undefined {
  const { entries } = readSessionEntries(file);
  for (const e of entries) {
    if (e.id === entryId) return e.parentId ?? undefined;
  }
  return undefined;
}

export interface LeafPin {
  /** pi 现在的 leaf（= navigateTree 的目标条目） */
  leafId: string;
  /**
   * 钉住那一刻会话文件最后一条 entry 的 id。
   *
   * 它是这个钉住值的**自动失效开关**：只要文件没有新条目写入，最后一条就还是它，
   * 钉住值继续有效；一旦用户从回退点继续对话（pi append 新条目），最后一条就变了，
   * 钉住值自动作废、真实 leaf 回到「文件末尾」—— 不需要任何额外的事件通知。
   */
  fileLastEntryId: string;
}

/**
 * 决定「当前叶子」：钉住值优先，否则用文件末尾。
 *
 * 抽出成纯函数是为了能单测（不需要 Controller / pi 进程）。
 *
 * @param entries 已解析的 entries（时间顺序）
 * @param pin     运行期钉住的叶子（可能为空）
 * @returns `leafId` 当前叶子；`pinValid` 钉住值是否仍然有效
 *          （调用方据此清掉过期的钉住值，避免驻留脏状态）
 */
export function resolveLeafId(
  entries: RawSessionEntry[],
  pin?: LeafPin | null,
): { leafId?: string; pinValid: boolean } {
  if (pin) {
    const last = entries.length ? entries[entries.length - 1].id : undefined;
    // 两个条件缺一不可：文件没长过（没继续对话）+ 钉住的条目确实在这份文件里
    // （后者防的是「切了会话但文件末尾 id 恰好相同」这类异常情况）
    if (pin.fileLastEntryId === last && entries.some((e) => e.id === pin.leafId)) {
      return { leafId: pin.leafId, pinValid: true };
    }
  }
  return { leafId: inferLeafId(entries), pinValid: false };
}

/**
 * 读一次会话文件，返回**最后一条 entry 的 id**（pi 当前的写入位置）。
 *
 * 只在「navigateTree 之后钉住叶子」时调用，一次同步读，几 MB 也就 10ms 级。
 * 单独封一个函数是为了让调用方不必关心 readSessionEntries 的返回结构。
 *
 * @param file 会话文件绝对路径
 * @returns 最后一条的 id；文件读不到 / 空文件时 undefined
 */
export function fileTailId(file: string): string | undefined {
  const res = readSessionEntries(file);
  return res.entries.length ? res.entries[res.entries.length - 1].id : undefined;
}