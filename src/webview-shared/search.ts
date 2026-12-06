/**
 * Ctrl+F 会话内搜索的**纯匹配逻辑**（无 DOM、无框架）。
 *
 * 为什么抽出来：搜索要同时扫「消息文本」和「工具输出」（工具输出在 `state.tools` 里，
 * 通过 toolCallId 关联到某条消息）。这段逻辑在两个 UI 里必须完全一致，
 * 否则搜索行为会和渲染结果对不上（比如高亮了却搜不到）。
 */
import type { ToolState, UIMessage } from "../shared/protocol";

/** 一条命中：哪条消息、以及带上下文的片段 */
export interface SearchHit {
  /** 命中所在的消息 id（用于 scrollIntoView 定位） */
  messageId: string;
  /** 命中位置前后各 20 字符的片段（已把换行压成空格，便于单行展示） */
  snippet: string;
}

/** 片段左右各保留多少个字符 */
const SNIPPET_PAD = 20;

/**
 * 在一份会话记录里搜索关键词。
 *
 * 规则：
 *  - 大小写不敏感；
 *  - 扫描 text / thinking 块，以及 toolcall 块对应工具的实时输出；
 *  - 同一条消息里出现多次 → 每次命中各产生一条结果（用于“下一个命中”逐个跳转）；
 *  - 空查询、或只有空白字符 → 返回空数组（不会把整篇都标黄）。
 *
 * @param messages 会话消息（按时间顺序）
 * @param tools 工具状态表，key = toolCallId
 * @param query 用户输入的搜索词
 * @returns 命中列表，按消息顺序、再按文本内出现顺序
 */
export function searchMessages(
  messages: UIMessage[],
  tools: Record<string, ToolState>,
  query: string,
): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  const out: SearchHit[] = [];
  for (const m of messages) {
    for (const b of m.blocks) {
      // 只有这三类块有可搜索的文本：正文、思考、工具输出
      const text =
        b.kind === "text" || b.kind === "thinking" ? b.text : b.kind === "toolcall" ? (tools[b.toolCallId]?.output ?? "") : "";
      if (!text) continue;
      const lower = text.toLowerCase();
      let i = lower.indexOf(q);
      while (i >= 0) {
        out.push({
          messageId: m.id,
          snippet: text.slice(Math.max(0, i - SNIPPET_PAD), i + q.length + SNIPPET_PAD).replace(/\s+/g, " "),
        });
        i = lower.indexOf(q, i + q.length);
      }
    }
  }
  return out;
}

/**
 * 计算「下一个/上一个命中」的索引（循环）。
 *
 * @param current 当前索引（可能为 -1，表示还没定位过）
 * @param delta +1 = 下一个，-1 = 上一个
 * @param total 命中总数
 * @returns 新索引；总数为 0 时返回 -1
 */
export function nextHitIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return -1;
  return (current + delta + total) % total;
}