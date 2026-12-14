/**
 * Mock pi subprocess speaking the RPC JSONL protocol.
 * Usage: node mock-pi.mjs [normal|ui|exit-early]
 * Writes CRLF-terminated records (client must strip CR) and embeds U+2028/U+2029
 * inside JSON strings (client must NOT split on them).
 */
import fs from "node:fs";

const scenario = process.argv[2] ?? "normal";

if (process.argv.includes("--version")) {
  process.stdout.write("1.5.2\n");
  process.exit(0);
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\r\n");
}

function reply(id, command, data) {
  send({ id, type: "response", command, success: true, data });
}

const STATE = {
  model: { id: "test-model", name: "Test Model", provider: "test", api: "test" },
  thinkingLevel: "off",
  isStreaming: false,
  sessionId: "sess-1",
  /**
   * 会话文件路径。
   *
   * 默认是 /tmp/sess-1.jsonl（不存在 → 宿主回退到 `get_entries` RPC，
   * 这是绝大部分用例想要的）。测试「树里的 current 落在哪」时，
   * 用 `PI_MOCK_SESSION_FILE` 指到一个真实的临时 JSONL 上，
   * 这样宿主会走「直接读文件」那条路（也就是线上真正用的路径）。
   */
  sessionFile: process.env.PI_MOCK_SESSION_FILE ?? "/tmp/sess-1.jsonl",
  messageCount: 0,
};

/**
 * 把收到的启动参数写到文件里，供测试断言「重启时到底带了哪些 --session / --continue」。
 *
 * 为什么需要：`start()` 决定启动参数的逻辑（重启要恢复当前会话）不是纯函数，
 * 它读 `this.sessionFile` 和 `deps.getConfig()`。只有看子进程真正收到什么 argv，
 * 才能确认「点 Restart 之后 pi 加载的是原来那个会话」。
 *
 * ⚠️ 只记录**会话进程**（带 `--mode`）。
 * `checkAuth()` 会在启动后 spawn `pi auth check --provider X --json`，
 * 那个子进程同样继承 PI_MOCK_ARGV_FILE —— 不排除的话它会把会话进程写的
 * 内容覆写掉，测试读到的就是 `auth check` 的参数
 * （实测在 macOS 上稳定复现：Windows/ubuntu 因为时序凑巧先读到才"通过"）。
 */
if (process.env.PI_MOCK_ARGV_FILE && process.argv.includes("--mode")) {
  try {
    fs.writeFileSync(process.env.PI_MOCK_ARGV_FILE, JSON.stringify(process.argv.slice(2)));
  } catch {
    /* 写不了就算了，不该让 mock 崩 */
  }
}

let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).replace(/\r$/, "");
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    handle(rec);
  }
});

