/**
 * B1: chat UI as editor-tab webview panels — one panel per session tab.
 *
 * 布局策略(本文件的核心职责之一,务必整体理解后再改):
 * ---------------------------------------------------------------------------
 * 目标:聊天标签永远独占一个「编辑器列」,代码文件/diff 永远开在别的列,
 * 且整个过程没有任何 dispose→create 的自愈循环(以前那套方案会导致 UI 抖动)。
 *
 * 三条硬规则:
 *  1) 聊天列只创建一次:执行 `workbench.action.newGroupRight` 新开一个**空**编辑器组
 *     (命令内部 addGroup + activateGroup),再用 `ViewColumn.Active` 在刚建好的
 *     空组里 createWebviewPanel。不再用 `ViewColumn.Beside`:Beside 是相对
 *     「活动组」解析的,而活动组在 webview 点击、面板创建这些时机并不可靠
 *     (偶发把聊天并进代码组)。
 *  2) 文件/diff 只用「代码列」:`getCodeColumn()` 按 tabGroups 的**当前快照**
 *     算出不含聊天标签的列;一列都没有时 `ensureCodeColumn()` 现开一列。
 *     全部按列号寻址,不依赖活动组,因此结果确定、可预测。
 *  3) 兜底守卫:`onDidChangeTabs` 发现「非聊天标签落进了纯聊天列」(典型场景:
 *     焦点在聊天里,用户从资源管理器点文件)时,把**文件**搬到代码列并关掉
 *     聊天列里的那个标签 —— 只搬文件,绝不移动/重建聊天面板;同一列+文件
 *     有冷却时间闸门,所以不会出现来回搬运的抖动。
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { parseBuiltinCommand, planBuiltinCommand } from "../shared/commands";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { Controller } from "./controller";
import { buildEditorContext, FileIndex } from "./context";
import { DiffStore } from "./diff";
import { Permissions } from "./permissions";
import { invalidateSessions, listSessions, readPins, togglePin } from "./sessions";
import { HostMessage, WebviewConfig, WebviewMessage } from "../shared/protocol";

export interface Wired {
  controller?: Controller;
  diff?: DiffStore;
  permissions?: Permissions;
  fileIndex: FileIndex;
  cwd?: string;
  statusFile?: string;
  showLogs: () => void;
  getConfig: () => WebviewConfig;
  setAutoContext: (value: boolean) => void;
  switchFolder?: (path: string) => void;
  refreshFolders?: () => void;
}

export type TabAction =
  | { type: "newTab" }
  | { type: "switchTab"; id: string }
  | { type: "closeTab"; id: string };

/**
 * webview 的 viewType,必须与 createWebviewPanel 的第一个参数一致。
 */
const CHAT_VIEW_TYPE = "radian";

/**
 * VSCode 主进程给 webview panel 的 viewType 加了固定前缀(已核对 workbench 源码):
 *
 *   class WebviewPanelViewType { fromExternal(t){ return this.prefix + t } }
 *   this.webviewPanelViewType = new WebviewPanelViewType("mainThreadWebview-");
 *   openWebview(..., this.webviewPanelViewType.fromExternal("radian"))
 *
 * 所以 tabGroups 里 `TabInputWebview.viewType` 拿到的是 `mainThreadWebview-radian`。
 * 之前拿它与 "radian" 直接比较,永远不相等 → 聊天列永远识别不出来 →
 * 守卫不生效、代码列又退回活动组,于是“点文件就把聊天折叠了”。
 */
const CHAT_VIEW_TYPE_PREFIX = "mainThreadWebview-";

/** 同一个「列+标签」两次搬运之间的冷却时间(毫秒),纯粹用于防抖动兜底 */
const MOVE_COOLDOWN_MS = 1500;

/**
 * 锁定活动编辑器组的 workbench 命令。
 *
 * 锁定之后文件不会再把聊天列顶掉(组头能看到锁图标)。
 * 锁定后,从资源管理器 / Ctrl+P / 转到定义 打开的文件不会再占用这个组,
 * 而是去别的组——从源头消除“点文件就把聊天折叠”的现象。
 */
const LOCK_GROUP_COMMAND = "workbench.action.lockEditorGroup";

/** 解锁活动编辑器组(降级用:当锁定干扰到我们自己打开面板时解掉) */
const UNLOCK_GROUP_COMMAND = "workbench.action.unlockEditorGroup";

export class ChatViewProvider {
  private panels = new Map<string, vscode.WebviewPanel>();
  private wired = new Map<string, Wired>();
  private ready = new Set<string>();
  private activeId?: string;
  private confirmPending = new Map<string, (ok: boolean) => void>();
  private confirmCounter = 0;
  private pendingPrefills: string[] = [];
  private pendingAttach: { data: string; mimeType: string }[][] = [];
  private themeListener: vscode.Disposable;
  /**
   * 布局守卫的事件订阅(onDidChangeTabs)。
   * 只做「读快照 + 一次性搬运文件」,不做任何 dispose/重建。
   */
  private tabGuard: vscode.Disposable;
  /** 插件是否已释放:异步布局流程在中途返回时要能立刻退出,避免碰已 dispose 的对象 */
  private disposed = false;
  /**
   * 正在异步创建中的会话 id 集合。
   * 面板创建现在是异步的(要等布局命令),期间若同一 id 被再次 openPanel()
   * (例如 activateTab 与 webview 消息同时触发),必须直接忽略,否则会创建两个面板。
   */
  private creating = new Set<string>();
  /**
   * 布局串行队列。
   * 多个会话在同一个 tick 里首次打开时(比如连点两次 +,或启动时恢复多标签),
   * 只允许第一个去「新建聊天列」,后面的直接复用,保证聊天只有一个列。
   */
  private layoutQueue: Promise<void> = Promise.resolve();
  /**
   * 搬运冷却表:键 = 「列号|标签标识」,值 = 上次搬运的时间戳。
   * 这是防止「搬出去 → 又冒回来 → 再搬出去」无限抖动的最后一道闸门。
   */
  private moveCooldown = new Map<string, number>();
  /** 自己的搬运操作是否进行中:搬运过程中产生的 tab 事件必须忽略,否则会自我触发 */
  private moving = false;
  /** 缓存 workbench 布局命令的可用性,避免反复向不存在的命令发请求 */
  private layoutCmdSupport = new Map<string, boolean>();
  /**
   * 已解析出的「聊天列」真实列号。
   * 面板刚创建时 `panel.viewColumn` 可能还是 ViewColumn.Active(-1),
   * 所以用只读轮询从 tab 模型里把真列号解析出来并缓存在这里。
   */
  private chatColumnHint?: vscode.ViewColumn;
  /** 创建面板后的一次性布局核对定时器(dispose 时清掉) */
  private verifyTimer?: NodeJS.Timeout;
  /** 空组清理的节流时间戳(openFile/openDiff 之后顺手清理用) */
  private lastEmptySweep = 0;
  onTabAction?: (action: TabAction) => void;
  onPanelClosed?: (id: string) => void;
  onPanelVisible?: (id: string) => void;

  constructor(private extensionUri: vscode.Uri, private sink?: (line: string) => void) {
    this.themeListener = vscode.window.onDidChangeActiveColorTheme(() => {
      for (const p of this.panels.values()) p.iconPath = this.themeIcon();
    });
    // 布局守卫:只监听「新打开了哪些标签」,据此把误入聊天列的文件搬走。
    // 注意:这里**不会**因为「聊天列被占」去重建面板(那是被验证会抖动的方案)。
    this.tabGuard = vscode.window.tabGroups.onDidChangeTabs((e) => this.onTabsChanged(e));
  }

  /**
   * 布局日志出口:同时进开发者工具控制台与「输出 → Radian」频道。
   *
   * 为什么要两路:布局问题的排查完全靠这些行,而终端用户只能看到输出频道,
   * 看不到扩展宿主的 console。之前只有 console.log,导致用户没法反馈现场。
   *
   * @param line 已带 `[radian] ` 前缀的一行日志
   */
  private log(line: string): void {
    console.log(line);
    this.sink?.(line);
  }

  dispose(): void {
    this.disposed = true;
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.verifyTimer = undefined;
    this.themeListener.dispose();
    this.tabGuard.dispose();
    for (const p of this.panels.values()) p.dispose();
    this.panels.clear();
  }

  registerTab(id: string, wired: Wired): void {
    this.wired.set(id, wired);
  }

  unregisterTab(id: string): void {
    this.panels.get(id)?.dispose();
    this.panels.delete(id);
    this.wired.delete(id);
    this.ready.delete(id);
  }

