/**
 * webview ↔ 宿主的 `postMessage` 通道（两套 UI 共用）。
 *
 * 关键坑（真实踩到过）：VSCode 的 `webview.postMessage` 走**结构化克隆**，
 * 传入 Vue 的响应式对象（Proxy）会抛 `DataCloneError`，而异常发生在事件处理器里，
 * 看起来就是“点了发送，界面毫无反应，宿主日志也没有任何记录”。
 *
 * 因此除了原始 `vscode` 对象，这里额外提供 `postSafe()`：
 *  - 捕获克隆失败并打到 console；
 *  - 尽力回退成一条 `clientLog`，让宿主输出频道能看到失败原因。
 */

declare function acquireVsCodeApi(): {
  postMessage(m: WebviewMessage): void;
  getState(): unknown;
  setState(s: unknown): void;
};

import type { WebviewMessage } from "../shared/protocol";

/** 原始 API（迁移前就存在的导出，保持兼容） */
export const vscode = acquireVsCodeApi();

/**
 * 发送消息，并把结构化克隆失败变成可见的诊断。
 *
 * @param msg 要发给宿主的消息（**必须只含可克隆的纯数据**，不要传响应式对象/数组）
 */
export function postSafe(msg: WebviewMessage): void {
  try {
    vscode.postMessage(msg);
  } catch (err) {
    console.error("[radian:ui] postMessage failed:", msg.type, err);
    try {
      vscode.postMessage({
        type: "clientLog",
        text: `postMessage failed (${msg.type}): ${String(err)}`,
      });
    } catch {
      // 通道本身不可用（例如 webview 正在销毁）：只能放弃
    }
  }
}
