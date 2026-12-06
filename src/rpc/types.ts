/**
 * Minimal typed subset of pi's RPC protocol (pi --mode rpc, JSONL over stdio).
 * Mirrors packages/coding-agent/src/modes/rpc/rpc-types.ts and docs/json.md.
 * Verified against pi 1.5.2. Unknown record types must be tolerated.
 */

export interface RpcModel {
  id: string;
  name: string;
  provider: string;
  api: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
}

export interface RpcState {
  model?: RpcModel;
  thinkingLevel?: string;
  isStreaming: boolean;
  isCompacting?: boolean;
  steeringMode?: string;
  followUpMode?: string;
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  autoCompactionEnabled?: boolean;
  messageCount?: number;
  pendingMessageCount?: number;
}

export interface SessionStats {
  sessionFile?: string;
  sessionId?: string;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export interface RpcResponse {
  type: "response";
  id?: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface ExtensionUiRequest {
  type: "extension_ui_request";
  id: string;
  method: "select" | "confirm" | "input" | "editor" | "notify" | "setStatus" | "setWidget" | "setTitle" | string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  [key: string]: unknown;
}

/** Content blocks inside messages (pi-ai shapes). */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; redacted?: boolean }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

export interface AgentMessage {
  role: string;
  content?: ContentBlock[] | string;
  timestamp?: number;
  // assistant
  model?: string;
  provider?: string;
  stopReason?: string;
  error?: string;
  usage?: { totalTokens?: number; cost?: { total?: number } };
  // toolResult
  toolCallId?: string;
  toolName?: string;
  details?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

/** Nested assistantMessageEvent inside message_update records. */
export type AssistantStreamEvent =
  | { type: "start" }
  | { type: "text_start"; contentIndex: number }
  | { type: "text_delta"; contentIndex: number; delta: string }
  | { type: "text_end"; contentIndex: number; content: string }
  | { type: "thinking_start"; contentIndex: number }
  | { type: "thinking_delta"; contentIndex: number; delta: string }
  | { type: "thinking_end"; contentIndex: number; content: string }
  | { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
  | { type: "toolcall_delta"; contentIndex: number; delta: string }
  | { type: "toolcall_end"; contentIndex: number; toolCall: { id: string; name: string; arguments: Record<string, unknown> } }
  | { type: "done"; reason?: string }
  | { type: "error"; reason?: string; error?: string }
  | { type: string; [key: string]: unknown };

export interface ToolResultPayload {
  content?: ContentBlock[];
  details?: Record<string, unknown>;
}

/** Extract display text from a tool result / partial result payload. */
export function extractText(payload: ToolResultPayload | undefined): string {
  if (!payload) return "";
  const parts: string[] = [];
  for (const block of payload.content ?? []) {
    if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("");
}

/**
 * 把一条 content block 数组压成**一行**展示文本。
 *
 * - `text` 块：文字拼起来（空白的块跳过，否则会拼出一串空格）
 * - `image` 块：不展开内容，只数个数，最后追加 `[image]` / `[N images]`
 *
 * 返回 `undefined` 表示这批块里没有任何可展示的东西（调用方继续往下兜底）。
 */
function blocksText(blocks: unknown[]): string | undefined {
  const parts: string[] = [];
  let images = 0;
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const block = b as { type?: string; text?: unknown };
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) parts.push(block.text);
    else if (block.type === "image") images += 1;
  }
  if (images) parts.push(images === 1 ? "[image]" : `[${images} images]`);
  return parts.length ? parts.join(" ") : undefined;
}

/**
 * 队列项的展示文本。
 *
 * pi 的 `queue_update` 通常给纯字符串（`_steeringMessages` 里存的就是 prompt 的 text），
 * 但不同版本 / 扩展可能塞进 `{ message | text | content }` 形态的对象，这里都兼容。
 *
 * ⚠️ 底线：**绝不能** `JSON.stringify(item)` 兜底。队列里的图片是 base64，
 * 整串打出来就是几十万字符的乱码，chip 直接「看不了」—— 用户实测反馈的正是这个：
 * 粘了一张图进队列，那条 chip 变成了一屏 `iVBORw0KGgo…`。
 * 认不出的形状就退回一句占位，宁可少显示也别泄载荷。
 */
export function queueItemText(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const obj = item as Record<string, unknown>;
    // 1) 直接的字符串字段（`content` 也可能是纯字符串，一并收）
    for (const key of ["message", "text", "content"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v;
    }
    // 2) 数组形态：`content` 优先，其次是 `message`
    const blocks = Array.isArray(obj.content) ? obj.content : Array.isArray(obj.message) ? obj.message : undefined;
    if (blocks) {
      const text = blocksText(blocks);
      if (text) return text;
    }
  }
  return "(queued message)";
}