  setActive(id: string | undefined): void {
    this.activeId = id;
  }

  setTitle(id: string, title: string): void {
    const p = this.panels.get(id);
    if (p) p.title = title;
  }

  // ------------------------------------------------------------------------
  // 布局:聊天列 / 代码列
  // ------------------------------------------------------------------------

  /**
   * 判断单个 tab 是不是本扩展的聊天标签。
   *
   * 三种写法都认(实测下来只有第二种是真的):
   *  - "radian"                       —— 无前缀的情况(部分版本/未来版本)
   *  - "mainThreadWebview-radian"     —— VSCode 内部 WebviewInput.viewType(实际值)
   *  - 任意以 "-radian" 结尾          —— 前缀变化时的容错
   *
   * @param tab tabGroups 里的 tab
   * @returns 本扩展聊天面板的 tab 返回 true
   */
  private isChatTab(tab: vscode.Tab): boolean {
    const input = tab.input;
    if (!(input instanceof vscode.TabInputWebview)) return false;
    const viewType = input.viewType;
    return (
      viewType === CHAT_VIEW_TYPE ||
      viewType === CHAT_VIEW_TYPE_PREFIX + CHAT_VIEW_TYPE ||
      viewType.endsWith(`-${CHAT_VIEW_TYPE}`)
    );
  }

  /**
   * 当前所有「聊天列」的列号(升序)。
   *
   * ⚠️ 只用两个来源,而且**只能用**这两个来源:
   *  1. 主进程 tab 模型的真值:含 radian 标签的列;
   *  2. chatColumnHint:面板创建后从上面那个真值里解析出来的列号,
   *     用来弥接 tab 模型刚创建时的一小段滞后。
   *
   * ⚠️ 绝对不能采信 `panel.viewColumn`:实测(用户现场日志)它会给出
   * `undefined` 或错位的值(聊天真实在第 2 列,它却给出 1),一旦把它当列号用:
   *  - 真正的代码列会被误判成“聊天列” → 守卫把代码列里的每个文件往外搬
   *    → 用户看到的“先折叠、同时开两个文件窗、又自动关掉一个”;
   *  - 或者反过来把聊天列当成代码列 → 文件直接顶掉聊天。
   *
   * @returns 列号数组(升序),可能为空(还没有任何聊天面板 / 模型尚未同步)
   */
  private chatColumns(): vscode.ViewColumn[] {
    const cols = new Set<vscode.ViewColumn>();
    const groups = vscode.window.tabGroups.all;
    // 1) 真值:含 radian 标签的列
    for (const g of groups) {
      if (g.tabs.some((t) => this.isChatTab(t))) cols.add(g.viewColumn);
    }
    // 2) 已解析的聊天列;列真的没了才清掉
    if (this.chatColumnHint !== undefined) {
      if (groups.some((g) => g.viewColumn === this.chatColumnHint)) cols.add(this.chatColumnHint);
      else this.chatColumnHint = undefined;
    }
    return [...cols].sort((a, b) => a - b);
  }

  /** 某个列号当前是否是聊天列(会实时读快照,不做缓存) */
  private isChatColumn(column: vscode.ViewColumn): boolean {
    return this.chatColumns().includes(column);
  }

  /**
   * 用**只读轮询**把「真正装着聊天标签的那一列」解析出来。
   *
   * 为什么要轮询:tabGroups 的模型是主进程通过事件推过来的,面板刚创建时可能还没同步;
   * 为什么安全:只读 `tabGroups.all`,不改布局、不建不销毁任何东西,最多等 800ms,
   * 每个面板只在「还没解析到聊天列」时跑一次,且整个流程在串行队列里。
   *
   * @returns 聊天列号;超时/插件已释放时返回 undefined
   */
  private async watchChatColumn(): Promise<vscode.ViewColumn | undefined> {
    const deadline = Date.now() + 800;
    for (;;) {
      if (this.disposed) return undefined;
      const group = vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => this.isChatTab(t)));
      if (group) return group.viewColumn;
      if (Date.now() > deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }

  /**
   * 计算「代码列」:一个明确不含聊天标签的编辑器列。
   *
   * 返回 undefined 表示当前布局里根本没有可用的非聊天列(极端情况:用户把代码标签
   * 全关掉,只剩聊天一列),此时调用方应改用 ensureCodeColumn() 现开一列。
   *
   * 这里**刻意不返回 ViewColumn.Beside**:Beside 是相对「活动组」解析的,而活动组在
   * webview 点击、面板创建等时机并不可靠 —— 这正是之前偶发把聊天顶掉/合并的根因。
   * 全部按列号寻址,结果就是确定的。
   *
   * 选择顺序:
   *  1. 活动组本身不是聊天列 → 尊重用户当前位置(文件开在「你正在的地方」);
   *  2. 聊天列左侧最近的非聊天列(默认心智模型:代码在左、聊天在右);
   *  3. 聊天列右侧最近的非聊天列;
   *  4. 任意一个非聊天列。
   */
  getCodeColumn(): vscode.ViewColumn | undefined {
    const chatCols = this.chatColumns();
    // 聊天面板明明存在,但聊天列还没解析出来(tab 模型滞后):
    // 这里宁可返回 undefined 也不猜。猜的代价是把文件开进聊天列。
    // 调用方 ensureCodeColumn() 会先 await 解析再重算。
    if (chatCols.length === 0 && this.panels.size > 0) return undefined;
    const groups = vscode.window.tabGroups.all;
    const isFree = (g: vscode.TabGroup): boolean => !chatCols.includes(g.viewColumn);

    const active = vscode.window.tabGroups.activeTabGroup;
    if (active && isFree(active)) return active.viewColumn;

    const chatCol = chatCols[0];
    if (chatCol !== undefined) {
      const left = groups
        .filter((g) => g.viewColumn < chatCol && isFree(g))
        .sort((a, b) => b.viewColumn - a.viewColumn)[0];
      if (left) return left.viewColumn;
      const right = groups
        .filter((g) => g.viewColumn > chatCol && isFree(g))
        .sort((a, b) => a.viewColumn - b.viewColumn)[0];
      if (right) return right.viewColumn;
    }

    return groups.find(isFree)?.viewColumn;
  }

  /**
   * 保证拿到一个可用的「代码列」:没有就现开一个空列。
   *
   * 供打开文件 / 打开 diff / 搬运误入聊天列的文件使用。
   * 之所以做成异步:新建编辑器组只能通过 workbench 命令完成。
   *
   * @returns 代码列号;连命令都不可用时返回 ViewColumn.Beside(最后兜底)
   */
  async ensureCodeColumn(): Promise<vscode.ViewColumn | undefined> {
    // 先等「正在进行的布局动作」(新建聊天列 / 创建面板)结束。
    // 否则两边会互相插队:面板刚新建的空列被当成代码列、或者聊天列被建在代码列左侧。
    // 注意不会死锁:队列回合内部对该函数的调用都是 void(不 await) 的。
    await this.layoutQueue.catch(() => undefined);
    // 聊天面板在,但聊天列还没解析出来 → 先解析(只读轮询,有界),
    // 否则 getCodeColumn() 无从排除聊天列。
    if (this.chatColumnHint === undefined && this.chatColumns().length === 0 && this.panels.size > 0) {
      const resolved = await this.watchChatColumn();
      if (resolved !== undefined) this.chatColumnHint = resolved;
    }
    const sync = this.getCodeColumn();
    if (sync !== undefined) return sync;
    // 没有可用的非聊天列。
    //
    // **关键改动**:这里不再用 `workbench.action.newGroupLeft` 自己建列。
    // 自建列 + 随后把文件/diff 交给 VSCode 打开,在某些情况下 VSCode 会另选一组,
    // 刚建的列就空着 —— 而空组既不能被 tabGroups.close 关掉、也聚焦不到去执行 closeGroup,
    // 就成了用户看到且删不掉的“空白页”。
    // 改用 `ViewColumn.Beside`:让 VSCode 自己建组并**直接把内容放进去**,不可能空。
    // 聊天组已锁定,所以 Beside 不会落进聊天列(锁定组不接受新的打开)。
    this.log(`[radian] no free code column; opening to the side`);
    return vscode.ViewColumn.Beside;
  }

