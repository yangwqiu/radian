/**
 * Session controller: owns the RpcClient, reconstructs UI state from pi's event
 * stream, and exposes the actions the webview can invoke.
 *
 * Reconstruction rules (verified against pi 1.5.2):
 * - pi echoes user messages via message_start/message_end — no optimistic inserts.
 * - system messages are skipped; unknown roles tolerated.
 * - messages have no id: the streaming assistant message is the last assistant one.
 * - deltas are buffered and flushed at ~30ms; message_end is authoritative.
 * - completion = agent_settled (agent_end may be followed by retry/compaction/queue).
 */
import path from "node:path";
import { RpcClient, ExitInfo } from "../rpc/client";
import { locatePi, probeVersion } from "../rpc/locator";
import {
  AgentMessage,
  AssistantStreamEvent,
  ContentBlock,
  ExtensionUiRequest,
  RpcState,
  SessionStats,
  extractText,
  queueItemText,
} from "../rpc/types";
import { HOST_MESSAGE_CAP, TESTED_PI_RANGE } from "../shared/constants";
import { BUILTIN_COMMANDS } from "../shared/commands";
import {
  ConnState,
  HostMessage,
  ImageAttachment,
  QueuedMessage,
  SessionTreeNode,
  ToolState,
  UIBlock,
  UIMessage,
} from "../shared/protocol";
import type { DiffLike } from "./diff";
import { proposedContent } from "./review";

export interface ControllerConfig {
  piPath: string;
  continueSession: boolean;
  /**
   * 直接打开的会话文件（pi 的 `--session <path>`）。
   *
   * 用途：VSCode 重启后把每个聊天标签接回**它自己**的会话。
   * 为什么不用“启动完再 `switch_session`”：
   *  pi 在启动时就会开/建一个会话文件，如果随后切会话失败（会被 catch 住但只打个提示），
   *  用户看到的就是一个**空白的新会话** —— 而 `--session` 是启动参数，pi 一上来就加载目标会话，
   *  不存在“切失败”的中间态。
   * 与 `continueSession` 互斥（前者优先）。
   */
  sessionPath?: string;
  autoAttachContext: boolean;
  autoCompaction: boolean;
  autoRetry: boolean;
  steeringMode: string;
  autoRestart: boolean;
  autoTitle: boolean;
}

/**
 * 构造 pi 的启动参数（纯函数，方便单测）。
 *
 * 会话选择优先级：`--session <path>` > `--continue` > 什么都不带（新会话）。
 * 互斥很重要：同时传 `--continue` 会与 `--session` 抢，行为不可预期。
 *
 * @param config 控制器配置
 * @param bridgePath bridge 扩展路径（用 -e 加载）
 * @returns 传给 pi 的参数数组（不带可执行文件与 prefixArgs）
 */
export function buildLaunchArgs(config: ControllerConfig, bridgePath: string): string[] {
  const args = ["--mode", "rpc"];
  if (config.sessionPath) {
    // 指定会话文件：重启恢复走这条，pi 启动即加载该会话
    args.push("--session", config.sessionPath);
  } else if (config.continueSession) {
    args.push("--continue");
  }
  args.push("-e", bridgePath);
  return args;
}

export interface ControllerDeps {
  cwd: string;
  bridgePath: string;
  post: (m: HostMessage) => void;
  log: (s: string) => void;
  diff: DiffLike;
  onUiRequest: (req: ExtensionUiRequest) => void;
  getConfig: () => ControllerConfig;
  onStateChange: (state: ConnState, model?: string) => void;
  /** Extra env for the pi child (permission config path for the bridge). */
  env?: Record<string, string>;
  /** L4: called on agent_settled (extension decides whether to notify). */
  onSettled?: () => void;
  /** L11: proposed diff ready — open review if its confirm still waits. */
  onProposedReady?: (toolCallId: string) => void;
  /** multi-tab: label source for the tab strip */
  onLabel?: (label: string) => void;
  /** context pressure threshold (percent); 0 disables */
  pressureThreshold?: number;
}

const DELTA_FLUSH_MS = 32;
const TOOL_FLUSH_MS = 50;
/** M4: cap accumulated tool output so huge bash results cannot bloat the webview. */
const TOOL_OUTPUT_CAP = 200000;

function capOutput(text: string): string {
  return text.length > TOOL_OUTPUT_CAP ? text.slice(0, TOOL_OUTPUT_CAP) + "\n… [output truncated]" : text;
}

function parseSemver(v: string): number[] | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function blocksFromContent(content: ContentBlock[] | string | undefined): UIBlock[] {
  if (typeof content === "string") return content ? [{ kind: "text", text: content }] : [];
  const blocks: UIBlock[] = [];
  for (const b of content ?? []) {
    if (b.type === "text") blocks.push({ kind: "text", text: String((b as { text?: unknown }).text ?? "") });
    else if (b.type === "thinking") blocks.push({ kind: "thinking", text: String((b as { thinking?: unknown }).thinking ?? "") });
    else if (b.type === "image") {
      const raw = b as { data?: unknown; mimeType?: unknown };
      // pi 的会话数据里图片是带 base64 的（toolResult / 用户上传都一样）。
      // 这里保留它，界面才能“点开已发送的图片再看一次”；
      // 单张超过 2M 字符（≈1.5MB 图）就丢弃 data —— 只是不能再预览，不影响其它功能。
      const data = typeof raw.data === "string" && raw.data.length <= 2_000_000 ? raw.data : undefined;
      blocks.push({ kind: "image", mimeType: String(raw.mimeType ?? "image/png"), data });
    }
    else if (b.type === "toolCall") {
      const tc = b as { id: string; name: string; arguments: Record<string, unknown> };
      blocks.push({ kind: "toolcall", toolCallId: tc.id, toolName: tc.name, args: tc.arguments ?? {} });
    }
    // image and unknown blocks: skipped in M1 UI
  }
  return blocks;
}

export class Controller {
  state: ConnState = "starting";
  detail?: string;
  model?: string;
  sessionName?: string;
  sessionFile?: string;
  messages: UIMessage[] = [];
  tools = new Map<string, ToolState>();
  queue: { steering: QueuedMessage[]; followUp: QueuedMessage[] } = { steering: [], followUp: [] };

