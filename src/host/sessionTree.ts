/**
 * 「pi 的会话条目」→「webview 要显示的提问列表」。
 *
 * ## 为什么不用 `get_tree`
 *
 * 这个模块最早消费的是 `get_tree` 的返回值 —— 一棵**嵌套**的树。两个致命问题：
 *
 * 1. **深嵌套会爆 `JSON.stringify`**。V8 的 `JSON.parse` 是迭代实现（能扛 2 万层），
 *    但 `JSON.stringify` 是递归的，实测 **3000 层就 RangeError**。
 *    pi 侧序列化响应、以及我们日志/调试时再序列化，都在这个限制内。
 *    而 pi 的 entry 是链式的：一条会话 N 条消息就有 N 层嵌套。
 *
 * 2. 报错还特别难懂。用户看到的是「Couldn't read the session tree:
 *    Maximum call stack size exceeded」—— 既不是他的错，也不知道该干什么。
 *
 * ## 现在怎么做
 *
 * 改用 `get_entries`：返回**扁平数组**，每个 entry 自带 `parentId`。
 * 数组的嵌套深度恒为 3（对象 → 数组 → 对象），序列化永远不会爆栈，
 * 无论会话有几千条还是几万条。
 *
 * 建树在 host 侧完成（这里），全部用循环 —— 不递归。
 *
 * ## 输出规则（用户视角要什么）
 *
 *   - 只保留 user message（提问 = 可 fork / 可回退的点）；
 *   - assistant / toolResult / compactionSummary 等都是噪音；
 *   - `branch_summary` / `label` 这类内部结构节点**不显示、也不参与缩进递增**
 *     （否则树越往下越歪，最后一个节点能缩进到半屏）；
 *   - 每条提问记下 `turnEndId`（这一回合最深的 entry），供「回到这里」使用。
 */
import type { SessionTreeNode } from "../shared/protocol";

/** pi 的 entry（只声明我们用到的字段） */
export interface RawEntry {
  id: string;
  parentId?: string | null;
  type: string;
  message?: { role?: string; content?: unknown };
}

/**
 * 从扁平的 entry 列表构建会话树。
 *
 * @param entries `get_entries` 返回的条目（**时间顺序**，parentId 指向前一条）
 * @param leafId  当前叶子的 id；用来标记「当前分支」和 `isLeaf`
 * @returns 提问节点列表（深度优先，父在前）；输入为空时返回空数组
 *
 * @example
 * // 线性会话 A → B → C，B 是提问
 * buildSessionTreeFromEntries([a, b, c], c.id)
 */
export function buildSessionTreeFromEntries(entries: RawEntry[], leafId?: string | null): SessionTreeNode[] {
  const list = entries ?? [];

  /**
   * 第一步：parent → children 索引，**保持原始顺序**。
   *
   * 用 Map 而不是把 children 挂回 entry 上：那样会重新造出嵌套结构，
   * 又回到「深嵌套」的老问题上（只不过换成我们自己造的）。
   */
  const childrenOf = new Map<string, RawEntry[]>();
  const byId = new Map<string, RawEntry>();
  for (const e of list) {
    if (!e?.id) continue;
    byId.set(e.id, e);
    const parent = e.parentId ?? null;
    if (parent) {
      const bucket = childrenOf.get(parent);
      if (bucket) bucket.push(e);
      else childrenOf.set(parent, [e]);
    }
  }

  /** 根节点：没有 parentId，或 parentId 指向一条不存在的 entry（被裁剪过的会话） */
  const roots = list.filter((e) => e?.id && (!e.parentId || !byId.has(e.parentId)));

  /**
   * 第二步：从叶子沿 parentId 回溯出「当前分支」。
   *
   * visited 守卫：损坏的 parent 链（自指、成环）不能变成死循环。
   * 递归版在这种情况下会爆栈"意外终止"，循环版没有天然上限 —— 必须自己记。
   */
  const activeChain = new Set<string>();
  {
    let cur = leafId ?? undefined;
    while (cur && !activeChain.has(cur)) {
      activeChain.add(cur);
      cur = byId.get(cur)?.parentId ?? undefined;
    }
  }

  /**
   * 第三步：深度优先遍历，产出节点。
   *
   * 显式栈而非递归 —— 会话深度等于消息数，递归在几千层就会崩。
   * 子节点**倒序**入栈，保证输出是「先父后子、同级从左到右」。
   */
  const nodes: SessionTreeNode[] = [];
  type Frame = { entry: RawEntry; depth: number };
  const stack: Frame[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ entry: roots[i], depth: 0 });

  const emitted = new Set<string>();
  while (stack.length > 0) {
    const { entry, depth } = stack.pop() as Frame;
    // 同一个 id 被多个父节点引用时只处理一次（损坏的会话文件可能出现）
    if (emitted.has(entry.id)) continue;
    emitted.add(entry.id);

    const isUser = entry.type === "message" && entry.message?.role === "user";

    if (isUser) {
      const turnEndId = turnEndOf(entry, childrenOf, activeChain);
      nodes.push({
        id: entry.id,
        depth,
        role: "user",
        // 压平空白 → 去首尾 → 截断。树里一行放不下长提问，完整内容在 title 里。
        // `trim()` 不能省：原文常有前导缩进/空行，不 trim 的话每行都莫名空一格。
        text: extractText(entry.message?.content).slice(0, 90),
        /**
         * `isLeaf` = 「当前叶子在这个回合里」，**不是**「这条提问的 id 等于 leafId」。
         * leafId 指向会话最后一条 entry（通常是 assistant 回复），
         * 拿它跟 user message 的 id 比永远不相等 —— 于是「当前」标记从来没亮过。
         */
        isLeaf: turnEndId === leafId,
        forkable: true,
        active: activeChain.has(entry.id),
        turnEndId,
      });
    }

    // 只有真实提问才让深度 +1；branch_summary / label 等结构节点当透明层
    const nextDepth = isUser ? depth + 1 : depth;
    const kids = childrenOf.get(entry.id) ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ entry: kids[i], depth: nextDepth });
  }

  return nodes;
}