  /**
   * 新建一个「空编辑器组」。
   *
   * 为什么用命令而不是 ViewColumn.Beside:
   *  - `workbench.action.newGroupRight/Left` 内部就是 addGroup(activeGroup, 方向)
   *    + activateGroup,不复制、不移动任何编辑器,创建出来就是一个空组;
   *  - Beside 是相对「活动组」解析的,而活动组在 webview 点击 / 面板创建这些时机
   *    并不可靠 —— 这正是之前偶发把聊天并进代码组的根因。
   *
   * 为什么用 ViewColumn.Active 而不是去 tabGroups 里「找新列号」:
   *  - 插入新组会让右侧所有组重新编号,拿列号做差集在「右侧本来就有空组」时会找错列
   *    (实测踩到过);
   *  - 命令内部已经 activateGroup(新组),所以命令返回后 Active 就是那个新空组,
   *    且 Active 是在主进程侧解析的,不依赖扩展宿主这边可能滞后的 tab 模型。
   *
   * @param command `workbench.action.newGroupRight` 或 `...newGroupLeft`
   * @returns 是否成功新建;失败时调用方自己决定兜底策略
   */
  private async newEmptyGroup(command: string): Promise<boolean> {
    const ok = await this.runLayoutCommand(command);
    if (!ok) return false;
    // 仅用于排查:模型已同步却发现活动组里有标签,说明布局命令的实际效果与预期不同。
    // 注意这里只记日志、不做任何纠正动作(绕开模型滞后的误判)。
    const active = vscode.window.tabGroups.activeTabGroup;
    if (active && active.tabs.length > 0) {
      this.log(`[radian] ${command}: active group is not empty (tab model may be stale)`);
    }
    return true;
  }

  /**
   * 执行一个布局命令,并把「是否存在」缓存下来。
   * 布局只是增强手段:命令不存在/被禁用时不能影响聊天主流程,所以异常一律吞掉。
   *
   * @returns 命令是否成功执行
   */
  private async runLayoutCommand(command: string, ...args: unknown[]): Promise<boolean> {
    if (this.layoutCmdSupport.get(command) === false) return false;
    try {
      await vscode.commands.executeCommand(command, ...args);
      this.layoutCmdSupport.set(command, true);
      return true;
    } catch (err) {
      this.layoutCmdSupport.set(command, false);
      this.log(`[radian] layout command ${command} unavailable: ${String(err)}`);
      return false;
    }
  }

  /**
   * 把布局重建成“只剩非空列”的样子。
   *
   * 为什么要这个:`window.tabGroups.close(空组)` 对空组是 no-op;
   * `workbench.action.closeGroup` 又需要组是活动组,而空组常常聚焦不到 ——
   * 两条路都被实测堵死。而 `vscode.setEditorLayout` 是**官方支持的布局重建命令**,
   * 它会把多余的列直接抽掉,是唯一能确定性清掉“删不掉的空白页”的手段。
   *
   * 副作用:列内编辑器的分配会被重新排列(这就是“重建布局”的语义),
   * 所以只作为最后手段/手动命令使用。
   *
   * @returns 是否真的动了布局
   */
  private async rebuildLayoutWithoutEmptyGroups(): Promise<boolean> {
    const groups = vscode.window.tabGroups.all;
    const filled = groups.filter((g) => g.tabs.length > 0).length;
    if (filled === 0) return false;
    if (filled === groups.length) return false; // 没有空列,不用动
    if (filled === 1) {
      const ok = await this.runLayoutCommand("workbench.action.editorLayoutSingle");
      this.log(`[radian] rebuild layout → single column: ${ok ? "ok" : "failed"}`);
      return ok;
    }
    const sizes = Array.from({ length: filled }, () => ({ size: 1 / filled }));
    const ok = await this.runLayoutCommand("vscode.setEditorLayout", { orientation: 0, groups: sizes });
    this.log(`[radian] rebuild layout → ${filled} columns: ${ok ? "ok" : "failed"}`);
    return ok;
  }

  /**
   * 取得「聊天列」的列号(所有会话标签共用同一列)。
   *
   * 顺序:已解析/已存在的聊天列 → 新建一个空列 → Beside 兜底。
   * 复用同一个列,保证「新建会话」是在同一个聊天列里加标签(需求 3)。
   */
  private async acquireChatColumn(): Promise<vscode.ViewColumn> {
    let known = this.chatColumns()[0];
    // 面板已存在但列号尚未解析(模型滞后):先解析,免得又开一个新列
    if (known === undefined && this.panels.size > 0) {
      const resolved = await this.watchChatColumn();
      if (resolved !== undefined) {
        this.chatColumnHint = resolved;
        known = resolved;
      }
    }
    if (known !== undefined) return known;
    const created = await this.newEmptyGroup("workbench.action.newGroupRight");
    if (created) {
      // Active 即刚建好的空组(命令内部 activateGroup);真实列号随后由 watchChatColumn 解析
      return vscode.ViewColumn.Active;
    }
    // 命令不可用(极老的 VSCode / 被策略禁用):退回老行为,至少不会更差。
    return vscode.ViewColumn.Beside;
  }

  /**
   * 创建面板后的**一次性**布局核对:只写日志,不做任何纠正。
   *
   * 为什么要延迟:tab 模型是事件驱动的,面板刚创建时可能还没同步;
   * 为什么只做一次:之前那套「发现混合就 dispose→create」的自愈方案
   * 正是被这种滞后误判拖进了重建循环(UI 剧烈跳动),永不再用。
   */
  private verifyChatLayout(chatColumn: vscode.ViewColumn): void {
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.verifyTimer = setTimeout(() => {
      this.verifyTimer = undefined;
      if (this.disposed) return;
      const groups = vscode.window.tabGroups.all;
      const group = groups.find((g) => g.viewColumn === chatColumn);
      const others = group ? group.tabs.filter((t) => !this.isChatTab(t)) : [];
      if (others.length > 0) {
        this.log(
          `[radian] WARNING chat column ${chatColumn} also holds non-chat tabs (${others
            .map((t) => t.label)
            .join(", ")}); leaving layout untouched to avoid UI churn`,
        );
      } else {
        this.log(`[radian] chat column ${chatColumn} verified (columns: ${groups.map((g) => g.viewColumn).join(",")})`);
      }
    }, 400);
    // 不要因为这个定时器拖住扩展宿主退出
    this.verifyTimer.unref?.();
  }

  /**
   * 布局守卫:把误入「纯聊天列」的非聊天标签搬到代码列。
   *
   * 触发场景(需求 1 的第三种):焦点在聊天里,用户从资源管理器 / 快速打开里选文件,
   * VSCode 会把文件开在活动组(= 聊天列),把聊天标签顶掉。
   *
   * 为什么不会抖动:
   *  - 只处理 `e.opened` 里的标签,且只处理「这一列除聊天外没有别的东西」的情况;
   *    用户手动把聊天拖进代码组(列里本来就有别的代码标签)时完全不干预;
   *  - 只搬文件,不碰聊天面板(不 dispose、不重建);
   *  - 同一「列|标签」有 MOVE_COOLDOWN_MS 冷却 + moving 重入标志,
   *    所以即使 VSCode 又把文件开回聊天列,也不会形成高频来回搬运。
   */
  private onTabsChanged(e: vscode.TabChangeEvent): void {
    // 有标签被关掉时可能留下空组(典型:关闭 review diff 后那列就空了),
    // 顺手节流清理一次。这是“空白页”最常见的产生时机。
    if (e.closed.length > 0) this.sweepEmptyGroupsSoon();
    if (this.moving || this.disposed) return;
    for (const tab of e.opened) {
      if (this.isChatTab(tab)) continue; // 聊天标签本身:那是它该在的地方
      const group = tab.group;
      if (!group || !this.isChatColumn(group.viewColumn)) continue;
      // 只要非聊天标签落进了含聊天标签的列,就搬出去。
      // 就算这一列里本来已经有别的代码标签(聊天被合并进了代码组 / 旧版本遗留的错布局),
      // 也照样搬:用户的硬需求是「点文件不能被折叠到聊天那一列去」。
      // 搬动只动文件、不动聊天面板,并且有冷却闸门,所以不会抖。
      const key = `${group.viewColumn}|${this.tabKey(tab)}`;
      const now = Date.now();
      const last = this.moveCooldown.get(key) ?? 0;
      if (now - last < MOVE_COOLDOWN_MS) continue; // 冷却中,避免来回搬运
      if (this.moveCooldown.size > 200) this.moveCooldown.clear();
      this.moveCooldown.set(key, now);
      void this.moveTabOutOfChatColumn(tab, group.viewColumn);
    }
  }

