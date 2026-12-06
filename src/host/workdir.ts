/**
 * 「这次该用哪个工作目录」的解析。
 *
 * 单独抽出来是因为它曾经在两个地方各写一遍、并且**行为不一致**，导致一个
 * 很难复现的 bug（用户实测）：
 *
 *   1. 空窗口启动（没有打开文件夹）→ `buildFor` 里有 lastCwd 兜底，用上次的
 *      目录建好了会话，能正常对话；
 *   2. 关掉面板 → 该 tab 连同会话被销毁；
 *   3. 再点插件 → 找不到可用 tab，走 `onTabAction({ type: "newTab" })`，
 *      而那里**只看** `workspaceFolders` → 空 → 弹「open a workspace folder first」。
 *
 * 表现就是「第一次能开，关掉再开才报错」。现在两个入口共用下面的函数，
 * 优先级固定为：工作区的第一个文件夹 → 上次用过的目录。
 */

/** 只取我们真正需要的那一小块形状，避免 import vscode 让本模块无法单测 */
export interface FolderLike {
  uri: { fsPath: string };
}

/**
 * 解析启动/新建会话时该用的工作目录。
 *
 * @param folders  `vscode.workspace.workspaceFolders`（可能为空数组或 undefined）
 * @param lastCwd  `globalState` 里记下的上次用过的目录
 * @param exists   判断目录是否还在（注入进来方便测试）
 * @returns 绝对路径；两个来源都不可用时返回 `undefined`
 */
export function resolveStartCwd(
  folders: readonly FolderLike[] | undefined,
  lastCwd: string | undefined,
  exists: (p: string) => boolean,
): string | undefined {
  // 有工作区时永远以工作区为准 —— lastCwd 只是「没工作区」时的救生圈
  const first = folders?.[0];
  if (first) return first.uri.fsPath;
  // 目录可能已被删掉，这时给 undefined，让调用方走「提示先打开文件夹」的正常路径
  return lastCwd && exists(lastCwd) ? lastCwd : undefined;
}