  /**
   * 排队消息的**图片**，按 kind 分开、按入队顺序排列。
   *
   * 用途有两个：
   *   1. 把图片附回到 `queue_update` 发出的条目上（否则待发送列表里只看得到
   *      一个 `[image]` 文字，用户「看不了」）；
   *   2. 「删掉队列里的一条」后把剩下的重新入队时，图片不能丢。
   *
   * 为什么用**顺序对齐**而不是文本匹配：pi 的 `queue_update` / `clear_queue`
   * 只回传文本，而「只发图片没打字」的消息文本是空串 —— 多条空串之间无法区分。
   * 队列是 FIFO、消费从队头开始，所以「文本数组的后 N 个」对应「media 的后 N 个」。
   *
   * 没带图的条目也 push 一个空数组，保持下标严格对齐。
   */
  private queuedMedia: { steer: ImageAttachment[][]; followUp: ImageAttachment[][] } = { steer: [], followUp: [] };
  stats?: {
    tokens: number;
    cost: number;
    contextPercent?: number;
    contextTokens?: number | null;
    contextWindow?: number;
    breakdown?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  models: { id: string; name: string; provider: string }[] = [];
  currentModelId?: string;
  thinkingLevels: string[] = [];
  thinkingLevel?: string;
  flags = { autoCompaction: true, autoRetry: true, steeringMode: "one-at-a-time" };
  commands: { name: string; description?: string; source?: string }[] = [];
  // L9: concurrent ! commands must not overwrite each other's stream state.
  private userBash = new Map<string, { output: string }>();
  private bashCounter = 0;

  private client?: RpcClient;
  private msgCounter = 0;
  private currentAssistantId?: string;
  private running = false;
  private disposed = false;
  private starting = false;
  private autoNamed = false;
  private lastPressurePct?: number;
  private restartTimer?: NodeJS.Timeout;
  private crashTimestamps: number[] = [];
  private prevSessionFile?: string;

  private deltaBuf = new Map<string, { messageId: string; blockIndex: number; kind: "text" | "thinking"; text: string }>();
  private deltaTimer?: NodeJS.Timeout;
  private toolBuf = new Map<string, string>();
  private toolTimer?: NodeJS.Timeout;

  constructor(private deps: ControllerDeps) {}

  /** workspace folder this session runs in (multi-tab wiring) */
  get cwd(): string {
    return this.deps.cwd;
  }

  private setState(state: ConnState, detail?: string): void {
    this.state = state;
    this.detail = detail;
    this.deps.post({ type: "state", state, detail, model: this.model, sessionName: this.sessionName });
    this.deps.onStateChange(state, this.model);
  }

  private newId(): string {
    return `m${++this.msgCounter}`;
  }

  async start(): Promise<void> {
    // H2: a pending crash-restart timer must not fire into a manual restart.
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    if (this.starting || this.disposed) return;
    // H1/H2: idempotent — never leave a live child behind when (re)starting.
    if (this.client?.alive) await this.stopClient();
    this.starting = true;
    try {
      this.setState("starting");
      const config = this.deps.getConfig();
      const launch = locatePi(config.piPath || undefined);
      if (!launch) {
        this.setState(
          "missing",
          "pi executable not found. Install pi (https://pi.dev) or set radian.piPath, then restart.",
        );
        return;
      }
      this.deps.log(`pi launch: ${launch.command} ${launch.prefixArgs.join(" ")} (cwd=${this.deps.cwd})\n`);

      const version = await probeVersion(launch);
      if (version) {
        this.deps.log(`pi version: ${version}\n`);
        const sv = parseSemver(version);
        if (sv && (cmp(sv, TESTED_PI_RANGE.min) < 0 || cmp(sv, TESTED_PI_RANGE.maxExclusive) >= 0)) {
          this.deps.post({
            type: "system",
            kind: "info",
            text: `pi ${version} is outside the tested range (>=1.5.0 <2.0.0). Things may still work; report issues if not.`,
          });
        }
      }

      const args = buildLaunchArgs(config, this.deps.bridgePath);
      this.deps.log(`pi args: ${args.join(" ")}\n`);

      const client = new RpcClient(launch, this.deps.cwd, args, this.deps.env);
      this.client = client;
      client.on("event", (rec) => this.handleEvent(rec as Record<string, unknown>));
      client.on("uiRequest", (req) => this.deps.onUiRequest(req as ExtensionUiRequest));
      client.on("stderr", (s: string) => this.deps.log(s));
      client.on("exit", (info: ExitInfo) => this.handleExit(info));

      const state = await client.start();
      this.applyState(state);
      if (!state.model) {
        this.deps.post({
          type: "system",
          kind: "error",
          text: "No model configured in pi. Run `pi` in a terminal and use /login, then restart Radian.",
        });
      }
      await this.rebuildHistory();
      await this.refreshStats();
      await Promise.all([this.refreshModels(), this.refreshThinking(), this.refreshCommands()]);
      const cfg = this.deps.getConfig();
      if (
        cfg.autoCompaction !== this.flags.autoCompaction ||
        cfg.autoRetry !== this.flags.autoRetry ||
        cfg.steeringMode !== this.flags.steeringMode
      ) {
        await this.setFlags({ autoCompaction: cfg.autoCompaction, autoRetry: cfg.autoRetry, steeringMode: cfg.steeringMode });
      }
      this.setState(state.isStreaming ? "running" : "idle");
      if (state.isStreaming) {
        this.running = true;
        this.deps.post({ type: "runState", running: true });
      }
    } catch (err) {
      this.deps.log(`start failed: ${String(err)}\n`);
      // H1: readiness timeout leaves the child alive — reap it.
      await this.stopClient();
      this.setState("error", `Failed to start pi: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.starting = false;
    }
  }

  private applyState(state: RpcState): void {
    this.model = state.model?.name || state.model?.id;
    this.currentModelId = state.model?.id;
    this.sessionName = state.sessionName;
    this.sessionFile = state.sessionFile;
    this.deps.onLabel?.(state.sessionName || this.firstUserSnippet() || "Session");
    this.thinkingLevel = state.thinkingLevel;
    this.flags = {
      autoCompaction: state.autoCompactionEnabled ?? true,
      autoRetry: (state as { autoRetryEnabled?: boolean }).autoRetryEnabled ?? true,
      steeringMode: state.steeringMode ?? "one-at-a-time",
    };
    this.deps.post({ type: "sessionFlags", ...this.flags });
    this.deps.post({ type: "models", models: this.models, currentId: this.currentModelId });
    this.deps.post({ type: "thinkingLevels", levels: this.thinkingLevels, current: this.thinkingLevel });
  }

  // ---- J/K: models, thinking, flags, commands, user bash --------------------

  async refreshModels(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("get_available_models")) as { models?: { id: string; name: string; provider: string }[] };
      this.models = (data.models ?? []).map((m) => ({ id: m.id, name: m.name, provider: m.provider }));
      this.deps.post({ type: "models", models: this.models, currentId: this.currentModelId });
    } catch (err) {
      this.deps.log(`models: ${String(err)}\n`);
    }
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("set_model", { provider, modelId }, 30000)) as { id?: string; name?: string };
      this.currentModelId = data?.id ?? modelId;
      this.model = data?.name ?? modelId;
      this.deps.post({ type: "state", state: this.state, model: this.model, sessionName: this.sessionName });
      this.deps.post({ type: "models", models: this.models, currentId: this.currentModelId });
      await this.refreshThinking();
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `set model failed: ${String(err)}` });
    }
  }

  async refreshThinking(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("get_available_thinking_levels")) as { levels?: string[] } | string[];
      this.thinkingLevels = Array.isArray(data) ? data : (data.levels ?? []);
      this.deps.post({ type: "thinkingLevels", levels: this.thinkingLevels, current: this.thinkingLevel });
    } catch (err) {
      this.deps.log(`thinking: ${String(err)}\n`);
    }
  }

  async setThinking(level: string): Promise<void> {
    if (!this.client?.alive) return;
    try {
      await this.client.request("set_thinking_level", { level }, 15000);
      this.thinkingLevel = level;
      this.deps.post({ type: "thinkingLevels", levels: this.thinkingLevels, current: level });
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `set thinking failed: ${String(err)}` });
    }
  }

  async setFlags(partial: { autoCompaction?: boolean; autoRetry?: boolean; steeringMode?: string }): Promise<void> {
    if (!this.client?.alive) return;
    try {
      if (partial.autoCompaction !== undefined) {
        await this.client.request("set_auto_compaction", { enabled: partial.autoCompaction }, 15000);
      }
      if (partial.autoRetry !== undefined) {
        await this.client.request("set_auto_retry", { enabled: partial.autoRetry }, 15000);
      }
      if (partial.steeringMode !== undefined) {
        await this.client.request("set_steering_mode", { mode: partial.steeringMode }, 15000);
      }
      const state = (await this.client.request("get_state")) as RpcState;
      this.applyState(state);
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `set flags failed: ${String(err)}` });
    }
  }

  async compact(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      await this.client.request("compact", {}, 120000);
      await this.refreshStats();
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `compact failed: ${String(err)}` });
    }
  }

  async refreshCommands(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("get_commands")) as {
        commands?: { name: string; description?: string; source?: string }[];
      };
      /**
       * pi 的 `get_commands` 只返回 extension / prompt / skill 三类命令，
       * **不含** TUI 内置命令（`/compact`、`/model`、`/new`…），且后者无法通过 `prompt` 执行。
       * 所以我们把「宿主自己实现的内置命令」合并进来（source: "builtin"），
       * 放在列表最前面 —— 它们是最常用的一批。
       * 同名命令以内置为准（pi 侧同名命令会被过滤掉，避免菜单里出现两条一样的）。
       */
      const fromPi = (data.commands ?? []).filter((c) => !BUILTIN_COMMANDS.some((b) => b.name === c.name));
      this.commands = [
        ...BUILTIN_COMMANDS.map((c) => ({ name: c.name, description: c.description, source: "builtin" as const })),
        ...fromPi.map((c) => ({ ...c, source: c.source ?? "extension" })),
      ];
      this.deps.post({ type: "commands", commands: this.commands });
    } catch (err) {
      this.deps.log(`commands: ${String(err)}\n`);
    }
  }

  /** K2: user shell command via RPC bash; streams bash_execution_update by id. */
  async runBash(command: string): Promise<void> {
    if (!this.client?.alive || !command.trim()) return;
    const id = `userbash-${++this.bashCounter}`;
    this.userBash.set(id, { output: "" });
    // The RPC bash command produces no user/assistant message events; synthesize
    // the request bubble so the chat shows what was run.
    const userMsg: UIMessage = {
      id: this.newId(),
      role: "user",
      blocks: [
        { kind: "text", text: `!${command}` },
        { kind: "toolcall", toolCallId: id, toolName: "bash", args: { command } },
      ],
      timestamp: Date.now(),
    };
    this.messages.push(userMsg);
    this.deps.post({ type: "messageStart", message: userMsg });
    this.deps.post({
      type: "toolStart",
      tool: { toolCallId: id, toolName: "bash", args: { command }, status: "running", output: "" },
    });
    this.deps.post({ type: "runState", running: true });
    try {
      const data = (await this.client.request("bash", { command }, 300000, id)) as {
        output?: string;
        exitCode?: number;
        cancelled?: boolean;
      };
      const output = capOutput(data?.output ?? this.userBash.get(id)?.output ?? "");
      this.deps.post({
        type: "toolEnd",
        toolCallId: id,
        status: data?.cancelled ? "error" : (data?.exitCode ?? 0) === 0 ? "done" : "error",
        output,
        exitCode: data?.exitCode,
        canDiff: false,
      });
    } catch (err) {
      this.deps.post({ type: "toolEnd", toolCallId: id, status: "error", output: String(err), canDiff: false });
    } finally {
      this.userBash.delete(id);
      if (!this.running && this.userBash.size === 0) this.deps.post({ type: "runState", running: false });
    }
  }

  private handleExit(info: ExitInfo): void {
    this.flushDeltas();
    this.flushTools();
    this.running = false;
    this.deps.post({ type: "runState", running: false });
    if (this.disposed || info.expected) {
      this.setState("stopped");
      return;
    }
    this.prevSessionFile = this.sessionFile ?? this.prevSessionFile;
    this.deps.post({ type: "system", kind: "error", text: `pi process exited unexpectedly (code ${info.code ?? "?"}).` });
    // M3: auto-restart with a crash-loop cap (3 crashes within 30s → give up).
    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((t) => now - t < 30000);
    this.crashTimestamps.push(now);
    // `< 3` 而不是 `<= 3`：数组里已经包含本次崩溃，所以第 3 次崩溃时
    // 不再重启 —— 与 README / CHANGELOG 的「gives up after three crashes」一致。
    // （之前写 `<= 3` 实际是崩溃 4 次才放弃。）
    if (this.deps.getConfig().autoRestart && this.crashTimestamps.length < 3) {
      this.setState("starting", "pi exited unexpectedly — restarting…");
      this.deps.post({ type: "system", kind: "info", text: "Restarting pi and restoring the previous session…" });
      this.restartTimer = setTimeout(() => {
        void this.start().then(() => this.restoreAfterRestart());
      }, 1500);
      return;
    }
    this.setState("error", `pi exited unexpectedly (code ${info.code ?? "?"}). Use Restart to reconnect.`);
  }

  private async restoreAfterRestart(): Promise<void> {
    if (this.prevSessionFile && this.sessionFile && this.prevSessionFile !== this.sessionFile) {
      await this.switchSession(this.prevSessionFile);
    }
  }

  async restart(): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    await this.stopClient();
    this.messages = [];
    this.tools.clear();
    this.queue = { steering: [], followUp: [] };
    this.queuedMedia = { steer: [], followUp: [] };
    this.deps.diff.resetRun();
    this.deps.post({ type: "reset", messages: [] });
    this.deps.post({ type: "toolsSync", tools: [] });
    this.deps.post({ type: "changedFiles", files: [] });
    await this.start();
  }

  private async stopClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client) await client.shutdown();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    if (this.toolTimer) clearTimeout(this.toolTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    await this.stopClient();
  }

  // ---- actions -------------------------------------------------------------

  async send(text: string, images: ImageAttachment[], behavior?: "steer" | "followUp"): Promise<void> {
    if (!this.client?.alive) {
      this.deps.post({ type: "system", kind: "error", text: "pi is not running. Use Restart first." });
      return;
    }
    const fields: Record<string, unknown> = { message: text };
    if (images.length) fields.images = images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
    if (this.running) fields.streamingBehavior = behavior ?? "steer";
    try {
      await this.client.request("prompt", fields, 30000);
      // 运行中发的消息会进 pi 的队列，图片记下来（见 queuedMedia 的注释）。
      // 没图也 push 空数组，保持与队列项的下标对齐。
      if (this.running) {
        const kind = fields.streamingBehavior === "followUp" ? "followUp" : "steer";
        this.queuedMedia[kind].push(images);
      }
      this.deps.log(`prompt sent: len=${text.length} streaming=${String(this.running)}\n`);
    } catch (err) {
      this.deps.log(`prompt failed: ${String(err)}\n`);
      this.deps.post({ type: "system", kind: "error", text: `prompt failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  async abort(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      if (this.userBash.size) await this.client.request("abort_bash", {}, 30000);
      else await this.client.request("abort", {}, 60000);
    } catch (err) {
      this.deps.log(`abort: ${String(err)}\n`);
    }
  }

  async newSession(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("new_session", {}, 30000)) as { cancelled?: boolean };
      if (data?.cancelled) {
        this.deps.post({ type: "system", kind: "info", text: "New session was cancelled by a pi extension." });
        return;
      }
      this.messages = [];
      this.tools.clear();
      this.currentAssistantId = undefined;
      this.queue = { steering: [], followUp: [] };
      this.queuedMedia = { steer: [], followUp: [] };
      this.autoNamed = false;
      this.deps.diff.resetRun();
      this.deps.post({ type: "reset", messages: [] });
      this.deps.post({ type: "toolsSync", tools: [] });
      this.deps.post({ type: "changedFiles", files: [] });
      this.deps.post({ type: "queue", ...this.queue });
      const state = (await this.client.request("get_state")) as RpcState;
      this.applyState(state);
      this.setState("idle");
      await this.refreshStats();
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `new session failed: ${String(err)}` });
    }
  }

  async clearQueue(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      await this.client.request("clear_queue");
      this.queuedMedia = { steer: [], followUp: [] };
    } catch (err) {
      this.deps.log(`clear_queue: ${String(err)}\n`);
    }
  }

  /**
   * 从排队列表里删掉**一条**（steer 或 followUp 队列内按序号）。
   *
   * pi 的 RPC 只有 `clear_queue`（全清），没有单条删除，所以只能：
   *   1. `clear_queue` 拿到全部排队内容；
   *   2. 丢掉用户点的那一条；
   *   3. 剩下的按原顺序、原 kind 重新 `prompt` 入队（带上排队时记下的图片）。
   *
   * 风险：重发期间 pi 如果恰好开始消费队列，可能出现短暂的重复/丢失 ——
   * 队列都很短、且删除是用户主动的一次点击，可接受；代价换的是「不必为了
   * 删一条而清空全部」。
   *
   * 只在 `running` 时有效：空闲状态下没有队列，`prompt` 会变成一条新消息。
   *
   * @param kind  `steer` 或 `followUp`（与 pi 的 `streamingBehavior` 同名）
   * @param index 在该队列内的下标（不是合并列表的下标）
   */
  async removeQueued(kind: "steer" | "followUp", index: number): Promise<void> {
    if (!this.client?.alive || !this.running) return;
    let dumped: { steering?: unknown[]; followUp?: unknown[] } | undefined;
    try {
      dumped = (await this.client.request("clear_queue", {}, 30000)) as typeof dumped;
    } catch (err) {
      this.deps.log(`removeQueued clear_queue: ${String(err)}\n`);
      this.deps.post({ type: "system", kind: "error", text: `could not clear queue: ${String(err)}` });
      return;
    }
    // pi 回传的是原始项（通常是纯字符串），用 queueItemText 归一成文本
    const steering = (dumped?.steering ?? []).map(queueItemText);
    const followUp = (dumped?.followUp ?? []).map(queueItemText);

    // 待重发的条目：文本 + 该条对应的图片。
    // 图片按**下标**取，不按文本匹配 —— 「只发图片」的条目文本是空串，
    // 多条空串之间无法区分，按文本找会互相串图。
    const pair = (texts: string[], media: ImageAttachment[][]) =>
      texts.map((text, i) => ({ text, images: media[i] ?? [] }));
    const steerPairs = pair(steering, this.queuedMedia.steer).filter((_, i) => kind !== "steer" || i !== index);
    const followPairs = pair(followUp, this.queuedMedia.followUp).filter((_, i) => kind !== "followUp" || i !== index);

    // 重发会重建整个队列，本地记录也整体重建（下面的 push 会按新顺序填回来）
    this.queuedMedia = { steer: [], followUp: [] };

    // 按 kind 顺序重新入队（steer 在前，与 pi 的消费顺序一致）
    for (const [entries, behavior] of [
      [steerPairs, "steer"] as const,
      [followPairs, "followUp"] as const,
    ]) {
      for (const entry of entries) {
        const fields: Record<string, unknown> = { message: entry.text, streamingBehavior: behavior };
        if (entry.images.length) {
          fields.images = entry.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
        }
        try {
          await this.client.request("prompt", fields, 30000);
        } catch (err) {
          this.deps.log(`removeQueued re-queue failed: ${String(err)}
`);
          this.deps.post({
            type: "system",
            kind: "error",
            text: `could not re-queue the remaining messages: ${String(err)}`,
          });
          return;
        }
        // 与重新入队的顺序保持一致
        this.queuedMedia[behavior].push(entry.images);
      }
    }
  }

  /**
   * 把 pi 的 `queue_update` 文本数组拼成带图片的展示条目。
   *
   * pi 只回传文本，图片得从 `queuedMedia` 里按**顺序**补：队列是 FIFO、
   * 消费从队头开始，所以「文本数组的后 N 个」对应「media 的后 N 个」。
   * 补完把 media 裁成同样长度，避免历史记录无限增长。
   *
   * @param raw  pi 回传的原始数组（通常是纯字符串，也可能是带 content 的对象）
   * @param kind 哪个队列，决定用哪一份 media 记录
   */
  private buildQueued(raw: unknown[], kind: "steer" | "followUp"): QueuedMessage[] {
    const texts = raw.map(queueItemText);
    const media = this.queuedMedia[kind];
    // 队列只会从队头被消费，所以留下尾部 N 个即可
    const tail = media.slice(Math.max(0, media.length - texts.length));
    this.queuedMedia[kind] = tail;
    return texts.map((text, i) => ({ text, images: tail[i] ?? [] }));
  }

  /** Answer an extension_ui_request (permission dialog subprotocol). */
  respondUi(id: string, fields: Record<string, unknown>): void {
    this.client?.respondUi(id, fields);
  }

  // ---- G: session management ----------------------------------------------

  /** G1: resume another session file. */
  async switchSession(sessionPath: string): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("switch_session", { sessionPath }, 30000)) as { cancelled?: boolean };
      if (data?.cancelled) {
        this.deps.post({ type: "system", kind: "info", text: "Session switch cancelled by a pi extension." });
        return;
      }
      await this.reloadSession();
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `switch session failed: ${String(err)}` });
    }
  }

  /** G2: fork a NEW session from a user message; returns the forked prompt text. */
  async forkAt(entryId: string): Promise<string | undefined> {
    if (!this.client?.alive) return undefined;
    try {
      const data = (await this.client.request("fork", { entryId }, 30000)) as { text?: string; cancelled?: boolean };
      if (data?.cancelled) {
        this.deps.post({ type: "system", kind: "info", text: "Fork cancelled by a pi extension." });
        return undefined;
      }
      await this.reloadSession();
      this.deps.post({
        type: "system",
        kind: "info",
        // 说清分叉点：pi 的 fork 是 `position: "before"`，新会话停在这条提问**之前**，
        // 提问原文会重回输入框（等你改写后再发）。不说清楚的话，用户会以为
        // 「fork 到 4」应该包含 4 的回复。
        text:
          "Forked into a new session, branched just BEFORE that prompt — " +
          "the prompt is back in the input for you to edit. The session you left stays in history (🕘).",
      });
      return data?.text;
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `fork failed: ${String(err)}` });
      return undefined;
    }
  }

  /**
   * G2: checkpoint rewind WITHIN the current session (bridge /vscode-nav command
   * → ctx.navigateTree). Abandoned branches stay in the same session tree.
   *
   * 这是「edit+resend」和「回到这里」**共用**的那一步。
   *
   * @param entryId 目标节点
   * @returns 该节点原始 prompt 的文本（找不到时为 undefined）——
   *          调用方用它回填输入框；纯 rewind 会忽略它
   */
  async rewindTo(entryId: string, endId?: string): Promise<string | undefined> {
    if (!this.client?.alive) return undefined;
    try {
      const fm = (await this.client.request("get_fork_messages", {}, 30000)) as {
        messages?: { entryId: string; text: string }[];
      };
      const text = fm.messages?.find((m) => m.entryId === entryId)?.text;
      // `endId` 是「这一回合的最后一个 entry」：树里只显示提问，但用户点「回到这里」
      // 时期望看到提问**和它的回答**。不带 endId 就是回到提问之前（edit+resend 用）。
      const target = endId ?? entryId;
      // 60s：复杂会话里 navigateTree 要重建整条链，慢是正常的 ——
      // 界面上会有 spinner（见 state.sessionOp），用户不会以为卡死
      await this.client.request("prompt", { message: `/vscode-nav ${target}` }, 60000);
      await this.reloadSession();
      await this.tree();
      return text;
    } catch (err) {
      this.deps.post({ type: "system", kind: "error", text: `rewind failed: ${String(err)}` });
      return undefined;
    }
  }

  /**
   * G2: edit+resend —— rewind 到该节点，并把原始 prompt 交还给界面做 prefill。
   *
   * 只比 `rewindTo` 多做一件事：把文本返回给宿主去发 `prefill`。
   */
  async editResend(entryId: string): Promise<string | undefined> {
    const text = await this.rewindTo(entryId);
    if (text !== undefined) {
      this.deps.post({
        type: "system",
        kind: "info",
        text: "Rewound to that prompt. The branch you left is still in the tree (🌳) — pick another node there to go back.",
      });
    }
    return text;
  }

  /**
   * 算出「这条提问所在的回合，最后一个 entry」的 id。
   *
   * 树里只显示 user message，但用户点「回到这里」时期望看到的是**提问 + 回答**，
   * 而不是只剩一条孤零零的提问。pi 的 entry 是链式的：助手的回复、工具调用
   * 都是这条提问的后代，下一条 user message 出现就代表进入新回合。
   *
   * 所以：沿子节点单链一直往下走，**遇到下一条 user message 就停**。
   * 分叉时优先走当前分支（`activeChain`），否则取最后一个子节点。
   *
   * @param node       这条提问在 get_tree 里的节点
   * @param activeChain leaf→root 的 id 集合，用来在分叉处选对方向
   * @returns 该回合最后一个 entry 的 id（没有回复时就是提问自己）
   */
  private turnEndOf(
    node: { entry: Record<string, unknown>; children?: unknown[] },
    activeChain: Set<string>,
  ): string {
    type N = { entry: Record<string, unknown>; children?: N[] };
    let cur = node as N;
    let last = String(node.entry.id);
    for (;;) {
      const kids = (cur.children ?? []) as N[];
      if (!kids.length) break;
      // 分叉：优先当前分支，否则取最后一条（通常是最近尝试的那条）
      const next = kids.length === 1 ? kids[0] : (kids.find((k) => activeChain.has(String(k.entry.id))) ?? kids[kids.length - 1]);
      const m = (next.entry.message ?? {}) as { role?: string };
      // 下一条提问 → 本回合到此结束
      if (next.entry.type === "message" && m.role === "user") break;
      if (!next.entry.id) break;
      last = String(next.entry.id);
      cur = next;
    }
    return last;
  }

  /** G2: session tree for the webview (message entries only, depth preserved). */
  async tree(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("get_tree", {}, 30000)) as {
        tree?: { entry: Record<string, unknown>; children?: unknown[] }[];
        leafId?: string;
      };
      // Only actionable / structural nodes: user prompts (fork points) and
      // branch markers. Assistant replies & tool rows are noise here.
      const parentOf = new Map<string, string>();
      const index = (list: { entry: Record<string, unknown>; children?: unknown[] }[]): void => {
        for (const node of list ?? []) {
          const entry = node.entry ?? {};
          for (const child of (node.children ?? []) as { entry: Record<string, unknown> }[]) {
            if (child.entry?.id) parentOf.set(String(child.entry.id), String(entry.id));
          }
          index((node.children ?? []) as { entry: Record<string, unknown>; children?: unknown[] }[]);
        }
      };
      index(data.tree ?? []);
      const activeChain = new Set<string>();
      let cur = data.leafId;
      // N18: cycle guard — a corrupt parent chain must not loop forever.
      while (cur && !activeChain.has(cur)) {
        activeChain.add(cur);
        cur = parentOf.get(cur);
      }
      const nodes: SessionTreeNode[] = [];
      const walk = (list: { entry: Record<string, unknown>; children?: unknown[] }[], depth: number): void => {
        for (const node of list ?? []) {
          const entry = node.entry ?? {};
          const msg = (entry.message ?? {}) as { role?: string; content?: ContentBlock[] };
          const isUser = entry.type === "message" && msg.role === "user";
          /**
           * `branch_summary` / `label` 是 pi 的内部结构节点（统一包装、摘要、标签），
           * **不显示**：用户要的是「我提过哪些问题、能回到哪一条」，
           * 一堆 `branch` / `vscode-checkpoint` 既没有信息量，又会把缩进逐层推深
           * （用户截图反馈：树越往下越歪，最后一个节点缩进到半屏）。
           *
           * 也不让它参与 depth 递增 —— 把它们当透明层，子节点保持同一深度。
           */
          if (isUser) {
            const text = (msg.content ?? [])
              .map((b) => (b.type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
              .filter(Boolean)
              .join(" ");
            nodes.push({
              id: String(entry.id),
              depth,
              role: "user",
              text: text.replace(/\s+/g, " ").slice(0, 90),
              isLeaf: entry.id === data.leafId,
              forkable: true,
              active: activeChain.has(String(entry.id)),
              turnEndId: this.turnEndOf(node, activeChain),
            });
          }
          walk((node.children ?? []) as { entry: Record<string, unknown>; children?: unknown[] }[], isUser ? depth + 1 : depth);
        }
      };
      walk(data.tree ?? [], 0);
      this.deps.post({ type: "sessionTree", nodes, leafId: data.leafId });
    } catch (err) {
      this.deps.log(`tree: ${String(err)}\n`);
    }
  }

  /** G4: pi's HTML export; returns the written path (pi may return cwd-relative). */
  async exportHtml(): Promise<string | undefined> {
    if (!this.client?.alive) return undefined;
    const data = (await this.client.request("export_html", {}, 60000)) as Record<string, unknown>;
    const p = data?.path ?? data?.outputPath ?? data?.file;
    if (typeof p !== "string") return undefined;
    return path.isAbsolute(p) ? p : path.resolve(this.deps.cwd, p);
  }

  /** G4: markdown export built from get_messages. */
  async exportMarkdown(): Promise<string | undefined> {
    if (!this.client?.alive) return undefined;
    const data = (await this.client.request("get_messages", {}, 30000)) as { messages?: AgentMessage[] };
    const parts: string[] = [`# Pi session ${this.sessionName ?? ""}`, ""];
    for (const m of data.messages ?? []) {
      if (m.role === "user" || m.role === "assistant") {
        parts.push(`## ${m.role === "user" ? "User" : "Assistant"}`, "");
        const content = typeof m.content === "string" ? m.content : "";
        if (content) parts.push(content, "");
        else {
          for (const b of (m.content as ContentBlock[]) ?? []) {
            if (b.type === "text") parts.push(String((b as { text?: unknown }).text ?? ""), "");
            else if (b.type === "toolCall") {
              const tc = b as { name?: string; arguments?: unknown };
              parts.push(`- tool \`${tc.name}\`: ${JSON.stringify(tc.arguments ?? {}).slice(0, 500)}`, "");
            }
          }
        }
      } else if (m.role === "toolResult") {
        parts.push(`> tool result (${m.toolName}${m.isError ? ", error" : ""}):`, "", "```", extractText({ content: Array.isArray(m.content) ? m.content : [] }).slice(0, 4000), "```", "");
      }
    }
    return parts.join("\n");
  }

  private async reloadSession(): Promise<void> {
    this.messages = [];
    this.tools.clear();
    this.currentAssistantId = undefined;
    this.queue = { steering: [], followUp: [] };
    this.queuedMedia = { steer: [], followUp: [] };
    this.autoNamed = false;
    this.deps.diff.resetRun();
    this.deps.post({ type: "reset", messages: [] });
    this.deps.post({ type: "toolsSync", tools: [] });
    this.deps.post({ type: "changedFiles", files: [] });
    this.deps.post({ type: "queue", ...this.queue });
    await this.rebuildHistory();
    const state = (await this.client!.request("get_state")) as RpcState;
    this.applyState(state);
    this.setState(state.isStreaming ? "running" : "idle");
    await this.refreshStats();
  }

  private firstUserSnippet(): string {
    const first = this.messages.find((m) => m.role === "user");
    return (
      first?.blocks
        .map((b) => (b.kind === "text" ? b.text : ""))
        .join("")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 24) ?? ""
    );
  }

  /** Retry: resend the last user prompt in this session. */
  async retryLast(): Promise<void> {
    const lastUser = [...this.messages].reverse().find((m) => m.role === "user");
    const text = lastUser?.blocks
      .map((b) => (b.kind === "text" ? b.text : ""))
      .join("")
      .trim();
    if (!text) return;
    await this.send(text, [], this.running ? "steer" : undefined);
  }

  /** Edit a user message: fork at its entry and hand the text back for prefill. */
  async editMessage(id: string): Promise<string | undefined> {
    const userIds = this.messages.filter((m) => m.role === "user").map((m) => m.id);
    const ordinal = userIds.indexOf(id);
    if (ordinal < 0 || !this.client?.alive) return undefined;
    try {
      const data = (await this.client.request("get_entries", {}, 30000)) as {
        entries?: { type?: string; id?: string; message?: { role?: string } }[];
      };
      const userEntries = (data.entries ?? []).filter((e) => e.type === "message" && e.message?.role === "user");
      const entry = userEntries[ordinal];
      if (!entry?.id) return undefined;
      return await this.forkAt(String(entry.id));
    } catch (err) {
      this.deps.log(`editMessage: ${String(err)}\n`);
      return undefined;
    }
  }

  /**
   * 手动给当前会话改名。
   *
   * 走 pi 的 `set_session_name`（`sessionManager.appendSessionInfo`），
   * 所以名字会写进会话文件 —— 重启、在历史列表里、导出时都是这个名字，
   * 而不是只存在 webview 里的临时状态。
   *
   * 同时置 `autoNamed = true`：用户手动命过名之后，不要再被「首条提问自动命名」
   * 或「模型生成标题」覆盖掉。
   *
   * @param name 新名字（首尾空白会被裁掉；空白名直接忽略）
   */
  async renameSession(name: string): Promise<void> {
    const clean = name.trim();
    if (!clean || !this.client?.alive) return;
    try {
      await this.client.request("set_session_name", { name: clean }, 15000);
      this.sessionName = clean;
      this.autoNamed = true;
      this.deps.onLabel?.(clean);
      this.deps.post({ type: "state", state: this.state, model: this.model, sessionName: clean });
    } catch (err) {
      this.deps.log(`rename: ${String(err)}
`);
      this.deps.post({ type: "system", kind: "error", text: `rename failed: ${String(err)}` });
    }
  }

  /** G3: name unnamed sessions after their first prompt (once per session). */
  private async autoName(): Promise<void> {
    if (this.autoNamed || this.sessionName || !this.client?.alive) return;
    this.autoNamed = true;
    const firstUser = this.messages.find((m) => m.role === "user");
    const text = firstUser?.blocks
      .map((b) => (b.kind === "text" ? b.text : ""))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return;
    if (this.deps.getConfig().autoTitle) {
      void this.autoTitle(text);
      return;
    }
    const name = text.slice(0, 60);
    try {
      await this.client.request("set_session_name", { name }, 15000);
      this.sessionName = name;
      this.deps.onLabel?.(name);
      this.deps.post({ type: "state", state: this.state, model: this.model, sessionName: name });
    } catch (err) {
      this.deps.log(`auto name: ${String(err)}\n`);
    }
  }

  /** Model-generated session title via an ephemeral pi process (no session pollution). */
  private titling = false;
  private async autoTitle(firstText: string): Promise<void> {
    if (this.titling || this.sessionName || !this.client?.alive) return;
    this.titling = true;
    let side: RpcClient | undefined;
    try {
      const launch = locatePi(this.deps.getConfig().piPath || undefined);
      if (!launch) return;
      side = new RpcClient(launch, this.deps.cwd, [
        "--mode",
        "rpc",
        "--no-session",
        ...(this.currentModelId ? ["--model", this.currentModelId] : []),
      ]);
      await side.start(20000);
      const settled = new Promise<void>((resolve) => {
        const h = (rec: Record<string, unknown>): void => {
          if (rec.type === "agent_settled") {
            side?.off("event", h);
            resolve();
          }
        };
        side?.on("event", h);
      });
      await side.request(
        "prompt",
        { message: `Summarize this task in at most 6 words, plain text, no quotes:\n${firstText.slice(0, 500)}` },
        30000,
      );
      await Promise.race([settled, new Promise((r) => setTimeout(r, 30000))]);
      const data = (await side.request("get_last_assistant_text", {}, 10000)) as { text?: string } | string;
      const title = (typeof data === "string" ? data : data?.text)?.trim().replace(/^["']|["']$/g, "").slice(0, 60);
      if (title && this.client?.alive) {
        await this.client.request("set_session_name", { name: title }, 15000);
        this.sessionName = title;
        this.deps.onLabel?.(title);
        this.deps.post({ type: "state", state: this.state, model: this.model, sessionName: title });
      }
    } catch (err) {
      this.deps.log(`autoTitle: ${String(err)}\n`);
    } finally {
      this.titling = false;
      await side?.shutdown();
    }
  }

  async refreshStats(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const s = (await this.client.request("get_session_stats")) as SessionStats;
      this.stats = {
        tokens: s.tokens?.total ?? 0,
        cost: s.cost ?? 0,
        contextPercent: s.contextUsage?.percent ?? undefined,
        contextTokens: s.contextUsage?.tokens ?? undefined,
        contextWindow: s.contextUsage?.contextWindow ?? undefined,
        breakdown: {
          input: s.tokens?.input ?? 0,
          output: s.tokens?.output ?? 0,
          cacheRead: s.tokens?.cacheRead ?? 0,
          cacheWrite: s.tokens?.cacheWrite ?? 0,
        },
      };
      this.deps.post({ type: "stats", ...this.stats });
      // Context pressure: warn once per distinct percent above threshold.
      const pct = this.stats.contextPercent;
      const threshold = this.deps.pressureThreshold ?? 80;
      if (threshold > 0 && pct != null && pct >= threshold && pct !== this.lastPressurePct) {
        this.lastPressurePct = pct;
        this.deps.post({ type: "contextPressure", percent: pct });
      } else if (pct != null && pct < threshold) {
        this.lastPressurePct = undefined;
      }
    } catch (err) {
      this.deps.log(`stats: ${String(err)}\n`);
    }
  }

  /**
   * 限制一次会话里内联图片的总大小。
   *
   * 为什么需要：`reset` 会用一条 postMessage 把整段历史发给 webview，
   * 图片是 base64 内联的（1MB 图 ≈ 1.3M 字符）。多张图会让面板恢复明显变慢。
   * 策略：从最新往旧累计，超过预算的图片**去掉 data**（保留 mimeType，chip 照常显示）。
   *
   * @param messages 要发送的消息（就地修改 image block 的 data）
   */
  private trimImageBudget(messages: UIMessage[]): void {
    /** 总预算：约 6M 字符（≈4.5MB 原始图片），足够日常会话，又不会拖慢 postMessage */
    let budget = 6_000_000;
    // 从最新往旧遍历：最近看的图片最可能被点开，优先保留
    for (let i = messages.length - 1; i >= 0; i--) {
      for (const block of messages[i].blocks) {
        if (block.kind !== "image" || !block.data) continue;
        if (block.data.length <= budget) {
          budget -= block.data.length;
        } else {
          block.data = undefined;
        }
      }
    }
  }

  private async rebuildHistory(): Promise<void> {
    if (!this.client?.alive) return;
    try {
      const data = (await this.client.request("get_messages", {}, 30000)) as { messages?: AgentMessage[] };
      const messages: UIMessage[] = [];
      const tools = new Map<string, ToolState>();
      for (const m of data.messages ?? []) {
        if (m.role === "user") {
          messages.push({ id: this.newId(), role: "user", blocks: blocksFromContent(m.content), timestamp: m.timestamp });
        } else if (m.role === "assistant") {
          messages.push({
            id: this.newId(),
            role: "assistant",
            blocks: blocksFromContent(m.content),
            stopReason: m.stopReason,
            error: m.stopReason === "error" ? m.error : undefined,
            model: m.model,
            timestamp: m.timestamp,
            durationMs: typeof m.durationMs === "number" ? m.durationMs : undefined,
          });
        } else if (m.role === "bashExecution") {
          // K2 history: render past !commands as bubble + standalone output card.
          const command = String(m.command ?? "");
          const histId = `userbash-hist-${messages.length}`;
          messages.push({
            id: this.newId(),
            role: "user",
            blocks: [
              { kind: "text", text: `!${command}` },
              { kind: "toolcall", toolCallId: histId, toolName: "bash", args: { command } },
            ],
            timestamp: m.timestamp,
          });
          const exitCode = typeof m.exitCode === "number" ? m.exitCode : undefined;
          tools.set(histId, {
            toolCallId: histId,
            toolName: "bash",
            args: { command },
            status: m.cancelled || (exitCode !== undefined && exitCode !== 0) ? "error" : "done",
            output: String(m.output ?? ""),
            exitCode,
          });
        } else if (m.role === "toolResult" && m.toolCallId) {
          const filePath = typeof m.details?.path === "string" ? m.details.path : undefined;
          tools.set(m.toolCallId, {
            toolCallId: m.toolCallId,
            toolName: m.toolName ?? "tool",
            args: {},
            status: m.isError ? "error" : "done",
            output: extractText({ content: Array.isArray(m.content) ? m.content : [] }),
            exitCode: typeof m.details?.exit_code === "number" ? m.details.exit_code : undefined,
            filePath,
            canDiff: m.toolName === "write" || m.toolName === "edit",
          });
        }
        // system / bashExecution / custom / branchSummary / compactionSummary: skipped in M1
      }
      // L5: cap restored history too; prune tool states orphaned by the cap.
      const kept = messages.slice(-HOST_MESSAGE_CAP);
      const keptToolIds = new Set(
        kept.flatMap((m) => m.blocks.filter((b) => b.kind === "toolcall").map((b) => (b as { toolCallId: string }).toolCallId)),
      );
      // N12: prune strictly by visibility — userbash states are not exempt.
      for (const id of [...tools.keys()]) {
        if (!keptToolIds.has(id)) tools.delete(id);
      }
      this.messages = kept;
      this.tools = tools;
      // 图片预算：历史回放会把 `reset` 整包 postMessage 给 webview，
      // base64 图片可能上百 KB。超过总预算的图片去掉 data（只留 mimeType），
      // 界面仍显示文件名 chip，只是不能再点开预览 —— 换来 resync 不卡顿。
      this.trimImageBudget(kept);
      this.deps.post({ type: "reset", messages: kept });
      this.deps.post({ type: "toolsSync", tools: [...tools.values()] });
    } catch (err) {
      this.deps.log(`history rebuild: ${String(err)}\n`);
    }
  }

  // ---- event handling ------------------------------------------------------

  private handleEvent(rec: Record<string, unknown>): void {
    const type = rec.type as string;
    switch (type) {
      case "agent_start":
        this.running = true;
        this.deps.diff.resetRun();
        this.deps.post({ type: "runState", running: true });
        this.deps.post({ type: "changedFiles", files: [] });
        this.setState("running");
        break;
      case "message_start":
        this.onMessageStart(rec.message as AgentMessage);
        break;
      case "message_update":
        this.onMessageUpdate(rec.assistantMessageEvent as AssistantStreamEvent);
        break;
      case "message_end":
        this.onMessageEnd(rec.message as AgentMessage);
        break;
      case "tool_execution_start":
        this.onToolStart(rec);
        break;
      case "tool_execution_update":
        this.onToolUpdate(rec);
        break;
      case "tool_execution_end":
        this.onToolEnd(rec);
        break;
      case "queue_update": {
        this.queue = {
          steering: this.buildQueued((rec.steering as unknown[]) ?? [], "steer"),
          followUp: this.buildQueued((rec.followUp as unknown[]) ?? [], "followUp"),
        };
        this.deps.post({ type: "queue", ...this.queue });
        break;
      }
      case "compaction_start":
        // `key: "compaction"` 让这一条和 compaction_end 的通知互相**替换**，而不是叠加。
        // 不设 ttl：压缩期间必须一直能看到「正在做什么」。
        this.deps.post({
          type: "system",
          kind: "info",
          key: "compaction",
          text: `Compacting context (${String(rec.reason)})…`,
        });
        break;
      case "compaction_end": {
        // 三个分支都用同一个 key（把上面那条「进行中」顶掉），只有成功的带 ttl ——
        // 失败/中止是用户需要看到的信息，得等他手动关。
        if (rec.errorMessage) {
          this.deps.post({
            type: "system",
            kind: "error",
            key: "compaction",
            text: `Compaction failed: ${String(rec.errorMessage)}`,
          });
        } else if (rec.aborted) {
          this.deps.post({ type: "system", kind: "info", key: "compaction", text: "Compaction aborted." });
        } else {
          const r = rec.result as { tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
          this.deps.post({
            type: "system",
            kind: "info",
            key: "compaction",
            // 结果看一眼就够了，8 秒后自己消失（也可以点 × 提前关）
            ttl: 8000,
            text: `Context compacted: ${r?.tokensBefore ?? "?"} → ~${r?.estimatedTokensAfter ?? "?"} tokens.`,
          });
        }
        break;
      }
      case "auto_retry_start":
        this.deps.post({
          type: "system",
          kind: "info",
          text: `Retrying (${String(rec.attempt)}/${String(rec.maxAttempts)}): ${String(rec.errorMessage ?? "")}`,
        });
        break;
      case "auto_retry_end":
        if (rec.success === false) {
          this.deps.post({ type: "system", kind: "error", text: `Run failed after retries: ${String(rec.finalError ?? "")}` });
        }
        break;
      case "summarization_retry_scheduled":
        this.deps.post({ type: "system", kind: "info", text: `Summarization retry scheduled: ${String(rec.errorMessage ?? "")}` });
        break;
      case "extension_error":
        this.deps.post({
          type: "system",
          kind: "error",
          text: `pi extension error in ${String(rec.event)}: ${String(rec.error)}`,
        });
        break;
      case "bash_execution_update": {
        const ub = typeof rec.id === "string" ? this.userBash.get(rec.id) : undefined;
        if (ub && typeof rec.delta === "string") {
          ub.output = capOutput(ub.output + rec.delta);
          this.toolBuf.set(rec.id as string, ub.output);
          if (!this.toolTimer) this.toolTimer = setTimeout(() => this.flushTools(), TOOL_FLUSH_MS);
        }
        break;
      }
      case "session_info_changed":
        this.sessionName = typeof rec.name === "string" ? rec.name : undefined;
        this.deps.post({ type: "state", state: this.state, model: this.model, sessionName: this.sessionName });
        break;
      case "agent_settled":
        this.flushDeltas();
        this.flushTools();
        this.running = false;
        this.deps.post({ type: "runState", running: false });
        if (this.state === "running") this.setState("idle");
        void this.refreshStats();
        void this.autoName();
        this.deps.onSettled?.();
        break;
      default:
        // agent_end, turn_start/end, bash_execution_update, entry_appended,
        // thinking_level_changed, unknown future events: tolerated, no UI in M1
        break;
    }
  }

  private onMessageStart(msg: AgentMessage): void {
    if (!msg || msg.role === "system") return;
    if (msg.role === "user") {
      const ui: UIMessage = { id: this.newId(), role: "user", blocks: blocksFromContent(msg.content), timestamp: msg.timestamp };
      this.pushMessage(ui);
      this.deps.post({ type: "messageStart", message: ui });
    } else if (msg.role === "assistant") {
      const ui: UIMessage = { id: this.newId(), role: "assistant", blocks: [], streaming: true, timestamp: msg.timestamp };
      this.pushMessage(ui);
      this.currentAssistantId = ui.id;
      this.deps.post({ type: "messageStart", message: ui });
    }
  }

  /** L5: bound host-side transcript memory; prune orphaned tool states. */
  private pushMessage(ui: UIMessage): void {
    this.messages.push(ui);
    while (this.messages.length > HOST_MESSAGE_CAP) {
      const removed = this.messages.shift();
      for (const b of removed?.blocks ?? []) {
        if (b.kind === "toolcall") this.tools.delete(b.toolCallId);
      }
    }
  }

  private currentAssistant(): UIMessage | undefined {
    return this.messages.find((m) => m.id === this.currentAssistantId);
  }

  private onMessageUpdate(ev: AssistantStreamEvent): void {
    const msg = this.currentAssistant();
    if (!msg || !ev) return;
    const idx = (ev as { contentIndex?: number }).contentIndex;
    switch (ev.type) {
      case "text_start":
      case "thinking_start": {
        const kind = ev.type === "text_start" ? "text" : "thinking";
        this.ensureBlock(msg, idx ?? msg.blocks.length, kind);
        break;
      }
      case "text_delta":
      case "thinking_delta": {
        const kind = ev.type === "text_delta" ? "text" : "thinking";
        const i = idx ?? msg.blocks.length;
        const block = this.ensureBlock(msg, i, kind);
        const delta = (ev as { delta?: string }).delta ?? "";
        if (block.kind === kind) block.text += delta;
        this.queueDelta(msg.id, i, kind, delta);
        break;
      }
      case "text_end":
      case "thinking_end": {
        const kind = ev.type === "text_end" ? "text" : "thinking";
        const i = idx ?? msg.blocks.length;
        const content = (ev as { content?: string }).content ?? "";
        const block = this.ensureBlock(msg, i, kind);
        if (block.kind === kind) block.text = content;
        this.flushDeltaKey(`${msg.id}:${i}:${kind}`);
        this.deps.post({ type: "blockSet", messageId: msg.id, blockIndex: i, kind, text: content });
        break;
      }
      case "toolcall_start": {
        const e = ev as { contentIndex: number; id: string; toolName: string };
        const i = e.contentIndex ?? msg.blocks.length;
        while (msg.blocks.length < i) msg.blocks.push({ kind: "text", text: "" });
        msg.blocks[i] = { kind: "toolcall", toolCallId: e.id, toolName: e.toolName, args: {} };
        this.deps.post({ type: "toolcallBlock", messageId: msg.id, blockIndex: i, toolCallId: e.id, toolName: e.toolName });
        break;
      }
      case "toolcall_end": {
        const e = ev as { contentIndex: number; toolCall: { id: string; name: string; arguments: Record<string, unknown> } };
        const block = msg.blocks[e.contentIndex];
        if (block?.kind === "toolcall") block.args = e.toolCall?.arguments ?? {};
        break;
      }
      default:
        break;
    }
  }

  private ensureBlock(msg: UIMessage, index: number, kind: "text" | "thinking"): UIBlock {
    while (msg.blocks.length <= index) msg.blocks.push({ kind: "text", text: "" });
    let block = msg.blocks[index];
    if (block.kind !== kind) {
      block = { kind, text: "" } as UIBlock;
      msg.blocks[index] = block;
    }
    return block;
  }

  private onMessageEnd(msg: AgentMessage): void {
    if (!msg) return;
    if (msg.role === "assistant") {
      const target = this.currentAssistant();
      if (!target) return;
      this.flushDeltasFor(target.id);
      target.blocks = blocksFromContent(msg.content);
      target.streaming = false;
      target.stopReason = msg.stopReason;
      target.model = msg.model;
      target.timestamp = msg.timestamp;
      target.durationMs = typeof msg.durationMs === "number" ? msg.durationMs : undefined;
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        target.error = msg.error ?? (msg.stopReason === "aborted" ? "Aborted" : "Model error");
      }
      this.deps.post({ type: "messageEnd", message: { ...target } });
      this.currentAssistantId = undefined;
    } else if (msg.role === "user") {
      const lastUser = [...this.messages].reverse().find((m) => m.role === "user");
      if (lastUser) {
        lastUser.blocks = blocksFromContent(msg.content);
        this.deps.post({ type: "messageEnd", message: { ...lastUser } });
      }
    }
  }

  private onToolStart(rec: Record<string, unknown>): void {
    if (rec.parentToolCallId) return; // nested calls: no transcript card in M1
    const toolCallId = String(rec.toolCallId);
    const toolName = String(rec.toolName);
    const args = (rec.args as Record<string, unknown>) ?? {};
    const rawPath = typeof args.path === "string" ? args.path : undefined;
    const tool: ToolState = {
      toolCallId,
      toolName,
      args,
      status: "running",
      output: "",
      filePath: rawPath,
      canDiff: toolName === "write" || toolName === "edit",
    };
    this.tools.set(toolCallId, tool);
    this.deps.post({ type: "toolStart", tool });
    if (rawPath && (toolName === "write" || toolName === "edit")) {
      void this.deps.diff
        .snapshot(toolCallId, rawPath)
        .then(() => {
          // H3: pre-compute proposed content while the bridge gate is still waiting.
          const original = this.deps.diff.originalFor(toolCallId);
          if (original !== undefined) {
            const prop = proposedContent(toolName, args, original);
            if (prop !== null) {
              this.deps.diff.setProposed(toolCallId, rawPath, prop);
              this.deps.onProposedReady?.(toolCallId);
            }
          }
          this.deps.diff.addChanged(toolCallId, rawPath);
          this.deps.post({ type: "changedFiles", files: this.deps.diff.changedRelPaths() });
        })
        .catch((err) => this.deps.log(`snapshot failed: ${String(err)}\n`));
    }
  }

  private onToolUpdate(rec: Record<string, unknown>): void {
    const tool = this.tools.get(String(rec.toolCallId));
    if (!tool) return;
    const partial = rec.partialResult as { content?: ContentBlock[]; details?: Record<string, unknown> } | undefined;
    let text = extractText(partial);
    if (!text && typeof partial?.details?.output === "string") text = partial.details.output;
    if (text) {
      tool.output = capOutput(text); // bash partial output is cumulative
      this.toolBuf.set(tool.toolCallId, tool.output);
      if (!this.toolTimer) {
        this.toolTimer = setTimeout(() => this.flushTools(), TOOL_FLUSH_MS);
      }
    }
  }

  private onToolEnd(rec: Record<string, unknown>): void {
    const tool = this.tools.get(String(rec.toolCallId));
    if (!tool) return;
    const result = rec.result as { content?: ContentBlock[]; details?: Record<string, unknown> } | undefined;
    const text = extractText(result);
    if (text) tool.output = capOutput(text);
    tool.status = rec.isError ? "error" : "done";
    tool.durationMs = typeof rec.durationMs === "number" ? rec.durationMs : undefined;
    tool.exitCode = typeof result?.details?.exit_code === "number" ? result.details.exit_code : undefined;
    this.deps.diff.dropProposed(tool.toolCallId);
    this.toolBuf.delete(tool.toolCallId);
    this.deps.post({
      type: "toolEnd",
      toolCallId: tool.toolCallId,
      status: tool.status,
      output: tool.output,
      durationMs: tool.durationMs,
      exitCode: tool.exitCode,
      canDiff: !!tool.canDiff,
      canUndo: this.deps.diff.hasSnapshot(tool.toolCallId),
    });
  }

  // ---- throttling ----------------------------------------------------------

  private queueDelta(messageId: string, blockIndex: number, kind: "text" | "thinking", delta: string): void {
    const key = `${messageId}:${blockIndex}:${kind}`;
    const entry = this.deltaBuf.get(key);
    if (entry) entry.text += delta;
    else this.deltaBuf.set(key, { messageId, blockIndex, kind, text: delta });
    if (!this.deltaTimer) this.deltaTimer = setTimeout(() => this.flushDeltas(), DELTA_FLUSH_MS);
  }

  private flushDeltaKey(key: string): void {
    const entry = this.deltaBuf.get(key);
    if (entry) {
      this.deltaBuf.delete(key);
      this.deps.post({ type: "delta", messageId: entry.messageId, blockIndex: entry.blockIndex, kind: entry.kind, delta: entry.text });
    }
  }

  private flushDeltasFor(messageId: string): void {
    for (const key of [...this.deltaBuf.keys()]) {
      if (key.startsWith(messageId + ":")) this.flushDeltaKey(key);
    }
  }

  private flushDeltas(): void {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = undefined;
    }
    for (const [, entry] of this.deltaBuf) {
      this.deps.post({ type: "delta", messageId: entry.messageId, blockIndex: entry.blockIndex, kind: entry.kind, delta: entry.text });
    }
    this.deltaBuf.clear();
  }

  private flushTools(): void {
    if (this.toolTimer) {
      clearTimeout(this.toolTimer);
      this.toolTimer = undefined;
    }
    for (const [toolCallId, output] of this.toolBuf) {
      this.deps.post({ type: "toolUpdate", toolCallId, output });
    }
    this.toolBuf.clear();
  }
}