  /** 生成搬运冷却表用的稳定键:文本类用 uri,其他用标题 */
  private tabKey(tab: vscode.Tab): string {
    const input = tab.input;
    if (input instanceof vscode.TabInputText) return input.uri.toString();
    if (input instanceof vscode.TabInputTextDiff) return `${input.original.toString()}->${input.modified.toString()}`;
    return tab.label;
  }

  /**
   * 把聊天列里的一个标签搬到代码列,然后关掉聊天列里的那个副本。
   *
   * 用「在代码列重新打开 + 关闭旧标签」而不是移动命令:
   *  - 移动命令(workbench.action.moveEditorToNextGroup)作用于「活动组的活动标签」,
   *    依赖当时的焦点状态,与 tab 事件的时序竞争,不可靠;
   *  - 重新打开是按列号寻址的,结果确定;关闭旧标签让聊天列立刻恢复干净。
   *
   * @param tab 误入聊天列的标签
   * @param from 它所在(聊天)列号,仅用于日志
   */
  private async moveTabOutOfChatColumn(tab: vscode.Tab, from: vscode.ViewColumn): Promise<void> {
    this.moving = true;
    try {
      // 竞态保护:事件里拿到的 tab 可能在异步间隙已被用户关掉
      if (!vscode.window.tabGroups.all.some((g) => g.tabs.includes(tab))) return;
      const target = await this.ensureCodeColumn();
      // 不要用 `target === from` 判重：新建编辑器组会让列号整体漂移，
      // from(事件里拿到的旧列号)可能已经过期——比如“只剩聊天列”时新建左侧代码列，
      // 聊天从 1 变成 2，而 from 还是 1，会和新的代码列号撞上，导致本应该搬的文件被放弃。
      // 改成实时再判一次“这个目标是不是聊天列”，语义才是真正想要的。
      if (target === undefined || this.isChatColumn(target)) {
        this.log(`[radian] tab "${tab.label}" opened in chat column ${from}; no code column available`);
        return;
      }
      const input = tab.input;
      if (input instanceof vscode.TabInputText) {
        this.log(`[radian] moving tab "${tab.label}" from chat column ${from} to ${target}`);
        await vscode.window.showTextDocument(input.uri, { viewColumn: target, preview: tab.isPreview });
        await vscode.window.tabGroups.close(tab, true);
      } else if (input instanceof vscode.TabInputTextDiff) {
        this.log(`[radian] moving diff tab "${tab.label}" from chat column ${from} to ${target}`);
        await vscode.commands.executeCommand("vscode.diff", input.original, input.modified, tab.label, {
          viewColumn: target,
          preview: tab.isPreview,
        });
        await vscode.window.tabGroups.close(tab, true);
      } else {
        // webview / notebook / 自定义编辑器:没有通用的重开方式,保持原样,只留日志
        this.log(`[radian] tab "${tab.label}" in chat column ${from} cannot be relocated (unsupported input)`);
      }
    } catch (err) {
      this.log(`[radian] moving tab out of chat column failed: ${String(err)}`);
    } finally {
      this.moving = false;
    }
  }

  /**
   * 把「聊天列」里的非聊天标签全部搬到代码列。
   *
   * 调用时机:聊天面板变为可见时(用户切到/打开聊天)。
   * 作用:即使布局已经被弄脏(旧版本遗留、或用户手动把文件拖进聊天列),
   * 只要用户看一眼聊天,顶在前面的文件就会被挑到代码列,聊天重新独占一列。
   *
   * 安全性:
   *  - 只搬文件,不碰聊天面板(不 dispose、不重建);
   *  - moveTabOutOfChatColumn 内部有 moving 重入标志 + 冷却闸门,
   *    搬完之后不会再触发自己,不会循环。
   */
  private async evictForeignTabsFromChatColumn(): Promise<void> {
    if (this.moving || this.disposed) return;
    const chatCols = this.chatColumns();
    if (!chatCols.length) return;
    for (const group of vscode.window.tabGroups.all) {
      if (!chatCols.includes(group.viewColumn)) continue;
      // 拷贝一份:搬运过程中 tab 列表会变
      for (const tab of [...group.tabs]) {
        if (this.isChatTab(tab)) continue;
        await this.moveTabOutOfChatColumn(tab, group.viewColumn);
      }
    }
  }

  /**
   * 锁定聊天所在的活动编辑器组(幂等)。
   *
   * 为什么要锁:从资源管理器 / Ctrl+P / 转到定义 打开文件时,VSCode 优先用
   * 「活动组」;用户正在聊天里打字时活动组就是聊天组 —— 文件就被开进聊天组,
   * 把聊天标签顶掉。锁上之后 VSCode 不会再拿新打开的文件占用这个组,
   * 折叠问题从源头消失(组头能看到锁图标)。
   *
   * 为什么必须在刚创建/刚激活聊天面板时调用:命令只作用于「活动组」。
   *
   * 副作用:组头会出现锁图标,用户右键可以手动『解锁组』。
   * 失败不报错:命令不可用/被策略禁用时只是少一层保护,守卫仍会兜底。
   */
  private async lockChatColumn(force = false): Promise<void> {
    // `workbench.action.lockEditorGroup` 只作用于【活动组】。
    // 如果调用时活动组不是聊天组(用户焦点在代码文件、或恢复/还原过程中的一瞬间),
    // 就会把**代码组**锁上 —— 那个组一旦变空既不会被 VSCode 自动回收、也关不掉,
    // 用户看到的就是“多出一个删不掉的空白页”。所以不 force 时必须先校对。
    if (!force) {
      const chatCol = this.chatColumns()[0];
      const active = vscode.window.tabGroups.activeTabGroup;
      if (chatCol === undefined || !active || active.viewColumn !== chatCol) {
        this.log(
          `[radian] skip lock: active column ${active?.viewColumn} is not the chat column ${chatCol}`,
        );
        return;
      }
    }
    const ok = await this.runLayoutCommand(LOCK_GROUP_COMMAND);
    if (ok) this.log(`[radian] chat group locked (${LOCK_GROUP_COMMAND})`);
    else this.log(`[radian] lock command unavailable; relying on the tab guard only`);
  }

  /**
   * 解锁并关闭一个“空的、被锁定的”分组。
   *
   * 没有 API 能对指定组解锁(命令只作用于活动组),只能用焦点命令逐个走过去,
   * 到达目标组后再 unlock + close。只在“普通关闭失败”时作为兜底调用,
   * 有次数上限,不会无限循环。
   *
   * @param column 目标组列号
   * @returns 是否成功关掉
   */
  private async unlockAndCloseEmptyGroup(column: vscode.ViewColumn): Promise<boolean> {
    for (let hop = 0; hop < 12; hop++) {
      const active = vscode.window.tabGroups.activeTabGroup;
      if (active && active.viewColumn === column) {
        if (active.tabs.length > 0) return false; // 已经不是空组了
        // 空组可能被锁上(锁定的组不会被自动回收,也关不掉) → 先解锁(幂等)
        await this.runLayoutCommand(UNLOCK_GROUP_COMMAND);
        const before = vscode.window.tabGroups.all.filter((g) => g.tabs.length === 0).length;
        // 关键:`vscode.window.tabGroups.close(group)` 对**空组**实测不生效,
        // 必须用 VSCode 自己的关组命令(用户在 UI 里点组头 ✕ 走的就是这个)。
        await this.runLayoutCommand("workbench.action.closeGroup");
        let after = vscode.window.tabGroups.all.filter((g) => g.tabs.length === 0).length;
        if (after >= before) {
          // 再试一次 API(有些版本反过来只认 API)
          const target = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
          if (target) await vscode.window.tabGroups.close(target, true);
          after = vscode.window.tabGroups.all.filter((g) => g.tabs.length === 0).length;
        }
        const gone = after < before;
        if (gone) {
          this.log(`[radian] close empty group ${column}: ok`);
          return true;
        }
        // 最后手段 1:给空组塞一个**未修改的临时未命名文档**(不弹保存),
        // 组非空后 tabGroups.close 就能生效。
        try {
          const doc = await vscode.workspace.openTextDocument({ content: "", language: "plaintext" });
          await vscode.window.showTextDocument(doc, { viewColumn: column, preview: true, preserveFocus: true });
          const filled = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
          if (filled) await vscode.window.tabGroups.close(filled, true);
          const finalCount = vscode.window.tabGroups.all.filter((g) => g.tabs.length === 0).length;
          if (finalCount < before) {
            this.log(`[radian] close empty group ${column}: ok (via temp doc)`);
            return true;
          }
        } catch (err) {
          this.log(`[radian] temp-doc close of empty group ${column} failed: ${String(err)}`);
        }
        // 最后手段 2:重建布局(官方 vscode.setEditorLayout)。
        // 这是唯一被证实能确定性抽掉冗余列的办法;会重新排列列内编辑器,
        // 所以只在前面所有尝试都失败时用。
        const rebuilt = await this.rebuildLayoutWithoutEmptyGroups();
        this.log(`[radian] close empty group ${column}: ${rebuilt ? "ok (layout rebuilt)" : "still present"}`);
        return rebuilt;
      }
      if (!(await this.runLayoutCommand("workbench.action.focusNextGroup"))) return false;
    }
    this.log(`[radian] could not reach empty group ${column} to close it`);
    return false;
  }

