/**
 * Extension entry point. Multi-tab: each tab owns a pi process (controller),
 * a DiffStore and a Permissions instance; the webview tab strip switches the
 * active one. Folder switch rebuilds the whole pool.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { ChatViewProvider, Wired } from "./host/chatViewProvider";
import { buildSelectionPrompt, FileIndex } from "./host/context";
import { Controller, ControllerConfig } from "./host/controller";
import { DIFF_SCHEME, DiffStore, PROPOSED_SCHEME } from "./host/diff";
import { configPath } from "./host/permissionConfig";
import { Permissions } from "./host/permissions";
import { StatusBar } from "./host/statusBar";
import { resolveStartCwd } from "./host/workdir";

interface Tab {
  id: string;
  label: string;
  controller: Controller;
  diff: DiffStore;
  permissions: Permissions;
  /**
   * 恢复该 tab 时使用的会话文件(仅重启恢复流程会设置)。
   *
   * 用途:pi 进程刚启动、还没 `applyState` 时 `controller.sessionFile` 是 undefined,
   * 若此时持久化就会把记录里的会话路径抹掉,下次重启就再也接不回这个会话了 ——
   * 所以持久化时用 `sessionFile ?? restoreSession` 兜底。
   */
  restoreSession?: string;
}

let tabs: Tab[] = [];
let activeId: string | undefined;
let statusBar: StatusBar | undefined;
let output: vscode.OutputChannel | undefined;
const logLines: string[] = [];
const LOG_CAP = 5000;
let tabCounter = 0;
const closing = new Set<string>();

const activeTab = (): Tab | undefined => tabs.find((t) => t.id === activeId);

function readConfig(): ControllerConfig {
  const cfg = vscode.workspace.getConfiguration("radian");
  return {
    piPath: cfg.get<string>("piPath", ""),
    continueSession: cfg.get<boolean>("continueSession", false),
    autoAttachContext: cfg.get<boolean>("autoAttachContext", true),
    autoCompaction: cfg.get<boolean>("autoCompaction", true),
    autoRetry: cfg.get<boolean>("autoRetry", true),
    steeringMode: cfg.get<string>("steeringMode", "one-at-a-time"),
    autoRestart: cfg.get<boolean>("autoRestart", true),
    autoTitle: cfg.get<boolean>("autoTitle", true),
  };
}