function handle(rec) {
  switch (rec.type) {
    case "get_state":
      reply(rec.id, "get_state", STATE);
      if (scenario === "exit-early") setTimeout(() => process.exit(3), 30);
      break;
    case "slow_command":
      setTimeout(() => reply(rec.id, "slow_command", {}), 500);
      break;
    case "get_session_stats":
      reply(rec.id, "get_session_stats", {
        tokens: { input: 50, output: 50, cacheRead: 0, cacheWrite: 0, total: 100 },
        cost: 0.01,
        contextUsage: { tokens: 50, contextWindow: 1000, percent: scenario === "highctx" ? 85 : 5 },
      });
      break;
    case "get_messages":
      reply(rec.id, "get_messages", { messages: scenario === "history" ? HISTORY : [] });
      break;
    case "get_commands":
      reply(rec.id, "get_commands", { commands: [{ name: "deploy", description: "Deploy the app", source: "extension" }] });
      break;
    case "get_available_models":
      reply(rec.id, "get_available_models", { models: [STATE.model] });
      break;
    case "set_model":
      reply(rec.id, "set_model", { ...STATE.model, id: rec.modelId });
      break;
    case "get_available_thinking_levels":
      reply(rec.id, "get_available_thinking_levels", { levels: ["off", "high"] });
      break;
    case "set_thinking_level":
      STATE.thinkingLevel = rec.level;
      reply(rec.id, "set_thinking_level", {});
      break;
    case "set_auto_compaction":
      STATE.autoCompactionEnabled = rec.enabled;
      reply(rec.id, "set_auto_compaction", {});
      break;
    case "set_auto_retry":
      STATE.autoRetryEnabled = rec.enabled;
      reply(rec.id, "set_auto_retry", {});
      break;
    case "set_steering_mode":
      STATE.steeringMode = rec.mode;
      reply(rec.id, "set_steering_mode", {});
      break;
    case "compact":
      reply(rec.id, "compact", {});
      break;
    case "abort_bash":
      reply(rec.id, "abort_bash", {});
      break;
    case "bash":
      send({ type: "bash_execution_update", id: rec.id, delta: "hi\n" });
      reply(rec.id, "bash", { output: "hi\n", exitCode: 0, cancelled: false });
      break;
    case "new_session":
      reply(rec.id, "new_session", { cancelled: false });
      break;
    /**
     * 宿主现在用 `get_entries`（**扁平数组**，每条自带 parentId）而不是
     * `get_tree`（嵌套树）—— 后者的嵌套深度等于消息条数，
     * 几千条时 pi 侧 `JSON.stringify` 会 RangeError（实测 3000 层）。
     */
    case "get_entries":
      reply(rec.id, "get_entries", {
        entries: [
          { type: "message", id: "e1", parentId: null, message: { role: "user", content: [{ type: "text", text: "first question" }] } },
          { type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: [{ type: "text", text: "first answer" }] } },
        ],
        leafId: "e2",
      });
      break;
    case "fork":
      reply(rec.id, "fork", { text: "first question", cancelled: false });
      break;
    case "switch_session":
      reply(rec.id, "switch_session", { cancelled: false });
      break;
    case "set_session_name":
      reply(rec.id, "set_session_name", {});
      break;
    case "get_last_assistant_text":
      reply(rec.id, "get_last_assistant_text", { text: "Mock title" });
      break;
    case "get_entries":
      reply(rec.id, "get_entries", {
        entries: [
          { type: "message", id: "e1", message: { role: "user" } },
          { type: "message", id: "e2", message: { role: "assistant" } },
        ],
      });
      break;
    case "export_html":
      reply(rec.id, "export_html", { path: "/tmp/pi-export.html" });
      break;
    case "clear_queue":
      reply(rec.id, "clear_queue", {});
      send({ type: "queue_update", steering: [], followUp: [] });
      break;
    case "abort":
      send({ type: "agent_settled", aborted: true });
      reply(rec.id, "abort", {});
      break;
    case "extension_ui_response":
      if (pendingUi && rec.id === pendingUi.id) {
        const allowed = rec.confirmed === true;
        pendingUi = null;
        finishRun(allowed);
      }
      break;
    case "get_fork_messages": {
      /**
       * 有真实会话文件时按文件内容回答，否则退回一条固定的假数据。
       *
       * 为什么要读文件：`edit+resend` 的文本是从这里取的，而不同用例铺的
       * 提问 id 各不相同。写死 `e1` 会让「编辑 u2」这类用例拿到 undefined，
       * 看上去像功能坏了，其实是 mock 不认识那条 id。
       */
      const file = process.env.PI_MOCK_SESSION_FILE;
      let messages = [{ entryId: "e1", text: "first question" }];
      if (file && fs.existsSync(file)) {
        const parsed = [];
        for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
          if (!raw.trim()) continue;
          let e;
          try {
            e = JSON.parse(raw);
          } catch {
            continue; // 半行/坏行：和宿主一样跳过
          }
          if (e?.type === "message" && e.message?.role === "user" && typeof e.id === "string") {
            const text = (e.message.content ?? [])
              .map((b) => (b?.type === "text" ? String(b.text ?? "") : ""))
              .filter(Boolean)
              .join(" ");
            parsed.push({ entryId: e.id, text });
          }
        }
        if (parsed.length > 0) messages = parsed;
      }
      reply(rec.id, "get_fork_messages", { messages });
      break;
    }
    case "prompt":
      if (String(rec.message ?? "").startsWith("/vscode-nav")) {
        /**
         * 复刻 pi 的真实副作用：带 `--summarize` 时，pi 会在**共同祖先**下面
         * append 一个 `branch_summary` 条目，并把 leaf 指向那个摘要节点。
         * 这正是「摘要节点会抢走 current」的现场 —— 宿主必须靠 leafPin 顶住。
         * 只有指定了真实会话文件（PI_MOCK_SESSION_FILE）才写，避免污染其它用例。
         */
        if (String(rec.message).includes("--summarize")) {
          const file = process.env.PI_MOCK_SESSION_FILE;
          if (file) {
            fs.appendFileSync(
              file,
              JSON.stringify({
                id: "bs-summary",
                parentId: "a1",
                type: "branch_summary",
                summary: "summary of the branch we left",
              }) + "\n",
            );
          }
        }
        reply(rec.id, "prompt", { disposition: "handled" });
        break;
      }
      reply(rec.id, "prompt", { disposition: "started" });
      startRun(rec.message ?? "");
      break;
    case "bad_command":
      send({ id: rec.id, type: "response", command: "bad_command", success: false, error: "nope" });
      break;
    default:
      if (rec.id) reply(rec.id, rec.type, {});
  }
}