  /**
   * 空闲时顺手清一下空组(节流 2s)。
   *
   * 背景:打开 review diff / 文件时,ensureCodeColumn() 可能先新建了一列,
   * 而 VSCode 最终把 diff 开到了另一列 → 新列就成了没人用的空白组。
   * 在“打开文件/ diff”之后顺手扫一次,能把这类残留收掉。
   */
  private sweepEmptyGroupsSoon(): void {
    const now = Date.now();
    if (now - this.lastEmptySweep < 2000) return;
    this.lastEmptySweep = now;
    setTimeout(() => {
      if (!this.disposed) void this.releaseEmptiedChatGroup(true);
    }, 350);
  }

  /**
   * 关掉“重启后残留的孤儿聊天标签”与空壳编辑器组。
   *
   * 背景:面板打开时直接关窗口,VSCode 会把 webview 面板当成普通编辑器一起去恢复,
   * 但我们的面板背后是 pi 子进程 + 会话状态 —— 跨重启根本恢复不了。
   *
   * 两个拦截点:
   *  1. `onWebviewPanel:radian` 激活事件 + webview serializer → 恢复请求被主动 dispose;
   *  2. 这个方法作为兜底(时序/版本差异):清掉残留的 radian 标签,以及空出来的分组。
   *
   * 条件 `panels.size === 0` 保证不会误杀用户正在用的面板。
   */
  /**
   * 手动/定时清理编辑器布局里的冗余空列。
   *
   * 对外暴露给命令 `radian.resetLayout`:用户遇到“关不掉的空白页”时点一下就干净。
   * 流程:先常规清理 → 仍有空列则重建布局(`vscode.setEditorLayout`)。
   */
  async resetLayout(): Promise<void> {
    this.log("[radian] reset layout requested");
    await this.releaseEmptiedChatGroup(true);
    const stillEmpty = vscode.window.tabGroups.all.some((g) => g.tabs.length === 0);
    if (!stillEmpty) {
      this.log("[radian] reset layout: no empty columns left");
      return;
    }
    await this.rebuildLayoutWithoutEmptyGroups();
  }

