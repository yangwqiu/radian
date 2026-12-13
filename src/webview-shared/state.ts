/**
 * 共享的「会话状态 + reducer」—— **两套 UI 共用的一份业务状态机**。
 *
 * 位置与职责：
 *   宿主（src/host/**）通过 `postMessage` 下发 `HostMessage`；
 *   这里把这些消息折叠成一份 UI 状态（`State`）；
 *   视图层（`src/webview-vue/store.ts`）只负责渲染 + 派发。
 *
 * 为什么抽出来：
 *   迁移 Vue 时最大的风险不是模板语法，而是把这 90+ 个消息分支和 40 个状态字段
 *   重抄一遍 —— 那一定会重新踩历史上的坑。抽成纯函数后：
 *     - 只有一份实现，不存在“两边写不一样”的可能；
 *     - 可以被单元测试直接覆盖（无需 DOM）；
 *     - `reducer` 是纯函数（除非 HostMessage，否则同一个 state + action 必得同一个结果）。
 *
 * 注意：本文件**不允许** import Vue 或任何 DOM API。
 */
import {
  ConnState,
  HostMessage,
  PermissionConfig,
  PermissionRequest,
  QueuedMessage,
  SessionTreeNode,
  ToolState,
  UIMessage,
  WebviewConfig,
} from "../shared/protocol";

/** 一条内联提示（错误/信息），只保留最近若干条 */
export interface Notice {
  id: number;
  text: string;
  kind: "info" | "error";
  /**
   * 同一 `key` 的通知互相替换，而不是叠加。
   *
   * 典型用例：压缩上下文的「进行中」和「已完成」 —— 以前它们是两条独立通知，
   * 结果就是面板底部臃肿地挂着「Compacting context (manual)…」和
   * 「Context compacted: …」两条，永远不消失（用户实测反馈）。
   */
  key?: string;
  /**
   * 自动消失的毫秒数。
   *
   * 不填表示不自动消失（错误信息要留到用户看完为止）。
   * 带 `ttl` 的条目仍然可以被 × 手动关掉。
   */
  ttl?: number;
}

/**
 * 会话历史列表里的一项（宿主 `list_sessions` 的投影）。
 *
 * 定义在共享层而不是组件里：`State.history` 依赖它，
 * 而状态层不能依赖视图层文件，所以放这里由视图层直接消费。
 */
export interface SessionEntry {
  path: string;
  id: string;
  name?: string;
  snippet: string;
  mtime: number;
  userMessages: number;
  pinned?: boolean;
}

/** 权限卡的“已解决”标记（现在回答后直接从队列移除，字段仅保留兼容） */
export type PermissionOutcome = "allowed" | "denied" | "expired";

/**
 * 整个 webview 的 UI 状态。
 *
 * 字段基本对应宿主下发的某种消息；注释里标了来源消息名，方便对照 protocol.ts。
 */
