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
  | { type: "init"; config: WebviewConfig; state: ConnState; detail?: string; model?: string; sessionName?: string }
  | { type: "state"; state: ConnState; detail?: string; model?: string; sessionName?: string }
  | { type: "reset"; messages: UIMessage[] }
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
  | { type: "sessionTree"; nodes: SessionTreeNode[]; leafId?: string }
  /**
   * fork / rewind 的结果回执。
   *
   * 为什么需要它：`forkAt` 是一次可能很慢的往返（宿主里 `prompt(/vscode-nav)`
   * 的 timeout 是 60s）。没有回执的话，用户点了按钮之后界面上什么都没变，
   * 只能干等 —— 分不清「在处理」还是「已经卡死」（用户实测反馈）。
   */
  | { type: "forkResult"; entryId: string; kind: "fork" | "edit" | "rewind"; ok: boolean }
  | { type: "models"; models: { id: string; name: string; provider: string }[]; currentId?: string }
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
  | { type: "forkAt"; entryId: string; edit: boolean }
  /**
   * 回到会话树里的某个节点（丢弃它之后的对话，旧分支仍留在树里）。
   *
   * 与 `forkAt(edit: true)` 的差别只在于**不回填输入框** ——
   * 这是「我 edit+resend 之后想回到原来的内容」的路径。
   */
  | { type: "rewindTo"; entryId: string; endId?: string }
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
  | { type: "confirmResponse"; id: string; confirmed: boolean }
  | { type: "retry" }
  | { type: "editMessage"; id: string }
  | { type: "rerunBash"; command: string }
  | { type: "requestChanges" }
  | { type: "openExternal"; url: string }
  | { type: "pickFiles" };