  async closeOrphanChatTabs(): Promise<void> {
    if (this.disposed) return;
    // 1) 没有接管任何面板时,清掉残留的 radian 空壳标签
    if (this.panels.size === 0) {
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of [...group.tabs]) {
          if (!this.isChatTab(tab)) continue;
          this.log(`[radian] closing restored chat tab "${tab.label}" (session is not persisted)`);
          await vscode.window.tabGroups.close(tab, true);
        }
      }
    }
    // 2) 空组总是清 —— 包括“锁错组”留下的、删不掉的空白页。
    //    这一步不看 panels.size:即使本次已恢复会话,也把上次残留的空锁定组收拾干净。
    await this.releaseEmptiedChatGroup(true);
  }

  /**
   * 面板销毁后的收尾:把“空的、被锁定的聊天组”收拾干净。
   *
   * 背景(用户现场):我们为了让聊天不被文件顶掉,把聊天所在分组**锁上了**;
   * 而 VSCode 的 `workbench.editor.closeEmptyGroups` **不会自动回收锁定的空组**,
   * 于是关掉聊天 tab 后,那个组就变成一个空白页（里面什么都没有,只有锁图标）;
   * 它还会跟着窗口布局被持久化,重启后依旧在。
   *
   * 做法:
   *  1. 等一拍,让 tab 真的从组里移除(dispose 回调早于模型更新);
   *  2. 这个组里一个 tab 都不剩 → 用 `tabGroups.close(group)` 把整组关掉;
   *  3. 锁定可能会让第一次关闭不生效(用户也反馈过要“点几次”),所以重试两次;
   *  4. 若组里还有别的聊天 tab(例如其它会话),什么也不做。
   */
  private async releaseEmptiedChatGroup(all = false): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 80 : 200));
      if (this.disposed) return;
      const groups = vscode.window.tabGroups.all;
      // 默认只关“聊天列”变空的那个;启动清理时传 all=true,
      // 连上次会话遗留的（无法识别来源的）空组一起清掉。
      const targets = groups.filter((g) => g.tabs.length === 0 && (all || g.viewColumn === this.chatColumnHint));
      if (!targets.length) return;
      // 只剩一个分组时不关(编辑器区至少要留一组)
      if (groups.length - targets.length < 1) return;
      for (const group of targets) {
        const column = group.viewColumn;
        this.log(`[radian] closing emptied chat group (column ${column})`);
        await vscode.window.tabGroups.close(group, true);
        // 锁定的组可能关不掉(用户反馈“空白页删不掉”)：走过去解锁再关
        if (vscode.window.tabGroups.all.some((g) => g.viewColumn === column)) {
          await this.unlockAndCloseEmptyGroup(column);
        }
      }
    }
  }

  private createPanel(id: string, column: vscode.ViewColumn): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(CHAT_VIEW_TYPE, "Untitled", column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.extensionUri],
    });
    return this.attachPanel(id, panel);
  }

  /**
   * 把面板接到本扩展的消息路由与布局逻辑上。
   *
   * “新建的” 和 “VSCode 重启时恢复出来的” 面板走同一套接线,只是创建入口不同。
   * 关键点:这里**立即**重设 webview.html —— 恢复出来的面板内容是空的,
   * 不马上填就会先闪一下空白(用户看到的“一闪而过”)。
   *
   * @param id 会话 tab id
   * @param panel 新建或恢复出来的面板
   * @returns 同一个 panel(方便链式使用)
   */
  private attachPanel(id: string, panel: vscode.WebviewPanel): vscode.WebviewPanel {
    panel.iconPath = this.themeIcon();
    panel.webview.html = this.renderHtml(panel.webview);
    panel.webview.onDidReceiveMessage((m: WebviewMessage) => void this.route(m, id));
    panel.onDidDispose(() => {
      this.panels.delete(id);
      this.ready.delete(id);
      this.onPanelClosed?.(id);
      // 锁定过的组不会因为变空而被 VSCode 自动回收 —— 主动收拾,避免留下空白页
      void this.releaseEmptiedChatGroup();
    });
    panel.onDidChangeViewState((e) => {
      if (!e.webviewPanel.visible) return;
      this.onPanelVisible?.(id);
      // 每次被看见都确保该组是锁定的(幂等):恢复出来的面板、或用户手动解过锁的情况
      void this.lockChatColumn();
      // 聊天被看见时顺便把聊天列里的异物挑走(幂等 + 无循环)
      void this.evictForeignTabsFromChatColumn();
    });
    this.panels.set(id, panel);
    return panel;
  }

  /**
   * 接管 VSCode 重启时恢复出来的面板。
   *
   * 为什么要接管而不是丢掉重开:丢掉会先闪一下空壳再关掉(用户反馈的“一闪而过 + 空白页”)。
   * 接管后这个面板就是正常会话面板,前端会立即加载,再由宿主 resync 回放上一个会话的内容。
   *
   * @param id 新建的会话 tab id(由 extension 侧刚创建)
   * @param panel VSCode 恢复出来的面板(位置/分组已由 VSCode 保留)
   */
  adoptPanel(id: string, panel: vscode.WebviewPanel): void {
    const column = panel.viewColumn;
    this.attachPanel(id, panel);
    // 恢复出来的列就是聊天列:直接记下,省一次轮询
    if (column !== undefined && column >= vscode.ViewColumn.One) this.chatColumnHint = column;
    this.log(`[radian] adopted restored panel ${id} (column ${column})`);
  }

  /**
   * 打开(或显示)某个会话的编辑器标签。
   *
   * 现在是「异步 + 串行」的:先确保有一个独占的聊天列(必要时用布局命令新开一个空列),
   * 再在这个空组里创建面板。首次调用会多一次命令往返,但换来的是确定的布局。
   *
   * 由于面板创建会晚一个 tick,调用方(activateTab)随后立刻发起的 resync 可能落空 ——
   * 这没关系:webview 挂载后会 postMessage({type:"ready"}),那里会重新 resync 一次完整状态。
   */
  openPanel(id: string): void {
    const existing = this.panels.get(id);
    if (existing) {
      existing.reveal(undefined, true);
      return;
    }
    // 创建中:同一 id 的重复请求直接忽略,避免重复建面板
    if (this.creating.has(id)) return;
    this.creating.add(id);
    this.layoutQueue = this.layoutQueue
      .then(async () => {
        try {
          if (this.disposed) return;
          const already = this.panels.get(id);
          if (already) {
            already.reveal(undefined, true);
            return;
          }
          const column = await this.acquireChatColumn();
          const panel = this.createPanel(id, column);
          // 保留这行调试日志(排查布局问题时是唯一的线索)。
          // 注意:实测 `panel.viewColumn` 会给出 undefined 或与真实列不符的值,
          // 它只能当日志看,绝不能当列号用(真列号见下面 resolved 那一行)。
          this.log(`[radian] panel ${id} opened in column ${panel.viewColumn}`);
          // 立刻锁住聊天组(命令作用于「活动组」,此刻活动组就是刚建好的聊天组)。
          // 这是“点文件不会折叠聊天”的**根本**手段,守卫只当兜底。
          await this.lockChatColumn(true); // 刚建好的空组就是活动组,可以直接锁
          // 在同一个串行回合里把「聊天列的真实列号」解析出来:
          //  - 后续会话据此复用同一个列,不会因为 tab 模型滞后又开一个新列;
          //  - 文件/diff 的代码列判断也有了可靠依据(不会误把聊天列当代码列)。
          if (this.chatColumnHint === undefined) {
            const resolved = await this.watchChatColumn();
            if (resolved !== undefined) {
              this.chatColumnHint = resolved;
              // 把实测到的 viewType 也打出来:将来 VSCode 改前缀时,这行日志能直接定位问题
              const chatTab = vscode.window.tabGroups
                .all.find((g) => g.viewColumn === resolved)
                ?.tabs.find((t) => this.isChatTab(t));
              const viewType = chatTab && chatTab.input instanceof vscode.TabInputWebview ? chatTab.input.viewType : "?";
              this.log(`[radian] chat column resolved: ${resolved} (viewType=${viewType})`);
              // 只做一次的布局核对(纯日志,不做任何纠正动作)
              this.verifyChatLayout(resolved);
              // 同一时刻的一次性清理:如果这个新聊天列里已经有非聊天标签
              // (极小概率的竞态:文件恰好在面板创建的几个毫秒内被打开),
              // 把文件搬到代码列。只搬文件、不碰面板,且全程只做这一轮。
              const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === resolved);
              for (const tab of group?.tabs ?? []) {
                if (!this.isChatTab(tab)) void this.moveTabOutOfChatColumn(tab, resolved);
              }
            } else {
              this.log(`[radian] chat column not resolved yet (tab model lag); relying on tabGroups`);
            }
          }
          // 一致性自检(只在多于一个面板时):聊天应该只在一列。
          // 若锁定组导致新会话面板落在了别的列(变成两列都算聊天),
          // 就解锁那个组,回退到“守卫搬文件”的降级模式——不重建任何面板,不抖动。
          const cols = this.chatColumns();
          if (cols.length > 1) {
            this.log(
              `[radian] WARNING chat spans ${cols.length} columns (${cols.join(",")}); unlocking the chat group to stay predictable`,
            );
            await this.runLayoutCommand(UNLOCK_GROUP_COMMAND);
          }
        } finally {
          this.creating.delete(id);
        }
      })
      .catch((err) => {
        this.creating.delete(id);
        this.log(`[radian] panel ${id} creation failed: ${String(err)}`);
      });
  }

  reveal(id?: string): void {
    const target = id ?? this.activeId;
    if (target) this.panels.get(target)?.reveal(undefined, true);
  }

  /** Toolbar / palette: reveal the active session tab, or start one. */
  open(): void {
    // 入口(状态栏/编辑器工具栏/命令):**优先显示当前会话**,没有任何会话时才新建。
    // 以前是“面板没开就 newTab”,于是启动时那个后台 tab 永远没人显示(僵尸 tab);
    // 而它又会在用户关掉会话时被激活 → 凭空冒出一个空白对话框。
    if (this.activeId && this.wired.has(this.activeId)) this.openPanel(this.activeId);
    else this.onTabAction?.({ type: "newTab" });
  }

  /** 某个会话是否已经有可见面板(供外部决定要不要 reveal,避免凭空创建面板) */
  hasPanel(id: string): boolean {
    return this.panels.has(id);
  }

  /** Toolbar toggle: hide the visible panel, else reveal/start. */
  toggle(): void {
    const p = this.activeId ? this.panels.get(this.activeId) : undefined;
    if (p?.visible) p.dispose();
    else this.open();
  }

  postTo(id: string, m: HostMessage): void {
    void this.panels.get(id)?.webview.postMessage(m);
  }

  post(m: HostMessage): void {
    if (this.activeId) this.postTo(this.activeId, m);
  }

  /** Full state replay into one panel: ready AND tab activation. */
  resync(id: string): void {
    const w = this.wired.get(id);
    if (!w) return;
    const c = w.controller;
    this.postTo(id, {
      type: "init",
      config: w.getConfig(),
      state: c?.state ?? "missing",
      detail: c?.detail ?? (w.cwd ? undefined : "Open a workspace folder to use Radian."),
      model: c?.model,
      sessionName: c?.sessionName,
      // 这个会话的实际工作目录（就是建 tab 时传给 controller 的那个值）。
      // 空窗口时它来自 `radian.lastCwd`，用户看不到具体路径就不知道 pi 会改哪个项目。
      cwd: w.cwd,
      // 用 workspaceFolders 而不是 folders 消息：和 cwd 同源，一起下发不会有时序问题
      hasWorkspace: (vscode.workspace.workspaceFolders?.length ?? 0) > 0,
    });
    if (c) {
      // 认证状态必须重放：`checkAuth()` 在 start() 里是 void 调的，
      // 探测结果往往比 webview 的 ready 早到 —— 那时 post 出去没人接，
      // 于是“重启 VS Code 后第一次打开插件”永远看不到提示（用户实际反馈）。
      if (c.authStatus) this.postTo(id, { type: "authStatus", ...c.authStatus });
      this.postTo(id, { type: "reset", messages: c.messages });
      this.postTo(id, { type: "toolsSync", tools: [...c.tools.values()] });
      this.postTo(id, { type: "queue", ...c.queue });
      this.postTo(id, { type: "runState", running: c.state === "running" });
      if (c.stats) this.postTo(id, { type: "stats", ...c.stats });
      this.postTo(id, { type: "models", models: c.models, currentId: c.currentModelId });
      this.postTo(id, { type: "thinkingLevels", levels: c.thinkingLevels, current: c.thinkingLevel });
      this.postTo(id, { type: "sessionFlags", ...c.flags });
      this.postTo(id, { type: "commands", commands: c.commands });
      w.refreshFolders?.();
      if (w.diff) this.postTo(id, { type: "changedFiles", files: w.diff.changedRelPaths() });
      for (const r of w.permissions?.all() ?? []) this.postTo(id, { type: "permissionRequest", request: r });
      w.permissions?.postConfig();
    }
  }

  /** Prefill the active panel's input; queues until its webview is ready. */
  sendPrefill(text: string): void {
    const id = this.activeId;
    if (id && this.panels.has(id) && this.ready.has(id)) {
      this.postTo(id, { type: "prefill", text });
      this.reveal(id);
      return;
    }
    this.pendingPrefills.push(text);
    if (id) this.openPanel(id);
  }

  /** In-panel confirmation card (replaces native modals for style consistency). */
  askConfirm(title: string, message: string, opts?: { danger?: boolean; confirmLabel?: string }): Promise<boolean> {
    const id = `confirm-${++this.confirmCounter}`;
    return new Promise((resolve) => {
      this.confirmPending.set(id, resolve);
      this.post({ type: "confirmRequest", id, title, message, danger: opts?.danger, confirmLabel: opts?.confirmLabel });
      this.reveal();
    });
  }

  private pinsFile(w: Wired): string {
    return path.join(w.statusFile ? path.dirname(w.statusFile) : os.homedir(), "pinned-sessions.json");
  }

  private async route(m: WebviewMessage, id: string): Promise<void> {
    const w = this.wired.get(id);
    if (!w) {
      // 面板还在、但对应 tab 已被注销时，消息会到这里。以前是静默丢弃，
      // 表现为“前端日志显示发出去了，界面毫无反应”，无从排查 —— 现在至少留痕。
      if (m.type === "send") {
        this.log(`[radian] dropped send from unknown tab ${id} (known: ${[...this.wired.keys()].join(", ") || "none"})`);
      }
      return;
    }
    switch (m.type) {
      case "ready": {
        this.ready.add(id);
        this.resync(id);
        for (const text of this.pendingPrefills.splice(0)) this.postTo(id, { type: "prefill", text });
        for (const images of this.pendingAttach.splice(0)) this.postTo(id, { type: "attachImages", images });
        break;
      }
      case "send": {
        // 诊断：这条链路一旦断掉（controller 缺失 / pi 未启动 / prompt 失败），
        // 输出频道里必须能看到断在哪一步。
        this.log(`[radian] send ← ${id}: len=${m.text.length} images=${m.images?.length ?? 0} controller=${!!w.controller}`);
        if (!w.controller) break;
        // 内置斜杠命令（/compact、/model…）：pi 的 get_commands 不含它们，
        // 也不能通过 prompt 执行（发了只会当普通文本喂给模型）→ 宿主自己实现。
        const builtin = parseBuiltinCommand(m.text);
        if (builtin && (await this.runBuiltinCommand(builtin, w, id))) break;
        if (m.text.startsWith("!")) {
          await w.controller.runBash(m.text.slice(1));
          break;
        }
        let text = m.text;
        if (m.attachContext) {
          const includeOpen = vscode.workspace.getConfiguration("radian").get<boolean>("includeOpenEditors", false);
          const ctx = buildEditorContext(includeOpen);
          if (ctx) text = `${ctx}\n\n${text}`;
          // 诊断日志：用户反馈「开关开着却没带上文件」时，一眼能分清是
          // 「没有可带的编辑器」还是「带上了但模型没用」。
          this.log(
            ctx
              ? `[radian] context: attached ${ctx.split("\n")[0]}`
              : "[radian] context: no file editor to attach (no visible text editor)",
          );
        } else {
          this.log("[radian] context: attachContext=false, sending bare prompt");
        }
        await w.controller.send(text, m.images, m.behavior);
        break;
      }
      case "abort":
        await w.controller?.abort();
        break;
      case "newSession":
      case "newTab":
        this.onTabAction?.({ type: "newTab" });
        break;
      case "switchTab":
      case "closeTab":
        this.onTabAction?.(m);
        break;
      case "restart":
        await w.controller?.restart();
        break;
      case "clearQueue":
        await w.controller?.clearQueue();
        break;
      case "removeQueued":
        await w.controller?.removeQueued(m.kind, m.index);
        break;
      case "permissionResponse":
        w.permissions?.answer(m.id, m.allowed);
        break;
      case "alwaysAllow":
        w.permissions?.answer(m.id, true, true);
        break;
      case "setPermissionMode": {
        if (!w.permissions) break;
        if (m.mode === "fullAuto") {
          const ok = await this.askConfirm(
            "Enable full-auto?",
            "pi will execute tools (bash / write / edit) in this workspace without asking.",
            { danger: true, confirmLabel: "Enable full-auto" },
          );
          if (!ok) {
            w.permissions.postConfig();
            break;
          }
        }
        w.permissions.applyMode(m.mode);
        break;
      }
      case "mentionQuery": {
        const files = await w.fileIndex.search(m.query);
        this.postTo(id, { type: "mentions", query: m.query, files });
        break;
      }
      case "openFile": {
        if (!w.cwd) break;
        const uri = vscode.Uri.file(m.path.startsWith("/") || /^[A-Za-z]:/.test(m.path) ? m.path : `${w.cwd}/${m.path}`);
        // 异步取代码列:如果当前只剩聊天一列,ensureCodeColumn 会先开一个空列,
        // 保证文件绝不落进聊天列(聊天标签不会被顶掉)。
        void this.ensureCodeColumn()
          .then((column) => vscode.window.showTextDocument(uri, { preview: true, viewColumn: column }))
          .then(() => this.sweepEmptyGroupsSoon())
          .then(undefined, (err) => this.log(`[radian] openFile failed: ${String(err)}`));
        break;
      }
      case "openDiff":
        await w.diff?.openDiff(m.toolCallId);
        this.sweepEmptyGroupsSoon();
        break;
      case "openChangedFile":
        await w.diff?.openChanged(m.path, m.mode);
        this.sweepEmptyGroupsSoon();
        break;
      case "setAutoContext":
        w.setAutoContext(m.value);
        this.postTo(id, { type: "config", config: w.getConfig() });
        break;
      case "showLogs":
        w.showLogs();
        break;
      case "openHistory": {
        if (!w.controller || !w.cwd) break;
        const sessions = await listSessions(w.cwd);
        const pins = readPins(this.pinsFile(w));
        const marked = sessions
          .map((s) => ({ ...s, pinned: pins.includes(s.path) }))
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.mtime - a.mtime);
        this.postTo(id, { type: "sessionList", sessions: marked, currentPath: w.controller.sessionFile });
        break;
      }
      case "pinSession": {
        togglePin(this.pinsFile(w), m.path);
        if (w.controller && w.cwd) {
          const sessions = await listSessions(w.cwd);
          const pins = readPins(this.pinsFile(w));
          const marked = sessions
            .map((s) => ({ ...s, pinned: pins.includes(s.path) }))
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.mtime - a.mtime);
          this.postTo(id, { type: "sessionList", sessions: marked, currentPath: w.controller.sessionFile });
        }
        break;
      }
      case "requestTree":
        await w.controller?.tree();
        break;
      case "loadEarlier":
        // 前端只报“我手里最早的是哪条”，算区间的事交给 host —— 它才知道
        // `this.messages` 的完整内容（前端只有窗口）。
        w.controller?.loadEarlier(m.before);
        break;
      case "forkAt": {
        const text = m.edit ? await w.controller?.editResend(m.entryId) : await w.controller?.forkAt(m.entryId);
        /**
         * fork **也**要回填，不只是 edit+resend。
         *
         * pi 的 `runtimeHost.fork()` 返回值里带 `selectedText`（那条提问的原文），
         * TUI 里紧接着就 `editor.setText(result.selectedText)` —— 这个字段存在的
         * 唯一目的就是回填。以前这里写成 `if (m.edit && text)`，于是 fork 完之后
         * 输入框空空如也，用户还得回头翻自己刚才问的是什么（用户实测反馈）。
         */
        if (text) this.postTo(id, { type: "prefill", text });
        // 回执：树面板据此把 spinner 换回按钮。
        // `ok` 用「拿到了文本」判断 —— 被扩展取消时 editResend/forkAt 返回 undefined，
        // 界面上表现成「什么都没发生」，但至少 spinner 会停。
        this.postTo(id, { type: "forkResult", entryId: m.entryId, kind: m.edit ? "edit" : "fork", ok: text !== undefined });
        break;
      }
      case "rewindTo": {
        // `summarize` 由树面板的勾选框决定（默认 false）：true 时 pi 会给被离开的
        // 分支生成摘要并挂到新分支上，代价是多一次 LLM 调用。
        const text = await w.controller?.rewindTo(m.entryId, m.endId, m.summarize);
        // 说明文案统一由 controller 发（它会区分“带摘要 / 不带摘要 / 失败”），
        // 这里只发回执清 spinner —— 否则界面上会出现两条重复提示。
        this.postTo(id, { type: "forkResult", entryId: m.entryId, kind: "rewind", ok: text !== undefined });
        break;
      }
      case "exportSession":
        await this.exportSession(m.format, w);
        break;
      case "requestModels":
        await w.controller?.refreshModels();
        break;
      case "setModel":
        await w.controller?.setModel(m.provider, m.modelId);
        break;
      case "setThinking":
        await w.controller?.setThinking(m.level);
        break;
      case "requestCommands":
        await w.controller?.refreshCommands();
        break;
      case "compact":
        await w.controller?.compact();
        break;
      case "setFlags":
        await w.controller?.setFlags(m);
        break;
      case "renameSession":
        await w.controller?.renameSession(m.name);
        break;
      case "switchFolder":
        w.switchFolder?.(m.path);
        break;
      case "retry":
        await w.controller?.retryLast();
        break;
      case "editMessage": {
        const text = await w.controller?.editMessage(m.id);
        if (text) this.postTo(id, { type: "prefill", text });
        break;
      }
      case "rerunBash":
        await w.controller?.runBash(m.command);
        break;
      case "requestChanges": {
        if (w.diff) this.postTo(id, { type: "fileVersions", files: w.diff.versionsFor() });
        break;
      }
      case "openExternal":
        if (/^https?:\/\//i.test(m.url)) void vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
      case "pickFiles": {
        const picks = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: "Attach" });
        if (picks?.length) {
          const paths = picks.slice(0, 10).map((u) => u.fsPath);
          if (this.ready.has(id)) this.postTo(id, { type: "attachFiles", paths });
        }
        break;
      }
      case "pickImages": {
        const picks = await vscode.window.showOpenDialog({
          canSelectMany: true,
          openLabel: "Attach",
          filters: { Images: ["png", "jpg", "jpeg", "gif", "webp"] },
        });
        if (!picks?.length) break;
        const images: { data: string; mimeType: string }[] = [];
        for (const uri of picks.slice(0, 5)) {
          try {
            const buf = await vscode.workspace.fs.readFile(uri);
            if (buf.byteLength > 5 * 1024 * 1024) continue;
            const ext = uri.path.split(".").pop()?.toLowerCase() ?? "png";
            const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/png";
            images.push({ data: Buffer.from(buf).toString("base64"), mimeType: mime });
          } catch {
            /* skip unreadable */
          }
        }
        if (images.length) {
          if (this.ready.has(id)) this.postTo(id, { type: "attachImages", images });
          else this.pendingAttach.push(images);
        }
        break;
      }
      case "requestPiStatus": {
        let tools: { name: string; exposure: string; readOnly: boolean }[] = [];
        let extensions: { path: string; scope?: string; commands: string[] }[] = [];
        if (w.statusFile) {
          try {
            const raw = JSON.parse(await fs.promises.readFile(w.statusFile, "utf8")) as {
              tools?: typeof tools;
              extensions?: typeof extensions;
            };
            tools = raw.tools ?? [];
            extensions = raw.extensions ?? [];
          } catch {
            /* not written yet */
          }
        }
        this.postTo(id, { type: "piStatus", tools, extensions });
        break;
      }
      case "switchSession":
        await w.controller?.switchSession(m.path);
        break;
      case "deleteSession": {
        // Confirmation happens inline in the history overlay (webview).
        try {
          await fs.promises.unlink(m.path);
          invalidateSessions();
        } catch (err) {
          void vscode.window.showErrorMessage(`Radian: delete failed: ${String(err)}`);
        }
        if (w.controller && w.cwd) {
          const sessions = await listSessions(w.cwd);
          this.postTo(id, { type: "sessionList", sessions, currentPath: w.controller.sessionFile });
        }
        break;
      }
      case "copyText":
        void vscode.env.clipboard.writeText(m.text);
        break;
      case "clientLog":
        // webview 的前端诊断(滚动/粘底)。写到同一个输出频道,方便用户直接反馈日志。
        this.log(`[radian:ui] ${m.text}`);
        break;
      case "confirmResponse": {
        const resolve = this.confirmPending.get(m.id);
        if (resolve) {
          this.confirmPending.delete(m.id);
          resolve(m.confirmed);
        }
        break;
      }
      case "undoChange": {
        if (!w.diff || !w.cwd) break;
        const target = w.diff.pathFor(m.toolCallId);
        if (!target) break;
        const rel = path.relative(w.cwd, target) || path.basename(target);
        const ok = await this.askConfirm(
          "Undo this pi change?",
          `${rel} will be restored to its pre-change content (deleted if pi created it).`,
          { danger: true, confirmLabel: "Undo" },
        );
        if (!ok) break;
        try {
          const done = await w.diff.restore(m.toolCallId);
          this.postTo(id, {
            type: "system",
            kind: done ? "info" : "error",
            text: done ? `Restored ${rel} to pre-change content.` : `No snapshot for ${rel}.`,
          });
        } catch (err) {
          this.postTo(id, { type: "system", kind: "error", text: `Undo failed: ${String(err)}` });
        }
        break;
      }
      case "openSettings": {
        // 打开设置页并定位到具体项（VS Code 的 openSettings 支持 query 精确跳转）
        void vscode.commands.executeCommand("workbench.action.openSettings", m.query);
        break;
      }
      case "openFolder": {
        const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: "Open Folder" });
        if (pick?.[0]) void vscode.commands.executeCommand("vscode.openFolder", pick[0], false);
        break;
      }
    }
  }

  /** G4: HTML via pi export_html; Markdown built client-side and saved. */
  /**
   * 执行一条内置斜杠命令。
   *
   * 决策在共享层（`planBuiltinCommand`，纯函数、可单测），这里只负责把意图变成动作：
   * 调 controller 方法 / 找模型 / 导出 / 发一条提示。
   *
   * @param cmd 解析结果（name + args）
   * @param w 当前会话的接线（要 controller 发 RPC、要 vscode 弹保存框）
   * @returns 是否已处理（false = 交给普通消息流程）
   */
  private async runBuiltinCommand(cmd: { name: string; args: string }, w: Wired, id: string): Promise<boolean> {
    const plan = planBuiltinCommand(cmd.name, cmd.args);
    const c = w.controller;
    if (!plan || !c) return false;
    /** 统一的“已执行”回执：否则界面毫无变化，用户会以为命令没生效 */
    const ack = (text: string): void => {
      this.postTo(id, { type: "system", kind: "info", text });
    };

    switch (plan.kind) {
      case "call":
        await c[plan.method]();
        ack(`Ran /${cmd.name}`);
        return true;
      case "setModel": {
        const q = plan.query.toLowerCase();
        const hit =
          c.models.find((mo) => mo.id === plan.query) ??
          c.models.find((mo) => mo.name.toLowerCase() === q) ??
          c.models.find((mo) => mo.name.toLowerCase().includes(q) || mo.id.toLowerCase().includes(q));
        if (!hit) {
          this.postTo(id, {
            type: "system",
            kind: "error",
            text: `No model matches "${plan.query}". Available: ${c.models.map((mo) => mo.name).join(", ") || "(none)"}`,
          });
          return true;
        }
        await c.setModel(hit.provider, hit.id);
        ack(`Model → ${hit.name}`);
        return true;
      }
      case "setThinking":
        await c.setThinking(plan.level);
        ack(`Thinking level → ${plan.level}`);
        return true;
      case "export":
        await this.exportSession(plan.format, w);
        ack(`Ran /export ${plan.format}`);
        return true;
      case "notice":
        ack(plan.text);
        return true;
      default:
        return false;
    }
  }

  private async exportSession(format: "html" | "markdown", w: Wired): Promise<void> {
    if (!w.controller) return;
    try {
      if (format === "html") {
        const p = await w.controller.exportHtml();
        if (p) void vscode.env.openExternal(vscode.Uri.file(p));
        else void vscode.window.showWarningMessage("Radian: export_html returned no path.");
        return;
      }
      const md = await w.controller.exportMarkdown();
      if (!md) return;
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${w.cwd ?? os.homedir()}/pi-session.md`),
        filters: { Markdown: ["md"] },
      });
      if (!target) return;
      await fs.promises.writeFile(target.fsPath, md, "utf8");
      void vscode.window.showInformationMessage(`Radian: session exported to ${target.fsPath}`);
    } catch (err) {
      void vscode.window.showErrorMessage(`Radian: export failed: ${String(err)}`);
    }
  }

  private themeIcon(): vscode.Uri {
    const light = vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light;
    return vscode.Uri.joinPath(this.extensionUri, "media", light ? "radian-light.svg" : "radian-dark.svg");
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = makeNonce();
    // 只有一套 UI（Vue 3）。产物名固定，不再从 `radian.ui` 里选。
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css"));
    const csp = [
      `default-src 'none'`,
      `script-src 'nonce-${nonce}'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>Radian</title>
</head>
<body>
<div id="root"><div style="padding:16px;color:var(--vscode-descriptionForeground)">Loading Radian… (if this stays, run Developer: Reload Window and check the Radian output channel)</div></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/**
 * CSP 的 per-load nonce。
 *
 * 必须用密码学随机源：`Math.random()` 是可预测的（V8 的 xorshift128+，观察到
 * 几个连续输出就能推出后续），而 nonce 的作用是「只有我注入的这段脚本能执行」——
 * 可预测的 nonce 等于把这道门锁交给对手。16 字节 = 32 位十六进制，与原来的
 * 长度一致，`script-src 'nonce-…'` 的格式不用改。
 */
function makeNonce(): string {
  return randomBytes(16).toString("hex");
}