export interface State {
  /** 与 pi 的连接状态 */
  conn: ConnState;
  /**
   * host 手里这份会话的**完整**消息条数（`reset.total`）。
   *
   * 前端只拿窗口（`MESSAGE_WINDOW` 一批），靠这个值决定顶部按钮显示
   * 「Load earlier (N more)」还是「Show earlier messages」（本地窗口）。
   * `undefined` / 相等时表示已经加载到底了。
   */
  totalMessages?: number;
  /**
   * 真的被丢掉的条数（超过 host 内存上限时才有）。
   * 非零时界面要明确告知，否则又变成「以为能翻到最早但翻不到」。
   */
  truncatedMessages?: number;
  /**
   * 往前插过多少次消息。视图层 watch 它来做**滚动位置补偿** ——
   * 往前插入会让 `scrollHeight` 变大，不补偿的话用户会被瞬间甩到别处。
   */
  prependSeq?: number;
  /**
   * 会话切换/重载计数器。
   *
   * `reset` 每次都 +1，视图层据此判断“现在是一份全新的会话内容” → 直接贴到底部，
   * 而不是沿用上一会话的滚动位置（用户看旧会话时往上翻过，新会话不该也停在那儿）。
   */
  resetSeq: number;
  /** 连接状态的补充说明（出现在 banner 上） */
  detail?: string;
  model?: string;
  sessionName?: string;
  /**
   * 这个会话真正跑 pi 的目录（来自 init 的 `cwd`）。
   *
   * 取值就是 `controller.cwd`：有工作区时是第一个文件夹，没有工作区时是
   * `radian.lastCwd` 兜底。视图侧只把它当“事实”展示，不参与任何路径拼接。
   */
  cwd?: string;
  /**
   * 当前窗口是否打开了工作区文件夹（来自 init 的 `hasWorkspace`）。
   *
   * `false` 时要提示用户 pi 跑在哪个旧目录 —— 否则用户发一条 prompt，
   * 改的是上次那个项目的文件，而他以为在空窗口里只是“试试”。
   */
  hasWorkspace?: boolean;
  config: WebviewConfig;
  messages: UIMessage[];
  /** 工具调用状态，按 toolCallId 索引（toolStart/toolUpdate/toolEnd/toolsSync） */
  tools: Record<string, ToolState>;
  running: boolean;
  queue: { steering: QueuedMessage[]; followUp: QueuedMessage[] };
  notices: Notice[];
  permissions: (PermissionRequest & { outcome?: PermissionOutcome })[];
  permissionConfig?: PermissionConfig;
  stats?: {
    tokens: number;
    cost: number;
    contextPercent?: number;
    contextTokens?: number | null;
    contextWindow?: number;
    breakdown?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  changedFiles: string[];
  mentions?: { query: string; files: string[] };
  prefill?: { text: string; seq: number };
  /** 会话树；`skipped` = 会话文件里解析失败被跳过的行数（>0 时界面要提一句） */
  tree?: { nodes: SessionTreeNode[]; leafId?: string; skipped?: number };
  models?: { models: { id: string; name: string; provider: string }[]; currentId?: string };
  /**
   * provider 认证状态（来自 `pi auth check`）。
   *
   * `undefined` = 还没探测过（刚启动）；`status: "unknown"` = 探测失败（静默，不展示）。
   * 两者在视图层上的处理一样（不显示 banner），但区分开方便调试时看出是“没探”而不是“探失败”。
   */
  auth?: { status: "ready" | "not_ready" | "invalid" | "unknown"; provider?: string; reason?: string; authType?: string };
  thinking?: { levels: string[]; current?: string };
  flags?: { autoCompaction: boolean; autoRetry: boolean; steeringMode: string };
  commands?: { name: string; description?: string; source?: string }[];
  piStatus?: {
    tools: { name: string; exposure: string; readOnly: boolean }[];
    extensions: { path: string; scope?: string; commands: string[] }[];
  };
  folders?: { folders: string[]; active?: string };
  attachRequest?: { seq: number; images: { data: string; mimeType: string }[] };
  history?: { sessions: SessionEntry[]; currentPath?: string };
  /**
   * 正在进行的 fork / edit+resend / rewind。
   *
   * 这三件事都要走一次 `prompt(/vscode-nav)` + `reloadSession` + `tree` 的往返，
   * 宿主侧 timeout 是 60s —— 期间如果不给任何反馈，用户无法区分「在跑」和「卡死」。
   * 树面板据此把对应行换成 spinner 并禁用按钮。
   */
  sessionOp?: { entryId: string; kind: "fork" | "edit" | "rewind" };
  pressure?: { percent: number; dismissedAt?: number };
  confirms: { id: string; title: string; message: string; danger?: boolean; confirmLabel?: string }[];
  changes?: { path: string; versions: { toolCallId: string; label: string }[] }[];
  attachedFiles?: { seq: number; paths: string[] };
}

/**
 * 视图自己产生（不是宿主下发）的动作。
 *
 * 它们和 `HostMessage` 一起被 reducer 处理，这样“所有状态变更都走 reducer”这个不变式成立 ——
 * 迁移到 Vue（Pinia）时可以直接照搬同一个 reducer。
 */
export type LocalAction =
  | { type: "dismissPermission" }
  | { type: "closeHistory" }
  | { type: "dismissPressure" }
  | { type: "dismissConfirm"; id: string }
  // 关掉一条系统提示（× 按钮，或 ttl 到期后由组件自己发）
  | { type: "dismissNotice"; id: number }
  // 点了 fork / edit+resend / rewind：立刻进入「处理中」，不等宿主回执
  | { type: "sessionOpStart"; entryId: string; kind: "fork" | "edit" | "rewind" };

/** reducer 的输入：宿主消息 ∪ 本地动作 */
export type Action = HostMessage | LocalAction;

/** 初始状态（webview 刚挂载、还没收到 init 时） */
export const initialState: State = {
  conn: "starting",
  config: { autoAttachContext: true },
  messages: [],
  tools: {},
  running: false,
  queue: { steering: [], followUp: [] },
  notices: [],
  changedFiles: [],
  permissions: [],
  confirms: [],
  resetSeq: 0,
};

/**
 * 提示/预填的单调递增序号。
 *
 * 为什么是模块级变量而不是 state 字段：它们只用来生成“稳定的渲染 key”和
 * “这次 prefill 是新的一次”的判定，不需要触发渲染，也不该被 reducer 之外的东西读到。
 * 迁移时保持同样语义即可（Vue 侧也是在 store 模块里放一个递增计数器）。
 */
let noticeSeq = 0;
let prefillSeq = 0;

/**
 * 不可变地替换数组里某一条消息。
 *
 * @param messages 原消息数组（不会被修改）
 * @param id 目标消息 id
 * @param fn 转换函数
 * @returns 新数组；找不到 id 时原样返回（保持引用不变，避免无谓重渲染）
 */
export function patchMessage(messages: UIMessage[], id: string, fn: (m: UIMessage) => UIMessage): UIMessage[] {
  const i = messages.findIndex((m) => m.id === id);
  if (i < 0) return messages;
  const next = messages.slice();
  next[i] = fn(next[i]);
  return next;
}

/**
 * 把一条宿主消息 / 本地动作折叠到状态上。
 *
 * 这是整个 webview 的核心状态机：**所有** UI 状态变化都必须经过它。
 * 逐条 case 的语义见 `src/shared/protocol.ts` 里 `HostMessage` 的定义。
 *
 * @param state 当前状态
 * @param msg 宿主消息或本地动作
 * @returns 新状态（不可变更新；未识别的消息原样返回）
 */
export function reducer(state: State, msg: Action): State {
  switch (msg.type) {
    case "dismissPermission":
      return { ...state, permissions: state.permissions.slice(1) };
    case "dismissPressure":
      return state.pressure
        ? { ...state, pressure: { ...state.pressure, dismissedAt: state.pressure.percent } }
        : state;
    case "closeHistory":
      return { ...state, history: undefined };
    case "sessionList":
      return { ...state, history: { sessions: msg.sessions, currentPath: msg.currentPath } };
    case "contextPressure":
      return { ...state, pressure: { percent: msg.percent } };
    case "confirmRequest":
      return { ...state, confirms: [...state.confirms, msg] };
    case "fileVersions":
      return { ...state, changes: msg.files };
    case "attachFiles":
      // forwarded to InputBox through the prefill-style seq channel below
      return { ...state, attachedFiles: { seq: Date.now(), paths: msg.paths } };
    case "dismissConfirm":
      return { ...state, confirms: state.confirms.filter((c) => c.id !== msg.id) };
    case "init":
      return {
        ...state,
        conn: msg.state,
        detail: msg.detail,
        model: msg.model,
        sessionName: msg.sessionName,
        config: msg.config,
        // cwd / hasWorkspace 只随 init 下发：它们是会话级的不变事实，
        // status 行（"state" 消息）反复刷新时不该被覆盖成 undefined。
        cwd: msg.cwd,
        hasWorkspace: msg.hasWorkspace,
      };
    case "state":
      return { ...state, conn: msg.state, detail: msg.detail, model: msg.model ?? state.model, sessionName: msg.sessionName };
    case "config":
      return { ...state, config: msg.config };
    case "reset":
      // resetSeq 是给视图层看的：切会话/重载后要直接贴到底部
      return {
        ...state,
        messages: msg.messages,
        resetSeq: state.resetSeq + 1,
        totalMessages: msg.total ?? msg.messages.length,
        truncatedMessages: msg.truncated,
        // prependSeq 重置：新会话不该继承上一个会话的“往前插过”状态
        prependSeq: 0,
      };
    case "prependMessages":
      // 往前拼接；prependSeq 递增，视图层据此补偿 scrollTop 而不是贴底
      return {
        ...state,
        messages: [...msg.messages, ...state.messages],
        prependSeq: (state.prependSeq ?? 0) + 1,
      };
    case "toolsSync": {
      const tools: Record<string, ToolState> = {};
      for (const t of msg.tools) tools[t.toolCallId] = t;
      return { ...state, tools };
    }
    case "messageStart": {
      // N5: mirror the host cap so the webview transcript cannot grow unbounded.
      let messages = [...state.messages, msg.message];
      let tools = state.tools;
      if (messages.length > 500) {
        messages = messages.slice(-500);
        // 被裁掉的消息里出现过的工具调用状态也一并丢掉，否则 tools 会无限增长
        const kept = new Set(
          messages.flatMap((m) => m.blocks.filter((b) => b.kind === "toolcall").map((b) => (b as { toolCallId: string }).toolCallId)),
        );
        tools = Object.fromEntries(Object.entries(tools).filter(([id]) => kept.has(id)));
      }
      return { ...state, messages, tools };
    }
    case "delta":
      return {
        ...state,
        messages: patchMessage(state.messages, msg.messageId, (m) => {
          const blocks = m.blocks.slice();
          while (blocks.length < msg.blockIndex) blocks.push({ kind: "text", text: "" });
          const b = blocks[msg.blockIndex];
          // missing or mismatched block (e.g. first thinking delta): create it
          blocks[msg.blockIndex] =
            b && b.kind === msg.kind ? { ...b, text: b.text + msg.delta } : { kind: msg.kind, text: msg.delta };
          return { ...m, blocks };
        }),
      };
    case "blockSet":
      return {
        ...state,
        messages: patchMessage(state.messages, msg.messageId, (m) => {
          const blocks = m.blocks.slice();
          while (blocks.length <= msg.blockIndex) blocks.push({ kind: "text", text: "" });
          blocks[msg.blockIndex] = { kind: msg.kind, text: msg.text };
          return { ...m, blocks };
        }),
      };
    case "toolcallBlock":
      return {
        ...state,
        messages: patchMessage(state.messages, msg.messageId, (m) => {
          const blocks = m.blocks.slice();
          while (blocks.length <= msg.blockIndex) blocks.push({ kind: "text", text: "" });
          blocks[msg.blockIndex] = { kind: "toolcall", toolCallId: msg.toolCallId, toolName: msg.toolName, args: {} };
          return { ...m, blocks };
        }),
      };
    case "messageEnd":
      return { ...state, messages: patchMessage(state.messages, msg.message.id, () => msg.message) };
    case "toolStart":
      return { ...state, tools: { ...state.tools, [msg.tool.toolCallId]: msg.tool } };
    case "toolUpdate": {
      const t = state.tools[msg.toolCallId];
      if (!t) return state;
      return { ...state, tools: { ...state.tools, [msg.toolCallId]: { ...t, output: msg.output } } };
    }
    case "toolEnd": {
      const t = state.tools[msg.toolCallId];
      if (!t) return state;
      return {
        ...state,
        tools: {
          ...state.tools,
          [msg.toolCallId]: {
            ...t,
            status: msg.status,
            output: msg.output,
            durationMs: msg.durationMs,
            exitCode: msg.exitCode,
            canDiff: msg.canDiff,
            canUndo: msg.canUndo,
          },
        },
      };
    }
    case "runState":
      return { ...state, running: msg.running };
    case "queue":
      return { ...state, queue: { steering: msg.steering, followUp: msg.followUp } };
    case "system": {
      // 同 key 的通知**替换**旧的，而不是叠加：
      // compaction 的「进行中」与「已完成」若并列显示，底部会长期挂着两条。
      const kept = msg.key ? state.notices.filter((n) => n.key !== msg.key) : state.notices;
      const notice: Notice = { id: ++noticeSeq, text: msg.text, kind: msg.kind, key: msg.key, ttl: msg.ttl };
      // 仍然只保留最近 5 条，避免错误把输入框顶出屏幕
      return { ...state, notices: [...kept.slice(-5), notice] };
    }
    case "dismissNotice":
      return { ...state, notices: state.notices.filter((n) => n.id !== msg.id) };
    case "sessionOpStart":
      return { ...state, sessionOp: { entryId: msg.entryId, kind: msg.kind } };
    case "forkResult":
      // 只清掉「当前正忙的那一条」：用户可能很快又点了别的节点
      return state.sessionOp?.entryId === msg.entryId ? { ...state, sessionOp: undefined } : state;
    case "permissionRequest":
      return { ...state, permissions: [...state.permissions, msg.request] };
    case "permissionResolved":
      // 已解决就直接从队列里**移除**：不再先把卡片改成“已允许/已拒绝”再停留 2.5s。
      // （用户反馈：关了还残留一段时间很拖沓；权限卡只是拦截器，答完就该消失）
      return { ...state, permissions: state.permissions.filter((p) => p.id !== msg.id) };
    case "permissionConfig":
      return { ...state, permissionConfig: msg.config };
    case "stats":
      return {
        ...state,
        stats: {
          tokens: msg.tokens,
          cost: msg.cost,
          contextPercent: msg.contextPercent,
          contextTokens: msg.contextTokens,
          contextWindow: msg.contextWindow,
          breakdown: msg.breakdown,
        },
      };
    case "mentions":
      return { ...state, mentions: { query: msg.query, files: msg.files } };
    case "prefill":
      return { ...state, prefill: { text: msg.text, seq: ++prefillSeq } };
    case "changedFiles":
      return { ...state, changedFiles: msg.files };
    case "sessionTree":
      return { ...state, tree: { nodes: msg.nodes, leafId: msg.leafId, skipped: msg.skipped } };
    case "models":
      return { ...state, models: { models: msg.models, currentId: msg.currentId } };
    case "authStatus":
      // 整个对象替换：上一次的 reason / authType 不能残留到这一次，
      // 否则 UI 上会出现“状态变了但原因还是旧的”的错位。
      return {
        ...state,
        auth: { status: msg.status, provider: msg.provider, reason: msg.reason, authType: msg.authType },
      };
    case "thinkingLevels":
      return { ...state, thinking: { levels: msg.levels, current: msg.current } };
    case "sessionFlags":
      return { ...state, flags: { autoCompaction: msg.autoCompaction, autoRetry: msg.autoRetry, steeringMode: msg.steeringMode } };
    case "commands":
      return { ...state, commands: msg.commands };
    case "piStatus":
      return { ...state, piStatus: { tools: msg.tools, extensions: msg.extensions } };
    case "workspaceFolders":
      return { ...state, folders: { folders: msg.folders, active: msg.active } };
    case "attachImages":
      return { ...state, attachRequest: { seq: ++prefillSeq, images: msg.images } };
    default:
      return state;
  }
}