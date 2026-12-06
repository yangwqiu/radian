/**
 * 消息行的**展示规则**（纯函数）：行类型、行间距、时间格式、轨道断口。
 *
 * 为什么这些也要共享：
 *   它们直接决定“时间线看起来对不对”。比如 `railOf()` 决定“过程回答”和“最终回答”
 *   之间的轨道要不要断开 —— 这正是用户反馈过“时间线中间出现断层”的地方。
 *   如果 Vue 版重写一遍，很容易把 isTurnFinal / endRail 的边界条件写错，
 *   于是两套 UI 的时间线又不一样了。
 */
import type { UIMessage } from "../shared/protocol";

/** 一行属于哪一类（决定 rail 颜色与行间距） */
export type RowKind = "user" | "think" | "tool" | "text";

/**
 * 时间格式化：当天只显示 时:分，更早的显示 月 日, 时:分。
 *
 * @param timestamp 毫秒时间戳；缺省返回空串
 */
export function rowTime(timestamp?: number): string {
  if (!timestamp) return "";
  const d = new Date(timestamp);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/**
 * 同一轮对话内的行间距（px）。
 *
 * 规则（保持与迁移前一致，改之前先看 CHANGELOG 里关于时间线的历史 bug）：
 *  - 用户消息之后固定 10px；
 *  - 同类相邻行贴紧（文本 6，其它 4）；
 *  - 思考 ↔ 工具 切换时放宽到 14；
 *  - 其余 8。
 *
 * @param cur 当前行类型
 * @param next 下一行类型（不存在 = 本轮最后一行）
 */
export function gapAfter(cur: RowKind, next: RowKind | undefined): number {
  if (!next) return 0;
  if (cur === "user") return 10;
  if (cur === next) return cur === "text" ? 6 : 4;
  if ((cur === "think" && next === "tool") || (cur === "tool" && next === "think")) return 14;
  return 8;
}

/**
 * 一条消息的第一行是什么类型（用于给上一行计算间距）。
 *
 * @param message 消息
 */
export function firstKind(message: UIMessage): RowKind {
  if (message.role === "user") return "user";
  if (message.blocks.some((b) => b.kind === "thinking" && b.text)) return "think";
  const b = message.blocks.find((x) => x.kind === "toolcall" || (x.kind === "text" && x.text));
  return b?.kind === "toolcall" ? "tool" : "text";
}

/**
 * 图片附件的显示名（`image/png` → `image.png`）。
 *
 * @param mimeType MIME 类型
 */
export function imageChipLabel(mimeType: string): string {
  const ext = (mimeType.split("/")[1] ?? "png").replace("jpeg", "jpg");
  return `image.${ext}`;
}

/** 高亮片段：`hit` 为 true 的片段要用 `<mark>` 包起来 */
export interface HighlightSegment {
  text: string;
  hit: boolean;
}

/**
 * 把纯文本按搜索词切成“普通 / 命中”片段。
 *
 * 纯函数版本：返回「文本 / 是否命中」的分段，由视图层自己生成 `<mark>`，
 * 这样搜索高亮的规则只有一份实现。
 *
 * @param text 原文
 * @param q 搜索词（大小写不敏感）；为空时返回单个普通片段
 */
export function highlightSegments(text: string, q?: string): HighlightSegment[] {
  if (!q) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const ql = q.toLowerCase();
  const out: HighlightSegment[] = [];
  let i = 0;
  for (;;) {
    const hit = lower.indexOf(ql, i);
    if (hit < 0) {
      if (i < text.length) out.push({ text: text.slice(i), hit: false });
      break;
    }
    if (hit > i) out.push({ text: text.slice(i, hit), hit: false });
    out.push({ text: text.slice(hit, hit + q.length), hit: true });
    i = hit + q.length;
  }
  return out;
}

/**
 * 计算第 `index` 行的轨道断口。
 *
 * 语义（**不要随意改**）：pi 把「过程」和「最终回答」拆成不同的消息，
 * 所以在 turn 的最后一条 assistant 消息之前，轨道要断一下：
 *  - 纯文本最终回答 → 它的第一行 rail-start（整行不画线）
 *  - 同一消息里「过程… + 最终文本」→ 最终文本前一行 rail-end、最终文本行 rail-start
 *  - 最后一个过程消息 → 最后一行 rail-end
 *
 * 断口只应该在 turn **真正结束**时出现：流式进行中调用方传 isTurnFinal=false / endRail=false，
 * 否则每轮追加的新消息都会在时间线中间留一个空洞（用户看到的“不连续”）。
 *
 * @param index 行下标
 * @param opts 行数、最后一个文本行下标、以及本轮是否已结束
 */
export function railOf(
  index: number,
  opts: { rows: number; lastTextIdx: number; isTurnFinal?: boolean; endRail?: boolean },
): "start" | "end" | undefined {
  const { rows, lastTextIdx, isTurnFinal, endRail } = opts;
  if (isTurnFinal && lastTextIdx === 0 && index === 0) return "start";
  if (isTurnFinal && lastTextIdx > 0) {
    if (index === lastTextIdx) return "start";
    if (index === lastTextIdx - 1) return "end";
    return undefined;
  }
  if (endRail && index === rows - 1) return "end";
  return undefined;
}

/**
 * 把消息数组切成“轮次”（每条用户消息开启新一轮）。
 *
 * 视图层用它决定：哪条 assistant 消息是本轮最终回答（需要时间戳、需要断开轨道）。
 *
 * @param messages 可见消息（已按折叠规则截断）
 */
export function groupTurns(messages: UIMessage[]): UIMessage[][] {
  const turns: UIMessage[][] = [];
  for (const m of messages) {
    if (m.role === "user" || turns.length === 0) turns.push([m]);
    else turns[turns.length - 1].push(m);
  }
  return turns;
}