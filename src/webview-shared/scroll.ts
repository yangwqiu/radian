/**
 * 会话滚动跟随的**判定逻辑**（纯函数，无 DOM）。
 *
 * 背景（这是本项目历史上最容易反复出 bug 的地方，务必读完）：
 *   消息区要“粘底”——新内容出现就跟着滚到底。但用户往上翻历史时必须停下，
 *   否则流式输出会把他反复拽回底部。难点在于**区分两种 scroll**：
 *
 *   1. 用户真的在滚（wheel / 触摸板 / 拖滚动条 / 键盘翻页）→ 应该停止跟随；
 *   2. 浏览器自己触发的 scroll（内容变高、容器变高把 scrollTop 向下 clamp）→ 必须忽略。
 *
 *   第 2 类很容易被误判成“用户向上滚”：典型场景是发出一条消息后输入框从多行变单行，
 *   消息区变高 → clientHeight 变大 → scrollTop 被 clamp 变小 →
 *   只看方向就会取消粘底，表现为“发了新消息，视图却停在上一轮对话的末尾”。
 *
 * 因此这里不看“离底多远”来判定，而是要求**最近 N 毫秒内出现过真实滚动意图事件**。
 *
 * 视图层职责：监听 wheel/touchmove/pointerdown/键盘 →
 * 记录 `userScrollAt`；把每次 scroll 的尺寸丢进 `decideScroll()`；按返回值改状态。
 */
import type { UIMessage } from "../shared/protocol";

/** 距底部小于这个像素数就算“在底部”（恢复跟随 / 隐藏“跳到最新”按钮） */
export const BOTTOM_THRESHOLD_PX = 80;

/** 真实滚动意图的“保鲜期”：超过这个时间没收到 wheel/touch 等事件，就不认为是用户滚的 */
export const USER_INTENT_WINDOW_MS = 400;

/** 发送消息 / 切会话后强制跟随的时长（这段时间内不因微小 scroll 抖动而停止） */
export const FOLLOW_AFTER_SEND_MS = 1500;

/** 一次 scroll 事件的尺寸快照 */
export interface ScrollMetrics {
  /** 当前 scrollTop */
  top: number;
  /** 上一次已知的 scrollTop（用于判断方向） */
  prevTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** 判定所需的“用户意图”信息 */
export interface ScrollIntent {
  /** 最近一次真实滚动意图事件的时间戳（ms）；没有则为 0 */
  userScrollAt: number;
  /** 当前时间戳（ms），由调用方传入便于测试 */
  now: number;
}

/**
 * 一次 scroll 事件应该导致什么状态变化。
 *
 * - `stop`   用户主动上滚 → 停止跟随（并作废“发送后强制跟随”窗口）
 * - `resume` 回到底部附近 → 恢复跟随
 * - `ignore` 其余情况（内容变高引起的滚动、或滚到中间位置）→ 不改跟随状态
 */
export type ScrollDecision = "stop" | "resume" | "ignore";

/** `decideScroll` 的完整结果 */
export interface ScrollResult {
  decision: ScrollDecision;
  /** 距底部像素数（视图用它决定是否显示“跳到最新”按钮） */
  distToBottom: number;
  /** 是否向上滚动 */
  scrolledUp: boolean;
  /** 是否判定为“用户主动滚动”（最近有真实意图事件） */
  byUser: boolean;
}

/**
 * 计算距底部的像素数（可能为负，表示滚动位置超出了内容高度）。
 */
export function distanceToBottom(m: ScrollMetrics): number {
  return m.scrollHeight - m.top - m.clientHeight;
}

/**
 * 判断是否“在底部附近”。
 *
 * @param distToBottom `distanceToBottom()` 的结果
 * @param threshold 容差，默认 {@link BOTTOM_THRESHOLD_PX}
 */
export function isNearBottom(distToBottom: number, threshold: number = BOTTOM_THRESHOLD_PX): boolean {
  return distToBottom < threshold;
}

/**
 * 核心判定：这次 scroll 是用户上滚、回到底部，还是应该忽略。
 *
 * @param m 本次 scroll 的尺寸快照
 * @param intent 用户滚动意图的时间信息
 * @returns 判定结果（含 distToBottom，避免调用方重复计算）
 */
export function decideScroll(m: ScrollMetrics, intent: ScrollIntent): ScrollResult {
  const distToBottom = distanceToBottom(m);
  // 留 1px 容差：滚动位置的亚像素抖动不算“方向变化”
  const scrolledUp = m.top < m.prevTop - 1;
  const byUser = intent.now - intent.userScrollAt < USER_INTENT_WINDOW_MS;

  if (scrolledUp && byUser) {
    return { decision: "stop", distToBottom, scrolledUp, byUser };
  }
  // 注意：这里**不**要求“用户曾经滚动过”，只要回到离底 80px 以内就恢复跟随。
  // 因为程序化的贴底（自己滚到底）也应该重新开启跟随。
  if (!scrolledUp && isNearBottom(distToBottom)) {
    return { decision: "resume", distToBottom, scrolledUp, byUser };
  }
  return { decision: "ignore", distToBottom, scrolledUp, byUser };
}

/**
 * 视图层需要“挂锚点”的最大消息数。
 *
 * 理由：每条用户消息都会注册一个锚点（用于“跳到那条消息”和吸顶提示卡），
 * 但超过 150 条的历史行会被折叠，锚点表不必无限增长。
 */
export const ANCHOR_CAP = 500;

/** 过滤出用户消息（吸顶提示卡只需要用户消息） */
export function userMessages(messages: UIMessage[]): UIMessage[] {
  return messages.filter((m) => m.role === "user");
}

/**
 * 计算吸顶卡应该显示**哪一条**用户消息。
 *
 * 规则（三条缺一不可，每一次踩坑都对应其中一条）：
 *  1. 候选 = **完全**滚出视口顶部的那条（`bottom <= 0`）。
 *     只用 `top < 0` 不够：用户消息卡往往很高，只滚出一小截时它整条还在屏幕上，
 *     吸顶卡再显示同一句话 = 上下两张一模一样的卡片（用户截图反馈过）；
 *  2. 取**最后一条**满足 (1) 的（可能一次滚过多条）；
 *  3. 如果**下一条**用户消息已经进入视口，就不显示 —— 那条提问本身就在屏幕上。
 *
 * 坐标约定：每个元素的 `top` / `bottom` 都是**相对滚动容器可视区顶部**的偏移
 * （调用方用 `getBoundingClientRect()` 差值算，不要用 `offsetTop` ——
 * 它相对 offsetParent，链一变所有坐标就坍缩到 0 附近，吸顶卡会永远停在最新一条）。
 *
 * @param rows 每条用户消息的位置（升序）；无法测量时传 `Infinity`
 * @param viewportHeight 滚动容器可视高度
 * @returns 需要显示的消息下标；-1 表示不显示
 */
export function pickFloatIndex(
  rows: { top: number; bottom: number }[],
  viewportHeight: number,
): number {
  let candidate = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].bottom <= 0) candidate = i;
  }
  if (candidate < 0) return -1;
  const next = rows[candidate + 1];
  if (next && next.top < viewportHeight) return -1;
  return candidate;
}
