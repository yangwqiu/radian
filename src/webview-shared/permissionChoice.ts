/**
 * 权限卡片的**选项构建与键盘选择**（纯函数，两套 UI 共用）。
 *
 * 为什么抽出来：
 *   权限卡是本项目交互最密的一块（序号快捷键 / ↑↓ / Enter / Esc / 输入替代指令），
 *   而且“拒绝 + 附带新指示”会同时发两条消息。这些语义一旦在 Vue 里重写错一个分支，
 *   就可能出现“点了拒绝结果允许了”这种危险行为，所以规则集中在这里并用单测锁住。
 */
import type { PermissionRequest } from "../shared/protocol";

/** 一个权限选项的语义类型 */
export type PermissionActionKind = "allow" | "always" | "deny";

/** 权限选项（渲染时序号由下标 +1 得到） */
export interface PermissionAction {
  /** 不含序号的文案，例如 `Yes — Allow` */
  label: string;
  kind: PermissionActionKind;
}

/**
 * 构建权限卡片上的选项列表（顺序 = 数字快捷键 1 / 2 / 3）。
 *
 * 规则（与原实现逐条一致）：
 *   1. 永远第一项是「允许」，若这是 diff 审核（有 reviewPath）则文案是 Accept；
 *   2. 只有当宿主告诉我们工具名时，才有「本会话总是允许」这一项；
 *      bash 会带上命令前缀（`Always "npm test …"`），其它工具用工具名；
 *   3. 最后一项是「拒绝」，diff 审核时文案是 Reject；
 *   4. 已解决的请求没有可选项。
 *
 * @param request 宿主的权限请求
 * @param resolved 非空表示已处理（allowed / denied / expired）
 * @returns 选项数组；已解决时为空数组
 */
export function permissionActions(request: PermissionRequest, resolved?: string): PermissionAction[] {
  if (resolved) return [];

  const isReview = Boolean(request.reviewPath);
  const out: PermissionAction[] = [{ label: `Yes — ${isReview ? "Accept" : "Allow"}`, kind: "allow" }];

  if (request.toolName) {
    const always =
      request.toolName === "bash" && request.bashPrefix
        ? `Always "${request.bashPrefix} …"`
        : `Always ${request.toolName}`;
    out.push({ label: `Yes — ${always} (this session)`, kind: "always" });
  }

  out.push({ label: `No — ${isReview ? "Reject" : "Deny"}`, kind: "deny" });
  return out;
}

/**
 * 把键盘按键映射成选项下标。
 *
 * 只有 `1`–`9` 且落在选项范围内的数字键才算命中；
 * 其它键返回 undefined，让调用方继续处理（↑↓ / Enter / Esc）。
 *
 * @param key KeyboardEvent.key
 * @param count 选项数量
 * @returns 选项下标（0-based）；不是数字快捷键时 undefined
 */
export function actionIndexFromKey(key: string, count: number): number | undefined {
  // 用正则而不是 Number()：Number("") 是 0、Number(" ") 是 0，容易误判空键
  if (!/^[1-9]$/.test(key)) return undefined;
  const n = Number(key);
  return n <= count ? n - 1 : undefined;
}

/**
 * ↑↓ 移动高亮（**不环绕**，保持一致：到头就停住）。
 *
 * @param sel 当前下标
 * @param delta -1 = 上，+1 = 下
 * @param count 选项数量
 */
export function moveSelection(sel: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(sel + delta, count - 1));
}

/**
 * 把下标夹在合法范围内（选项数量可能因为“总是允许”缺省而变化）。
 *
 * @param sel 当前下标
 * @param count 选项数量
 */
export function clampSelection(sel: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(sel, count - 1));
}

/**
 * 判断一次按键是否发生在文本输入控件里。
 *
 * 用途：权限卡的 1/2/3 快捷键不能在“Tell pi what to do instead”输入框里生效，
 * 否则用户想把“1”当文字输入却触发了允许。
 *
 * @param tagName 事件目标的 tagName（可能为空）
 * @param isContentEditable 事件目标是否 contenteditable
 */
export function isTextInputTarget(tagName: string | undefined, isContentEditable: boolean): boolean {
  const tag = (tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || isContentEditable;
}

/**
 * 决定一次键盘事件应该执行哪个动作。
 *
 * 返回结构让视图层只负责“调对应的 postMessage”，
 * 避免两边对 Esc / Enter / 数字键的理解出现差异。
 *
 * - `select`：移动高亮
 * - `run`：执行某个选项（数字键直接执行；Enter 执行当前高亮）
 * - `deny`：Esc 取消（等于拒绝）
 * - `none`：不处理
 */
export type KeyDecision =
  | { kind: "none" }
  | { kind: "select"; index: number }
  | { kind: "run"; index: number }
  | { kind: "deny" };

/**
 * 把按键映射成权限卡动作。
 *
 * 顺序很重要：
 *   1. Esc 永远等于拒绝（即使焦点在输入框里 —— 用户按 Esc 就是要取消）；
 *   2. 焦点在输入框时，其余键一律放行（否则打不了字）;
 *   3. ↑↓ 移动高亮；Enter 执行当前项；数字键直接执行对应项。
 *
 * @param args.key 按键
 * @param args.sel 当前高亮下标
 * @param args.count 选项数量
 * @param args.typing 焦点是否在文本输入控件里
 */
export function decidePermissionKey(args: {
  key: string;
  sel: number;
  count: number;
  typing: boolean;
}): KeyDecision {
  const { key, sel, count, typing } = args;
  if (count <= 0) return { kind: "none" };

  if (key === "Escape") return { kind: "deny" };
  if (typing) return { kind: "none" };

  if (key === "ArrowDown") return { kind: "select", index: moveSelection(sel, 1, count) };
  if (key === "ArrowUp") return { kind: "select", index: moveSelection(sel, -1, count) };
  if (key === "Enter") return { kind: "run", index: clampSelection(sel, count) };

  const idx = actionIndexFromKey(key, count);
  if (idx !== undefined) return { kind: "run", index: idx };
  return { kind: "none" };
}