function log(s: string): void {
  output?.append(s);
  for (const line of s.split("\n")) {
    if (line) logLines.push(line.slice(0, 2000));
  }
  if (logLines.length > LOG_CAP) logLines.splice(0, logLines.length - LOG_CAP);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel("Radian");
  statusBar = new StatusBar();
  const provider = new ChatViewProvider(context.extensionUri, (line) => log(`${line}\n`));
  /**
   * 重启恢复用的持久化记录。
   *
   * 为什么要存 `sessionFile`:
   *  以前的恢复流程只接管**第一个**面板,并且统一用 `--continue`(接“最近那个会话”)。
   *  于是“开了两个不同会话 → 重启” 会变成**两个面板抢同一个会话**:
   *  用户看到的是“两个会话变成一个”,切到另一个还会把前一个顶掉。
   *  现在每个 tab 记下自己的会话文件,恢复时用 `switch_session` 精确接回各自的会话。
   */
  const OPEN_TABS_KEY = "radian.openTabs";
  interface OpenTabRecord {
    /** 该会话所属工作目录 */
    cwd: string;
    /** pi 会话文件绝对路径(可能还没生成,例如刚新建就退出) */
    sessionFile?: string;
    /** 标签标题(仅用于日志/兼容,真正标题由 pi 的 sessionName 决定) */
    label?: string;
  }
  /** 读出上次退出时打开的会话列表(顺序 = 面板恢复顺序) */
  const savedTabs = (): OpenTabRecord[] => context.workspaceState.get<OpenTabRecord[]>(OPEN_TABS_KEY, []);
  let persistTimer: NodeJS.Timeout | undefined;
  /** 真正写盘：把当前会话池序列化进 workspaceState */
  const writeTabs = (): void => {
    const recs: OpenTabRecord[] = tabs.map((t) => ({
      cwd: t.controller.cwd,
      // 优先用 pi 报上来的真实会话文件;进程还没就绪时退回恢复时记下的那个
      sessionFile: t.controller.sessionFile ?? t.restoreSession,
      label: t.label,
    }));
    void context.workspaceState.update(OPEN_TABS_KEY, recs);
  };
  /**
   * 持久化当前会话池。
   *
   * @param immediate true = 立即同步写入（建标签/关标签这种低频、且不能丢的时机）;
   *        false = 节流 300ms（`sessionFile` / `label` 会随着流式事件频繁变化，合并写入）
   *
   * 为什么要分两种：VSCode 可能被快速关掉，若只在节流器里写，
   * 最后一次变更（比如刚建第二个标签）可能还没落盘就退出了 —— 下次启动就“无从恢复”。
   */
  const persistTabs = (immediate = false): void => {
    if (immediate) {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = undefined;
      }
      writeTabs();
      return;
    }
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = undefined;
      writeTabs();
    }, 300);
  };
  context.subscriptions.push({
    dispose: () => {
      if (persistTimer) clearTimeout(persistTimer);
    },
  });
  const fileIndex = new FileIndex();

  const storageDir = context.storageUri?.fsPath ?? context.globalStorageUri.fsPath;
  const folderStorage = (cwd: string): string =>
    path.join(storageDir, "perm", createHash("sha1").update(cwd).digest("hex").slice(0, 10));

  // Diff providers delegate to the ACTIVE tab's store.
  const diffProxy: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: (uri) => activeTab()?.diff.provideTextDocumentContent(uri) ?? "",
  };
  context.subscriptions.push(
    output,
    statusBar,
    { dispose: () => provider.dispose() },
    { dispose: () => tabs.forEach((t) => void t.controller.dispose()) },
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffProxy),
    vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, diffProxy),
  );

  // VSCode 重启时会尝试恢复上次打开的 webview 面板。
  // 我们的面板背后是 pi 子进程,进程本身无法跨重启存活,但**会话可以恢复**:
  // 每个恢复出来的面板按顺序对应一条持久化记录,用 `switch_session` 精确接回**自己的**会话。
  // (旧实现把所有面板都 `--continue` 到“最近会话”,多个会话会互相覆盖成一个)
  /**
   * 重启恢复：**严格一对一**把恢复出的面板接回它自己的会话。
   *
   * 历史教训（两次真实事故）：
   *   1. 早期所有面板都用 `--continue`，两个会话被恢复成同一个；
   *   2. 记录数量少于面板数量时，多余的面板会静默新建“空白会话”，
   *      但 VSCode 保留了旧标题 —— 用户看到两个同名标签，其中一个内容为空。
   * 所以现在的规则是：
   *   - 有记录 → 按标题匹配（匹配不上按顺序取），用 `--session <file>` 精确恢复；
   *   - 记录里的会话文件已被删除 → **关掉该面板**（不猜）；
   *   - 记录已用完（面板比记录多）→ **关掉该面板**并记日志（不新建空会话）；
   *   - 完全没有记录（旧版本升级）→ 只有第一个面板用 `--continue` 接最近会话，其余关掉。
   */
  const savedRecords = [...savedTabs()];
  const pendingRestore = [...savedRecords];
  /** 本次激活已处理的面板数量（用于“旧版本升级”兜底只放行第一个） */
  let restoredCount = 0;

  /**
   * 恢复期间给每个 tab 递增的启动延迟（毫秒）。
   *
   * 为什么要错开：多个面板的 `deserialize` 是并发调用的，每个都会起一个 pi 子进程。
   * 同时 spawn N 个 pi（外加版本探测）在 Windows 上很容易排队甚至失败，
   * 表现为「多标签重启后某个会话偶尔起不来」。错开 600ms 足以让它们排成队。
   */
  let restoreBootDelay = 0;

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer("radian", {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
        restoredCount += 1;
        const restoredTitle = panel.title;

        /** 本次要恢复的记录；undefined 表示“无法确定它属于哪个会话” */
        let rec: OpenTabRecord | undefined;
        if (pendingRestore.length > 0) {
          // 优先按标题匹配：VSCode 会持久化 panel.title，而标题就是会话名
          let idx = pendingRestore.findIndex((r) => r.label && r.label === restoredTitle);
          if (idx < 0) idx = 0;
          rec = pendingRestore.splice(idx, 1)[0];
          log(`restore: panel "${restoredTitle}" → record "${rec.label ?? "?"}" (${path.basename(rec.sessionFile ?? "none")})
`);
        } else if (savedRecords.length === 0 && restoredCount === 1) {
          // 旧版本升级：没有任何记录。只让第一个面板接最近会话，避免多个面板抢同一个文件。
          const fallback =
            vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? context.globalState.get<string>("radian.lastCwd");
          if (fallback) {
            rec = { cwd: fallback };
            log(`restore: no saved records (upgrade), resuming latest session in ${fallback}
`);
          }
        }

        if (!rec) {
          // 关键：不再“猜一个会话”。多余的面板直接关掉 —— 否则会出现同名空白标签，
          // 而且它可能把别人的会话抢过来（--continue = 最近会话）。
          log(`restore: no record left for panel "${restoredTitle}", closing it
`);
          panel.dispose();
          return;
        }

        const cwd = rec.cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!cwd || !fs.existsSync(cwd)) {
          log(`restore: workspace folder missing for "${restoredTitle}" (${cwd ?? "?"}), closing panel
`);
          panel.dispose();
          return;
        }

        // 会话文件还在才精确恢复；记录里有路径但文件不存在 = 会话被删了，明确关掉而不是接别的会话
        let sessionFile: string | undefined;
        if (rec.sessionFile) {
          if (fs.existsSync(rec.sessionFile)) {
            sessionFile = rec.sessionFile;
          } else {
            log(`restore: session file gone for "${restoredTitle}": ${rec.sessionFile}, closing panel
`);
            panel.dispose();
            return;
          }
        }

        // resumeLatest 只在“旧版本升级、没有记录”的分支里为 true（rec.sessionFile 一定为空）
        const resumeLatest = !sessionFile && !rec.sessionFile && savedRecords.length === 0;
        try {
          log(
            sessionFile
              ? `restore: opening session ${path.basename(sessionFile)}
`
              : `restore: opening ${resumeLatest ? "latest session" : "new session"} in ${cwd}
`,
          );
          const tab = createTab(cwd, restoreBootDelay, !resumeLatest, resumeLatest, sessionFile);
          restoreBootDelay += 600; // 后面的面板排在前一个之后启动，避免并发 spawn
          provider.adoptPanel(tab.id, panel); // 接管恢复出的面板(立刻填 html,不闪空白)
          // 只有**用户当前正在看**的那个面板才设为 active。
          // 多面板并发恢复时，如果每个都 activate，最后完成的会覆盖真正的 active，
          // 导致状态栏 / 主动推送指向错误的标签。
          if (panel.visible !== false) activateTab(tab, false);
          else provider.resync(tab.id);
        } catch (err) {
          log(`restore: radian panel restore failed: ${String(err)}
`);
          panel.dispose();
        }
      },
    }),
  );

  // 双保险:若仍有残留的孤儿聊天标签/空白分组(例如恢复流程与激活的时序不同),
  // 启动后清理。closeOrphanChatTabs 内部只在“还没有任何真实面板”时才动手。
  // 跑两次:布局恢复的时机因机器而异,太早时第一次会扑空。
  const orphanTimers = [1500, 4000].map((ms) => setTimeout(() => void provider.closeOrphanChatTabs(), ms));
  context.subscriptions.push({ dispose: () => orphanTimers.forEach((t) => clearTimeout(t)) });

  const bridgeSrc = path.join(context.extensionUri.fsPath, "dist", "bridge", "pi-vscode-bridge.ts");
  const bridgePath = path.join(storageDir, "pi-vscode-bridge.ts");
  try {
    fs.mkdirSync(storageDir, { recursive: true });
    fs.copyFileSync(bridgeSrc, bridgePath);
  } catch (err) {
    log(`failed to stage bridge extension: ${String(err)}\n`);
  }

  const postFolders = (): void => {
    provider.post({
      type: "workspaceFolders",
      folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      active: activeTab()?.controller?.cwd,
    });
  };
  const wiredFor = (tab?: Tab): Wired => ({
    controller: tab?.controller,
    diff: tab?.diff,
    permissions: tab?.permissions,
    fileIndex,
    cwd: tab?.controller.cwd,
    statusFile: tab ? path.join(folderStorage(tab.controller.cwd), "pi-status.json") : undefined,
    showLogs: () => output?.show(true),
    getConfig: () => ({ autoAttachContext: readConfig().autoAttachContext }),
    setAutoContext: (value) => {
      void vscode.workspace.getConfiguration("radian").update("autoAttachContext", value, vscode.ConfigurationTarget.Global);
    },
    switchFolder: (p) => {
      void buildFor(vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === p)).then(postFolders);
    },
    refreshFolders: postFolders,
  });

  const activateTab = (tab: Tab | undefined, reveal = true): void => {
    activeId = tab?.id;
    provider.setActive(activeId);
    if (tab) {
      // Boot must NOT auto-open the panel: the first toolbar click should open
      // it, not toggle-close an already-open one.
      if (reveal) provider.openPanel(tab.id);
      provider.resync(tab.id);
      statusBar?.update(tab.controller.state, tab.controller.model);
    } else {
      statusBar?.update("missing", undefined);
    }
    postFolders();
  };

  /**
   * 新建一个会话 tab(一个 tab = 一个 pi 子进程 + DiffStore + 权限实例)。
   *
   * @param cwd 工作目录
   * @param bootDelay 延迟多少毫秒再启动 pi(启动时给面板一点时间先画出来)
   * @param fresh true = 强制新会话(并行 tab 必须这样,否则回 resume 同一个会话、抢同一个文件)
   * @param resume true = 接着“最近的会话”跑 `--continue`。仅用于“没有任何会话记录时恢复上次聊天”
   * @param restoreSession 指定会话文件:pi 进程先以新会话启动,start() 完成后用
   *        `switch_session` 精确切到该文件。重启后每个面板靠它接回**自己**的会话
   *        (避免多个 tab 都用 `--continue` 抢同一个会话)。
   */
  const createTab = (cwd: string, bootDelay: number, fresh: boolean, resume = false, restoreSession?: string): Tab => {
    const permDir = folderStorage(cwd);
    fs.mkdirSync(permDir, { recursive: true });
    const permConfigFile = configPath(permDir);
    const legacyConfig = configPath(storageDir);
    if (!fs.existsSync(permConfigFile) && fs.existsSync(legacyConfig)) {
      try {
        fs.copyFileSync(legacyConfig, permConfigFile);
        log(`migrated legacy permission rules to ${permConfigFile}\n`);
      } catch (err) {
        log(`permission migration failed: ${String(err)}\n`);
      }
    }
    const id = `tab-${++tabCounter}`;
    void context.globalState.update("radian.lastCwd", cwd);
    const diff = new DiffStore(cwd);
    // diff 一律开在代码列;ensureCodeColumn 可以异步新建列(聊天独占一列时)
    diff.onColumn = () => provider.ensureCodeColumn();
    const permissions = new Permissions({
      post: (m) => provider.postTo(id, m),
      reveal: () => provider.reveal(id),
      configFile: permConfigFile,
      diff,
      relPath: (p) => path.relative(cwd, p) || path.basename(p),
    });
    const tab: Tab = { id, label: "Untitled", controller: undefined as unknown as Controller, diff, permissions, restoreSession };
    const controller = new Controller({
      cwd,
      bridgePath,
      post: (m) => provider.postTo(id, m),
      log,
      diff,
      onUiRequest: (req) => permissions.handle(req),
      // Parallel tabs must start NEW sessions; --continue would resume the same
      // latest session in every tab (and race on its file).
      // 例外 1:`resume=true` 是“没有任何记录时接上最近那个会话”。
      // 例外 2:`restoreSession` 是重启恢复——直接把目标会话文件交给 pi 的 `--session`,
      //        这样 pi 启动即加载它自己的会话,不存在“启动成空白会话后切换失败”的中间态。
      getConfig: () => ({
        ...readConfig(),
        sessionPath: restoreSession,
        continueSession: restoreSession ? false : resume ? true : fresh ? false : readConfig().continueSession,
      }),
      onStateChange: (state, model) => {
        if (activeId === id) statusBar?.update(state, model);
        // 会话文件/状态变化 → 刷新持久化记录(节流 300ms),
        // 这样 VSCode 被强杀也不会丢掉“哪个标签对应哪个会话”。
        persistTabs();
      },
      env: { PI_VSCODE_PERMISSION_CONFIG: permConfigFile },
      onProposedReady: (tid) => permissions.openReviewIfPending(tid),
      pressureThreshold: vscode.workspace.getConfiguration("radian").get<number>("compactThreshold", 80),
      onLabel: (label) => {
        tab.label = label;
        provider.setTitle(id, label);
        persistTabs();
      },
      onSettled: () => {
        if (!vscode.window.state.focused && vscode.workspace.getConfiguration("radian").get<boolean>("notifyOnComplete", false)) {
          void vscode.window.showInformationMessage("Pi finished the run.");
        }
      },
    });
    permissions.setController(controller);
    tab.controller = controller;
    tabs.push(tab);
    provider.registerTab(id, wiredFor(tab));
    // 新标签属于“不能丢”的变更：立即写入，避免用户建完就退出时记录缺失
    persistTabs(true);
    /**
     * 启动 pi。
     *
     * 恢复指定会话**不再**靠启动后 `switch_session`(那会先开出一个空白新会话,
     * 切换失败时就停在空白页),而是把会话文件交给 pi 的 `--session` 启动参数
     * (`getConfig().sessionPath`),pi 一启动就直接加载目标会话。
     */
    const startTab = async (): Promise<void> => {
      try {
        await controller.start();
      } finally {
        persistTabs();
      }
    };
    if (bootDelay > 0) {
      const timer = setTimeout(() => {
        if (tabs.includes(tab)) void startTab();
      }, bootDelay);
      context.subscriptions.push({ dispose: () => clearTimeout(timer) });
    } else {
      void startTab();
    }
    return tab;
  };

  const disposeTab = (tab: Tab): void => {
    if (closing.has(tab.id)) return;
    closing.add(tab.id);
    tabs = tabs.filter((t) => t.id !== tab.id);
    provider.unregisterTab(tab.id);
    tab.permissions.dispose();
    void tab.diff.dispose();
    void tab.controller.dispose();
    closing.delete(tab.id);
    // 关闭标签也要立即反映到持久化记录里,否则重启会“复活”已关的会话
    persistTabs(true);
  };

  /**
   * 解析「这次该用哪个工作目录」。
   *
   * 优先级：工作区的第一个文件夹 → 上次用过的目录（`radian.lastCwd`）。
   *
   * ⚠️ 这个兜底**必须**同时存在于所有「需要建会话」的入口。曾经只有 `buildFor`
   * 有它、`onTabAction` 没有，于是出现一个很怪的现象（用户实测）：
   *
   *   1. 空窗口启动 → `buildFor(undefined)` 读到 lastCwd，建好 tab，能正常对话；
   *   2. 关掉面板 → `onPanelClosed` 把这个 tab 连会话一起销毁；
   *   3. 再点插件 → `provider.open()` 找不到可用 tab，走 `onTabAction({newTab})`，
   *      那里只看 `workspaceFolders` → 空 → 报「open a workspace folder first」。
   *
   * 也就是「第一次能开、第二次才报错」。两处逻辑现在共用这一个函数。
   *
   * @returns 绝对路径；工作区和 lastCwd 都没有（或目录已不存在）时返回 undefined
   */
  const resolveCwd = (): string | undefined =>
    resolveStartCwd(
      vscode.workspace.workspaceFolders,
      context.globalState.get<string>("radian.lastCwd"),
      (p) => fs.existsSync(p),
    );

  let building: Promise<void> = Promise.resolve();
  const buildFor = (folder: vscode.WorkspaceFolder | undefined): Promise<void> => {
    building = building
      .catch((err) => log(`folder rebuild failed: ${String(err)}\n`))
      .then(async () => {
        const old = tabs;
        tabs = [];
        activeId = undefined;
        for (const t of old) {
          disposeTab(t);
          await t.controller.dispose();
        }
        // 目录解析（含「没有工作区时回退到上次用过的目录」）统一走 resolveCwd
        const cwd = folder?.uri.fsPath ?? resolveCwd();
        if (!cwd) {
          activateTab(undefined);
          return;
        }
        // 有工作区时多等一会儿（serializer 可能要恢复面板）；lastCwd 兜底立即建
        const tab = createTab(cwd, folder ? 2000 : 0, false);
        activateTab(tab, false);
      });
    return building;
  };

  /**
   * 启动时决定要不要自动建会话 tab。
   *
   * 有上次的会话记录时**先等 serializer 把面板恢复出来**(它自己会建对应的 tab):
   * 否则我们会先建一个“新会话”tab,恢复又再建一个 ——
   * 用户看到的就是“多出来一个空白会话 / 两个会话被当成一个”。
   * 等待窗口过了仍没任何 tab(例如用户只关了面板而保留记录),再走兜底新建。
   */
  void (async () => {
    const records = savedTabs();
    if (records.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if (tabs.length > 0) {
        log(`restored ${tabs.length} session(s) from workspace state\n`);
        activateTab(activeTab() ?? tabs[0], false);
        return;
      }
      log(`no panel restored for ${records.length} saved session(s); falling back to a new session\n`);
    }
    await buildFor(vscode.workspace.workspaceFolders?.[0]);
  })();

  /**
   * 取当前会话的 controller（Abort / Restart 这类命令要用）。
   *
   * 拿不到有两种原因，文案要分开 —— 以前一律提示「open a workspace folder first」，
   * 在有工作区、只是 pi 还没启动完成时极其误导。
   */
  const requireController = (): Controller | undefined => {
    const c = activeTab()?.controller;
    if (!c) {
      const hint = vscode.workspace.workspaceFolders?.length
        ? "Radian: no active session yet — open the panel and wait for pi to start."
        : "Radian: open a workspace folder first.";
      void vscode.window.showWarningMessage(hint);
      return undefined;
    }
    return c;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("radian.open", () => provider.open()),
    vscode.commands.registerCommand("radian.toggle", () => provider.toggle()),
    vscode.commands.registerCommand("radian.newSession", () => provider.onTabAction?.({ type: "newTab" })),
    vscode.commands.registerCommand("radian.abort", () => requireController()?.abort()),
    vscode.commands.registerCommand("radian.restart", () => requireController()?.restart()),
    vscode.commands.registerCommand("radian.showLogs", () => output?.show(true)),
    // 手动清理布局:空列（关不掉的“空白页”）用 vscode.setEditorLayout 收掉
    vscode.commands.registerCommand("radian.resetLayout", async () => {
      await provider.resetLayout();
      void vscode.window.showInformationMessage("Radian: editor layout cleaned up.");
    }),
    vscode.commands.registerCommand("radian.exportLogs", async () => {
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${activeTab()?.controller?.cwd ?? storageDir}/radian-logs.txt`),
        filters: { "Log files": ["txt", "log"] },
      });
      if (!target) return;
      await fs.promises.writeFile(target.fsPath, logLines.join("\n") + "\n", "utf8");
      void vscode.window.showInformationMessage(`Radian: logs exported to ${target.fsPath}`);
    }),
    vscode.commands.registerCommand("radian.fixErrors", () => {
      const ed = vscode.window.activeTextEditor;
      const entries = ed
        ? vscode.languages.getDiagnostics(ed.document.uri)
        : vscode.languages.getDiagnostics().flatMap(([uri, ds]) => ds.map((d) => ({ ...d, uri })));
      const relevant = entries
        .filter((d) => d.severity === vscode.DiagnosticSeverity.Error || d.severity === vscode.DiagnosticSeverity.Warning)
        .slice(0, 30);
      if (!relevant.length) {
        void vscode.window.showInformationMessage("Radian: no errors or warnings found.");
        return;
      }
      const lines = relevant.map((d) => {
        const uri = (d as { uri?: vscode.Uri }).uri ?? ed?.document.uri;
        const file = uri ? vscode.workspace.asRelativePath(uri, false) : "?";
        return `${file}:${d.range.start.line + 1}: ${d.message}`;
      });
      provider.sendPrefill(`Fix these diagnostics:\n${lines.join("\n")}\n\n`);
    }),
    vscode.commands.registerCommand("radian.sendSelection", () => {
      const prefill = buildSelectionPrompt();
      if (!prefill) {
        void vscode.window.showInformationMessage("Radian: select some code first.");
        return;
      }
      provider.sendPrefill(prefill);
    }),
    ...(["explain", "tests", "refactor"] as const).map((kind) =>
      vscode.commands.registerCommand(`radian.${kind}Selection`, () => {
        const sel = buildSelectionPrompt();
        if (!sel) {
          void vscode.window.showInformationMessage("Radian: select some code first.");
          return;
        }
        const instruction =
          kind === "explain" ? "Explain this code:"
          : kind === "tests" ? "Add unit tests for this code:"
          : "Refactor this code for clarity, preserving behavior:";
        provider.sendPrefill(`${instruction}\n\n${sel}`);
      }),
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("radian.autoAttachContext")) {
        provider.post({ type: "config", config: { autoAttachContext: readConfig().autoAttachContext } });
      }
      if (e.affectsConfiguration("radian.piPath") || e.affectsConfiguration("radian.continueSession")) {
        provider.post({ type: "system", kind: "info", text: "Pi settings changed — use Restart to apply." });
      }
      if (
        e.affectsConfiguration("radian.autoCompaction") ||
        e.affectsConfiguration("radian.autoRetry") ||
        e.affectsConfiguration("radian.steeringMode")
      ) {
        const cfg = readConfig();
        void activeTab()?.controller.setFlags({ autoCompaction: cfg.autoCompaction, autoRetry: cfg.autoRetry, steeringMode: cfg.steeringMode });
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      postFolders();
      const folders = vscode.workspace.workspaceFolders;
      // Empty-window start: opening a folder later must boot the pool.
      if (!tabs.length && folders?.length) {
        void buildFor(folders[0]);
        return;
      }
      const cwd = activeTab()?.controller?.cwd;
      if (cwd && !folders?.some((f) => f.uri.fsPath === cwd)) {
        void buildFor(folders?.[0]);
      }
    }),
  );

  // Tab pool commands from the webview strip.
  provider.onTabAction = (action) => {
    if (action.type === "newTab") {
      const max = vscode.workspace.getConfiguration("radian").get<number>("maxTabs", 4);
      /**
       * ⚠️ 这里必须走 `resolveCwd()`，不能只看 `workspaceFolders`。
       *
       * 曾经的 bug（用户实测）：空窗口启动时 `buildFor` 用 lastCwd 建好了会话，
       * 关掉面板后 `onPanelClosed` 把 tab 连同会话一起销毁；再点插件时
       * `provider.open()` 找不到可用 tab → 走这里 → 只看 workspaceFolders
       * （空）→ 报「open a workspace folder first」。
       * 表现就是「第一次能开，关掉再开才报错」。
       */
      const cwd = resolveCwd();
      if (!cwd) {
        void vscode.window.showWarningMessage("Radian: open a workspace folder first.");
        return;
      }
      if (tabs.length >= max) {
        void vscode.window.showWarningMessage(`Radian: tab limit reached (${max}). Close a tab first.`);
        return;
      }
      const tab = createTab(cwd, 0, true);
      activateTab(tab);
    } else if (action.type === "switchTab") {
      const tab = tabs.find((t) => t.id === action.id);
      if (tab) activateTab(tab);
    } else if (action.type === "closeTab") {
      const tab = tabs.find((t) => t.id === action.id);
      if (!tab) return;
      const wasActive = activeId === tab.id;
      disposeTab(tab);
      if (wasActive) {
        const next = tabs[0];
        // 同上:不因关闭而凭空创建面板
        activateTab(next, !!next && provider.hasPanel(next.id));
      }
    }
  };

  // Editor-tab lifecycle: closing a panel tears down its session; revealing a
  // panel makes it the active one (status bar / prefills / notifications).
  provider.onPanelClosed = (id) => {
    const tab = tabs.find((t) => t.id === id);
    if (tab) {
      const wasActive = activeId === id;
      disposeTab(tab);
      if (wasActive) {
        const next = tabs[0];
        // 关键:只有“下一个 tab 本来就有面板”时才去显示它。
        // 否则只切状态、不创建面板 —— 否则用户关掉一个会话后会凭空多出一个空白对话框。
        activateTab(next, !!next && provider.hasPanel(next.id));
      }
    }
  };
  provider.onPanelVisible = (id) => {
    const tab = tabs.find((t) => t.id === id);
    if (!tab) return;
    activeId = id;
    provider.setActive(id);
    statusBar?.update(tab.controller.state, tab.controller.model);
  };
}

export function deactivate(): Thenable<void> | undefined {
  const all = tabs;
  tabs = [];
  activeId = undefined;
  return Promise.all(all.map((t) => t.controller.dispose())).then(() => undefined);
}