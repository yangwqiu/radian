/**
 * 模态对话框的**焦点圈禁**（focus trap）。
 *
 * ============================ 为什么需要 ============================
 * 权限卡 / 确认框是覆盖在聊天面板上的模态：视觉上它"接管"了整个界面，
 * 但如果不管焦点，按 Tab 会走到对话框背后的消息区（那些按钮仍然可见于 tab 顺序里），
 * 键盘用户会"迷路"——看不到焦点在哪、回车按到的可能是背后的按钮。
 *
 * 正确行为（WAI-ARIA 的 dialog 模式）：
 *   - Tab 在**最后一个**可聚焦元素上 → 回到第一个；
 *   - Shift+Tab 在**第一个**上 → 跳到最后一个；
 *   - 中间的正常移动交给浏览器。
 *
 * ============================ 为什么是纯函数 ============================
 * 这里只做 DOM 查询和焦点移动，不依赖 Vue / 任何框架，
 * 所以可以直接在 Node + jsdom 里单测（`test/focusTrap.test.mjs`）。
 */

/**
 * 可聚焦元素选择器。
 *
 * 覆盖按钮、链接、表单控件与显式 `tabindex`；
 * 排除 `disabled`、`tabindex="-1"`（程序化聚焦用，不该进入 Tab 顺序）
 * 与 `hidden` 属性的元素。
 */
const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "a[href]",
  "input:not([disabled])",
  "textarea:not([disabled])",
  "select:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/**
 * 判断元素当前是否可见（用于把 `display: none` 的按钮排除出 Tab 循环）。
 *
 * 为什么不用 `offsetParent === null`：jsdom 不做布局，`offsetParent` **恒为 null**
 * 但属性是存在的 —— 用它判断会让单测里所有元素都被判为"不可见"。
 * `checkVisibility()` 是 Chromium 111+ 的标准 API（VSCode webview 满足），
 * jsdom 没有实现，此时退化为"不做可见性过滤"（测试环境下元素本来都是可见的）。
 *
 * @param el 目标元素
 * @returns 是否可见
 */
function isVisible(el: HTMLElement): boolean {
  if (el.hasAttribute("hidden")) return false;
  const check = (el as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility;
  return typeof check === "function" ? check.call(el) : true;
}

/**
 * 列出容器内当前**真正可聚焦**的元素（按 DOM 顺序）。
 *
 * @param root 对话框根元素；为 null 时返回空数组
 * @returns 可聚焦元素列表
 */
export function focusablesIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isVisible);
}

/**
 * 处理一次 Tab / Shift+Tab，必要时把焦点绕回容器的另一端。
 *
 * @param root 对话框根元素（通常是带 `tabindex="-1"` 的卡片）
 * @param shiftKey 是否按着 Shift（反向移动）
 * @param active 当前焦点元素（默认取 `document.activeElement`）
 * @returns 是否**已经处理**（调用方据此 `preventDefault`）；false 表示交给浏览器
 */
export function trapTab(
  root: HTMLElement | null,
  shiftKey: boolean,
  active: HTMLElement | null = (root?.ownerDocument?.activeElement as HTMLElement | null) ?? null,
): boolean {
  const items = focusablesIn(root);
  if (!items.length) {
    // 一个可聚焦元素都没有（例如纯文本确认框）：把焦点留在卡片上，
    // 否则 Tab 会跑到背后的界面里。
    root?.focus();
    return true;
  }

  const first = items[0];
  const last = items[items.length - 1];

  if (shiftKey) {
    // 焦点在第一个（或已经跑到容器外）→ 绕到最后一个
    if (!active || active === first || !root?.contains(active)) {
      last.focus();
      return true;
    }
    return false;
  }

  // 焦点在最后一个（或已经跑到容器外）→ 绕回第一个
  if (!active || active === last || !root?.contains(active)) {
    first.focus();
    return true;
  }
  return false;
}