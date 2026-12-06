/**
 * 状态栏入口按钮。
 *
 * 设计取舍(按用户要求):
 *  - 它**只是一个打开聊天的入口**:不显示连接状态、不显示模型名;
 *  - 文案固定、`activate` 时就 `show()`,不依赖任何后续回调 ——
 *    以前文案要靠 `update()` 才会被填上,而 `update()` 只在会话 tab 激活/状态变化时被调用,
 *    于是出现“要先打开一次聊天面板,状态栏才冒出东西”的现象;
 *  - 位置在右下角、图标 + 文字(codicon `sparkle` + "Radian")，符合编码助手入口的常见位置。
 *
 * 连接状态、模型名这些信息在聊天面板头部(圆点 + 标题)已经有一份,状态栏不再重复。
 */
import * as vscode from "vscode";
import { ConnState } from "../shared/protocol";

/** 状态栏固定文案(图标 + 文字) */
const LABEL = "$(sparkle) Radian";

export class StatusBar {
  private item: vscode.StatusBarItem;

  constructor() {
    // 右对齐:priority 越大越靠左,给个较小的值让它尽量贴在右下角
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 5);
    this.item.text = LABEL;
    this.item.tooltip = "Open Radian";
    this.item.command = "radian.open";
    this.item.show();
  }

  /**
   * 保留调用点兼容(extension.ts 在多处调用)。
   *
   * 有意做成空实现:状态栏只当入口,不随会话/连接状态变化,避免文案跳动。
   *
   * @param _state pi 子进程连接状态(忽略)
   * @param _model 当前模型名(忽略)
   */
  update(_state: ConnState, _model?: string): void {
    // 不更新任何内容 —— 状态栏文案恒定。
  }

  dispose(): void {
    this.item.dispose();
  }
}