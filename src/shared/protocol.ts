/**
 * Message contract between the extension host and the chat webview.
 * Pure types — no vscode/node imports, usable from both tsconfigs.
 */

export type UIBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  /**
   * 图片附件。
   *
   * `data` 是 base64（不含 `data:` 前缀），**可选**：
   *  - 实时消息与较小图片会带上，用于“点开已发送的图片重新查看”；
   *  - 为了不把历史回放的 postMessage 撑爆，超过预算的图片只保留 mimeType（界面显示文件名 chip）。
   */
  | { kind: "image"; mimeType: string; data?: string }
  | { kind: "toolcall"; toolCallId: string; toolName: string; args: unknown };

export interface UIMessage {
  id: string;
  role: "user" | "assistant";
  blocks: UIBlock[];
  streaming?: boolean;
  stopReason?: string;
  error?: string;
  model?: string;
  timestamp?: number;
  durationMs?: number;
}

export interface ToolState {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  /** Accumulated (cumulative) output text. */
  output: string;
  durationMs?: number;
  exitCode?: number;
  /** Workspace-relative path for read/write/edit tools. */
  filePath?: string;
  canDiff?: boolean;
  /** a pre-change snapshot exists → undo available */
  canUndo?: boolean;
}

export type ConnState = "missing" | "starting" | "idle" | "running" | "error" | "stopped";

export type PermissionMode = "default" | "acceptEdits" | "fullAuto";

export interface PermissionConfig {
  mode: PermissionMode;
  alwaysTools: string[];
  alwaysPrefixes: string[];
}

export interface PermissionRequest {
  id: string;
  title: string;
  message: string;
  timeoutMs?: number;
  /** Correlated tool call (from bridge @@meta line), enables diff review + always-allow. */
  toolName?: string;
  toolCallId?: string;
  /** Suggested bash prefix for "always allow" (first word of the command). */
  bashPrefix?: string;
  /** Workspace-relative path when a pending diff review is open. */
  reviewPath?: string;
}

export interface WebviewConfig {
  autoAttachContext: boolean;
}

export interface ImageAttachment {
  data: string; // base64, no data-url prefix
  mimeType: string;
}

/**
 * 排队中的消息（运行中发出去、pi 还没消费的 steer / follow-up）。
 *
 * 为什么是结构体而不是一个字符串：pi 的 `queue_update` **只回传文本**
 * （`_steeringMessages` 里存的就是 prompt 的 `text`），图片在 RPC 层完全看不见。
 * 宿主在 `send()` 时把图片按入队顺序记下来，再附回到这里 ——
 * 否则用户粘的图在待发送列表里没有任何体现，只能看到一个 `[image]` 文字
 * （用户反馈：「follow-up 里的图片看不了」）。
 */
export interface QueuedMessage {
  /** 展示文本；「只发图片没打字」时是空串 */
  text: string;
  /** 附带的图片；`data` 是 base64（无 data-url 前缀） */
  images: ImageAttachment[];
}

export interface SessionTreeNode {
  id: string;
  depth: number;
  role: string;
  text: string;
  isLeaf: boolean;
  forkable: boolean;
  /** on the active branch path (leaf → root chain) */
  active?: boolean;
  /**
   * 「这一回合的最后一个 entry」的 id —— 即这条提问之后、下一条提问之前，
   * 沿当前分支走到的最深处（包含助手回复和工具调用）。
   *
   * 树里只显示提问，但「回到这里」显然应该是回到**提问和它的回答都可见**的状态。
   * 直接 `navigateTree(这条提问的 id)` 会把会话停在提问本身、回复不见了
   * （用户反馈：「我点 4，希望看到 4 和他的回复」）。
   */
  turnEndId?: string;
}