/**
 * 算出「这条提问所在的回合，最后一个 entry」的 id。
 *
 * 树里只显示 user message，但用户点「回到这里」时期望看到的是**提问 + 回答**，
 * 而不是只剩一条孤零零的提问。所以沿子节点单链往下走，**遇到下一条 user message 就停**。
 *
 * 分叉时优先走当前分支（`activeChain`），否则取最后一条（通常是最近尝试的）。
 *
 * 循环而非递归 —— 一个回合里也可能有上千个工具调用。
 *
 * @param node        这条提问的 entry
 * @param childrenOf  parent → children 索引
 * @param activeChain leaf→root 的 id 集合
 * @returns 该回合最后一个 entry 的 id（没有回复时就是提问自己）
 */
/**
 * 算出「这条提问所在的回合，最后一个 entry」的 id。
 *
 * 树里只显示 user message，但用户点「回到这里」时期望看到的是**提问 + 回答**，
 * 而不是只剩一条孤零零的提问。所以沿子节点单链往下走，**遇到下一条 user message 就停**。
 *
 * 分叉时的走向（顺序很重要）：
 *  1. 优先走**当前分支**上的 child（`activeChain`）—— 它才是“我这一回合”的真实延续；
 *  2. 否则退回到最后一条**内容** child（`type === "message"`，包括 toolResult）；
 *     必须跳过结构节点，否则 `branch_summary` / `compaction` / `context_edit` 会成为
 *     回合末尾 —— 它们不是内容，而且会让 `isLeaf`（见下）失效。
 *
 * 实测踩坑：开启「回退时总结被离开的分支」后，pi 会在共同祖先下面 append 一个
 * `branch_summary`，并且它是该节点**最后**一个 child。旧代码无条件取
 * `kids[kids.length - 1]` → turnEndId 变成摘要节点 → 这一回合的 `isLeaf` 永远为 false
 * → 树里 `current` 徽标直接消失。
 *
 * 循环而非递归 —— 一个回合里也可能有上千个工具调用。
 *
 * @param node        这条提问的 entry
 * @param childrenOf  parent → children 索引
 * @param activeChain leaf→root 的 id 集合
 * @returns 该回合最后一个 entry 的 id（没有回复时就是提问自己）
 */
export function turnEndOf(node: RawEntry, childrenOf: Map<string, RawEntry[]>, activeChain: Set<string>): string {
  let cur = node;
  let last = node.id;
  const seen = new Set<string>([node.id]);
  for (;;) {
    const kids = childrenOf.get(cur.id) ?? [];
    if (!kids.length) break;
    // 1) 当前分支上的 child 最权威；2) 否则只看内容节点（message），跳过结构节点
    const onChain = kids.find((k) => activeChain.has(k.id));
    const content = kids.filter((k) => k.type === "message");
    const next = onChain ?? (content.length ? content[content.length - 1] : undefined);
    if (!next || !next.id) break;
    // 下一条提问 → 本回合到此结束
    if (next.type === "message" && next.message?.role === "user") break;
    if (seen.has(next.id)) break; // 环：停下，不要无限走
    seen.add(next.id);
    last = next.id;
    cur = next;
  }
  return last;
}

/**
 * 从 message content 里提取纯文本。
 *
 * pi 的 content 有两种形态：字符串（少数情况）或 ContentBlock 数组。
 *
 * @param raw `message.content`
 * @returns 压平空白并去掉首尾的结果（可能为空串）
 */
function extractText(raw: unknown): string {
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
      .filter(Boolean)
      .join(" ");
  } else {
    text = "";
  }
  return text.replace(/\s+/g, " ").trim();
}