const HISTORY = [
  { role: "system", content: "" },
  { role: "user", content: [{ type: "text", text: "earlier question" }], timestamp: 1 },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "earlier answer" },
      { type: "toolCall", id: "old_call", name: "write", arguments: { path: "a.txt", content: "x" } },
    ],
    stopReason: "toolUse",
    timestamp: 2,
  },
  {
    role: "toolResult",
    toolCallId: "old_call",
    toolName: "write",
    content: [{ type: "text", text: "wrote a.txt" }],
    details: { path: "a.txt" },
    isError: false,
    timestamp: 3,
  },
  { role: "bashExecution", command: "echo past", output: "past\n", exitCode: 0, cancelled: false, truncated: false, timestamp: 4 },
];

let pendingUi = null;
let runMessage = "";

function startRun(message) {
  runMessage = message;
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_start", message: { role: "user", content: [{ type: "text", text: message }], timestamp: 1 } });
  send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: message }], timestamp: 1 } });
  send({ type: "message_start", message: { role: "assistant", content: [] } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  // U+2028/U+2029 inside the JSON string: must not break LF framing
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello world !" } });
  send({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "call_1", toolName: "bash" } });
  send({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "call_1", name: "bash", arguments: { command: "echo hi" } } },
  });
  send({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Hello world !" } });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Hello world !" },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo hi" } },
      ],
      stopReason: "toolUse",
      timestamp: 2,
    },
  });
  send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo hi" } });
  if (scenario === "ui") {
    pendingUi = { id: "ui-1" };
    send({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Allow bash?", message: "echo hi", timeout: 5000 });
    return; // wait for extension_ui_response
  }
  finishRun(true);
}

function finishRun(allowed) {
  if (allowed) {
    send({
      type: "tool_execution_update",
      toolCallId: "call_1",
      toolName: "bash",
      args: { command: "echo hi" },
      partialResult: { content: [{ type: "text", text: "hi\n" }], details: {} },
    });
    send({
      type: "tool_execution_end",
      toolCallId: "call_1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "hi\n" }], details: { exit_code: 0 } },
      isError: false,
      durationMs: 5,
    });
  } else {
    send({
      type: "tool_execution_end",
      toolCallId: "call_1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "blocked by user" }], details: {} },
      isError: true,
    });
  }
  send({ type: "queue_update", steering: [], followUp: [] });
  send({ type: "turn_end" });
  send({ type: "agent_end", messages: [] });
  send({ type: "agent_settled", aborted: false });
}

process.stdin.on("end", () => process.exit(0));