export type HostMessage =
  | {
      type: "init";
      config: WebviewConfig;
      state: ConnState;
      detail?: string;
      model?: string;
      sessionName?: string;
      /**
       * 这个会话真正在哪个目录下跑 pi（`controller.cwd`，建 tab 时就固定了）。
       *
       * 为什么要下发：空窗口也能打开 Radian（靠 `radian.lastCwd` 兜底），
       * 但那时**没有工作区文件夹**，用户完全看不到 pi 会往哪个目录写文件。
       * 曾经空态文案写死了 “Pi runs in your workspace folder”，在空窗口下
       * 是句假话 —— 实际跑的是几个月前的某个旧项目目录。
       */
      cwd?: string;
      /**
       * 当前窗口是否打开了工作区文件夹。
       *
       * 不用 `folders` 消息判断，是因为那条消息的到达时机受 `postFolders()`
       * 调用点影响；这个字段跟着 init 一起来，视图侧第一帧就能用。
       */
      hasWorkspace?: boolean;
    }
  | { type: "state"; state: ConnState; detail?: string; model?: string; sessionName?: string }
  /**
   * 整份会话内容重放（切会话 / 重建历史）。
   *
   * `total` 是 host 手里的**完整**条数 —— 前端据此决定顶部按钮显示
   * 「Load earlier (N more)」还是「Show earlier messages」（本地窗口）。
   * 不带 `total` 时按 `messages.length` 理解（没有更多可加载）。
   *
   * `truncated` 是**真的丢了**的条数（超过 host 内存上限时才非零）——
   * 这种情况必须告诉用户，否则又变成「以为能翻到最早但翻不到」。
   */
  | { type: "reset"; messages: UIMessage[]; total?: number; truncated?: number }
  /**
   * 往前补一批更早的消息（用户点「Load earlier」）。
   *
   * 之所以要分批而不是一次全发：`postMessage` 是 JSON 序列化传输，
   * 10MB 级的 payload 会让面板明显卡一下（实测 2 KB/条，5000 条就是 10MB）。
   * 每批 `MESSAGE_WINDOW` 条 ≈ 1MB，无感。
   */
  | { type: "prependMessages"; messages: UIMessage[] }
  | { type: "toolsSync"; tools: ToolState[] }
  | { type: "messageStart"; message: UIMessage }
  | { type: "delta"; messageId: string; blockIndex: number; kind: "text" | "thinking"; delta: string }
  | { type: "blockSet"; messageId: string; blockIndex: number; kind: "text" | "thinking"; text: string }
  | { type: "toolcallBlock"; messageId: string; blockIndex: number; toolCallId: string; toolName: string }
  | { type: "messageEnd"; message: UIMessage }
  | { type: "toolStart"; tool: ToolState }
  | { type: "toolUpdate"; toolCallId: string; output: string }
  | {
      type: "toolEnd";
      toolCallId: string;
      status: "done" | "error";
      output: string;
      durationMs?: number;
      exitCode?: number;
      canDiff: boolean;
      canUndo?: boolean;
    }
  | { type: "runState"; running: boolean }
  | { type: "queue"; steering: QueuedMessage[]; followUp: QueuedMessage[] }
  | {
      type: "system";
      text: string;
      kind: "info" | "error";
      /** 同 key 的通知互相替换（如 compaction 的进行中 → 已完成） */
      key?: string;
      /** 自动消失的毫秒数；不填表示一直留着（错误信息要等用户看完） */
      ttl?: number;
    }
  | { type: "permissionRequest"; request: PermissionRequest }
  | { type: "permissionResolved"; id: string; outcome: "allowed" | "denied" | "expired" }
  | { type: "permissionConfig"; config: PermissionConfig }
  /**
   * 会话树。
   *
   * `skipped` 是会话文件里**解析失败被跳过**的行数。非零时说明文件被截断过
   * （实测用户的一个会话 313 行里有 3 行是坏的），树本身仍然可用，
   * 但要告诉用户 —— 否则他会疑惑“为什么少了一轮”。
   */
  | { type: "sessionTree"; nodes: SessionTreeNode[]; leafId?: string; skipped?: number }
  /**
   * fork / rewind 的结果回执。
   *
   * 为什么需要它：`forkAt` 是一次可能很慢的往返（宿主里 `prompt(/vscode-nav)`
   * 的 timeout 是 60s）。没有回执的话，用户点了按钮之后界面上什么都没变，
   * 只能干等 —— 分不清「在处理」还是「已经卡死」（用户实测反馈）。
   */
  | { type: "forkResult"; entryId: string; kind: "fork" | "edit" | "rewind"; ok: boolean }
  | { type: "models"; models: { id: string; name: string; provider: string }[]; currentId?: string }
  /**
   * 当前 provider 的认证探测结果（来自 `pi auth check`，见 host/authCheck.ts）。
   *
   * 为什么要单独一条消息：这不是“连接状态”（进程还活着），
   * 而是“进程活着但没凭证” —— 用 `conn` 字段表达会把两种语义搅在一起，
   * 而 banner 的文案完全不同（restart vs 去终端登录）。
   *
   * `unknown` 是探测自身失败，视图层**不应展示**任何东西。
   *
   * 这个功能**只负责提示**，不做登录（早期版本试过在插件里发起 `pi auth login`，
   * 但 pi 的登录需要真实 TTY + 多轮交互，做出来的引导比用户自己去终端跑 `pi` 还绕）。
   */
  | { type: "authStatus"; status: "ready" | "not_ready" | "invalid" | "unknown"; provider?: string; reason?: string; authType?: string }
  | { type: "thinkingLevels"; levels: string[]; current?: string }
  | { type: "sessionFlags"; autoCompaction: boolean; autoRetry: boolean; steeringMode: string }
  | { type: "commands"; commands: { name: string; description?: string; source?: string }[] }
  | { type: "workspaceFolders"; folders: string[]; active?: string }
  | { type: "attachImages"; images: ImageAttachment[] }
  | {
      type: "sessionList";
      sessions: { path: string; id: string; name?: string; snippet: string; mtime: number; userMessages: number; pinned?: boolean }[];
      currentPath?: string;
    }
  | { type: "contextPressure"; percent: number }
  | { type: "confirmRequest"; id: string; title: string; message: string; danger?: boolean; confirmLabel?: string }
  | { type: "fileVersions"; files: { path: string; versions: { toolCallId: string; label: string }[] }[] }
  | { type: "attachFiles"; paths: string[] }
  | {
      type: "piStatus";
      tools: { name: string; exposure: string; readOnly: boolean }[];
      extensions: { path: string; scope?: string; commands: string[] }[];
    }
  | {
      type: "stats";
      tokens: number;
      cost: number;
      contextPercent?: number;
      /** pi's current context estimate (tokens in window) and the window size */
      contextTokens?: number | null;
      contextWindow?: number;
      /** session totals by bucket */
      breakdown?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    }
  | { type: "mentions"; query: string; files: string[] }
  | { type: "prefill"; text: string }
  | { type: "changedFiles"; files: string[] }
  | { type: "config"; config: WebviewConfig };

export type WebviewMessage =
  | { type: "ready" }
  | {
      type: "send";
      text: string;
      images: ImageAttachment[];
      behavior?: "steer" | "followUp";
      attachContext: boolean;
    }
  | { type: "abort" }
  | { type: "newSession" }
  | { type: "restart" }
  | { type: "clearQueue" }
  // 只删排队列表里的一条：pi 只有 `clear_queue`（全清），
  // 宿主会 clear 后把剩下的重新入队。index 是该队列内的下标。
  | { type: "removeQueued"; kind: "steer" | "followUp"; index: number }
  | { type: "permissionResponse"; id: string; allowed: boolean }
  | { type: "alwaysAllow"; id: string }
  | { type: "setPermissionMode"; mode: PermissionMode }
  | { type: "mentionQuery"; query: string }
  | { type: "openFile"; path: string }
  | { type: "openDiff"; toolCallId: string }
  /**
 * 打开「本次运行改过的文件」。
 *
 * `mode` 决定打开方式：
 *   - `diff`（默认）：运行前的快照 vs 当前文件 —— 列表标题是「N files changed
 *     this run」，用户点进来想知道的是「改了什么」；没有快照时宿主会退回开文件。
 *   - `file`：直接打开文件本身，用于继续编辑。
 */
| { type: "openChangedFile"; path: string; mode?: "diff" | "file" }
  | { type: "setAutoContext"; value: boolean }
  | { type: "showLogs" }
  | { type: "openHistory" }
  | { type: "requestTree" }
  /**
   * 请求更早的一批消息。
   *
   * 带 `before`（当前前端最早那条的 id）而不是 offset —— 两边各自维护
   * 「加载到第几条」很容易漂（流式追加、消息裁剪都会让它失准），
   * 用 id 定位则是幂等的：找不到就说明没有更早的了。
   */
  | { type: "loadEarlier"; before: string }
  | { type: "forkAt"; entryId: string; edit: boolean }
  /**
   * 回到会话树里的某个节点（丢弃它之后的对话，旧分支仍留在树里）。
   *
   * 与 `forkAt(edit: true)` 的差别只在于**不回填输入框** ——
   * 这是「我 edit+resend 之后想回到原来的内容」的路径。
   */
  | {
      type: "rewindTo";
      entryId: string;
      endId?: string;
      /**
       * 是否让 pi 给「被离开的分支」生成摘要，并把摘要挂到新分支上。
       *
       * 默认不传 / false：和以前完全一样（不花 LLM 调用、不产生 `branch_summary` 条目）。
       * 用户在树面板里勾选 `summarize the branch I leave` 时才是 true：
       * 代价是慢（120s 超时）、费钱，好处是回退后模型能继承旧分支的结论。
       */
      summarize?: boolean;
    }
  | { type: "exportSession"; format: "html" | "markdown" }
  | { type: "requestModels" }
  | { type: "setModel"; provider: string; modelId: string }
  | { type: "setThinking"; level: string }
  | { type: "requestCommands" }
  | { type: "compact" }
  | { type: "setFlags"; autoCompaction?: boolean; autoRetry?: boolean; steeringMode?: string }
  /** 给当前会话改名字（落到 pi 的 `set_session_name`，会写进会话文件） */
  | { type: "renameSession"; name: string }
  | { type: "requestPiStatus" }
  | { type: "switchFolder"; path: string }
  | { type: "pickImages" }
  | { type: "switchSession"; path: string }
  | { type: "deleteSession"; path: string }
  | { type: "copyText"; text: string }
  /**
   * webview 侧的诊断日志(滚动/粘底等前端行为)。
   *
   * 为什么需要:webview 里只有 console,用户看不到也没法反馈;
   * 这些行会被宿主写进「输出 → Radian」,排查“没跳到最新”这类问题就有一手证据。
   */
  | { type: "clientLog"; text: string }
  | { type: "undoChange"; toolCallId: string }
  | { type: "pinSession"; path: string }
  | { type: "newTab" }
  | { type: "switchTab"; id: string }
  | { type: "closeTab"; id: string }
  | { type: "openFolder" }
  /**
   * 打开 `radian.piPath` 的设置页。
   *
   * 用途：banner 报「pi executable not found」时给用户一个能真正解决问题的入口。
   * 早期这里的按钮写的是 “Open Folder…”（那是“没打开工作区”时代的遗留），
   * pi 找不到跟文件夹毫无关系，点它只会打开一个文件夹选择框。
   */
  | { type: "openSettings"; query: string }
  | { type: "confirmResponse"; id: string; confirmed: boolean }
  | { type: "retry" }
  | { type: "editMessage"; id: string }
  | { type: "rerunBash"; command: string }
  | { type: "requestChanges" }
  | { type: "openExternal"; url: string }
  | { type: "pickFiles" };