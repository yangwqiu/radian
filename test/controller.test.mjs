import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildLaunchArgs, Controller } from "./build/rpc.cjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const mockPi = path.join(here, "mock-pi.mjs");

/**
 * 造一个假的 pi 安装目录，供 Controller 真的去 spawn 一个子进程。
 *
 * 【为什么要按平台分支 —— 这是 CI 在 macOS/Linux 上失败、本地却一直绿的根因】
 * `locator.toLaunch()` 对「配置的 piPath」的解释是平台相关的：
 *   - win32：若同目录存在 `pi-launcher.js`，就用 `node pi-launcher.js` 启动它
 *            （这样能绕开 cmd.exe 对参数引号的重写）；
 *   - 其它平台：把配置的这个文件**直接当成可执行文件 spawn**，不解析 .cmd。
 * 因此：Windows 上摆一个 `pi.cmd` 是能跑的（宿主顺着 launcher 分支走），
 * 但在 macOS/Linux 上摆同样的 `pi.cmd`，spawn 会立即 ENOENT/EACCES，
 * Controller.start() 十几毫秒就掉进 error 状态，
 * 后面所有依赖子进程通信的用例就全变成 `waitFor timeout`。
 *
 * 修法：Unix 上改放一个带 shebang、有可执行位的 `pi` 脚本。
 * 两条路径注入给 mock 的语义完全一致（场景名插到 argv[2]），
 * 所以下面的断言不需要按平台分叉。
 *
 * @param scenario 传给 mock-pi 的场景名（normal / permission / ...）
 * @param cfg      覆盖默认控制器配置（只覆盖传入的键）
 * @returns `{ deps, posted, uiRequests, dir }`；dir 是临时目录，测试里可用于断言
 */
function harness(scenario = "normal", cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ctrl-"));

  // 启动引导的公共部分：把场景名插到参数第 2 位，再动态 import mock。
  // 用**动态** import 而不是 require —— mock-pi.mjs 是 ESM，
  // 而这段引导代码在 Windows 分支里是无 type 标记的 .js（按 CJS 执行），
  // 动态 import() 在 CJS 里同样合法。
  const boot = `process.argv.splice(2, 0, ${JSON.stringify(scenario)});\nimport(${JSON.stringify(pathToFileURL(mockPi).href)});\n`;

  let piPath;
  if (process.platform === "win32") {
    // 还原 Windows 托管安装的真实布局：pi.cmd + 同级的 pi-launcher.js。
    // 宿主会命中 toLaunch() 的 launcher 分支，用 `node pi-launcher.js` 启动。
    fs.writeFileSync(path.join(dir, "pi-launcher.js"), boot);
    piPath = path.join(dir, "pi.cmd");
    fs.writeFileSync(piPath, "@node \"%~dp0pi-launcher.js\" %*\n");
  } else {
    // POSIX：宿主会直接 exec 这个文件，所以它必须能独立运行 ——
    // 加 shebang（由 /usr/bin/env 在 PATH 里找 node）、内容复用同一份 boot、
    // 再补可执行位（少了 chmodSync 会报 EACCES）。
    piPath = path.join(dir, "pi");
    fs.writeFileSync(piPath, `#!/usr/bin/env node\n${boot}`);
    fs.chmodSync(piPath, 0o755);
  }

  const posted = [];
  const uiRequests = [];
  const deps = {
    cwd: dir,
    bridgePath: path.join(dir, "bridge.ts"),
    post: (m) => posted.push(m),
    log: () => {},
    diff: {
      snapshot: async () => {},
      originalFor: () => null,
      pathFor: () => undefined,
      setProposed: () => {},
      dropProposed: () => {},
      hasProposed: () => false,
      hasSnapshot: () => true,
      restore: async () => true,
      versionsFor: () => [],
      openReview: async () => {},
      closeReview: async () => {},
      addChanged: () => {},
      resetRun: () => {},
      changedRelPaths: () => ["a.txt"],
    },
    // Mimic the Permissions wiring (host/permissions.ts posts the card; the
    // controller only forwards). Permissions itself is vscode glue, tested in IDE.
    onUiRequest: (r) => {
      uiRequests.push(r);
      if (r.method === "confirm") {
        posted.push({
          type: "permissionRequest",
          request: { id: r.id, title: r.title, message: r.message, timeoutMs: r.timeout },
        });
      }
    },
    getConfig: () => ({
      // 按平台生成的可执行入口（win32 是 pi.cmd，其它平台是可执行的 pi），
      // 具体原因见 harness() 顶部的注释。
      piPath,
      continueSession: false,
      autoAttachContext: true,
      autoCompaction: true,
      autoRetry: true,
      steeringMode: "one-at-a-time",
      autoRestart: false,
      autoTitle: false,
      ...cfg,
    }),
    onStateChange: () => {},
  };
  return { deps, posted, uiRequests, dir };
}

function waitFor(cond, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("controller: start → idle, stats and history posted", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  assert.equal(c.state, "idle");
  assert.equal(c.model, "Test Model");
  assert.ok(posted.some((m) => m.type === "stats" && m.tokens === 100));
  assert.ok(posted.some((m) => m.type === "reset"));
  await c.dispose();
});

test("controller: prompt flow reconstructs user/assistant messages and tool cards", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.send("hi", []);
  await waitFor(() => posted.some((m) => m.type === "runState" && m.running === false));

  const userStart = posted.find((m) => m.type === "messageStart" && m.message.role === "user");
  assert.ok(userStart, "user message echoed by pi");
  assert.equal(userStart.message.blocks[0].text, "hi");

  assert.ok(posted.some((m) => m.type === "delta"), "streaming deltas posted");
  assert.ok(posted.some((m) => m.type === "toolcallBlock"), "toolcall block posted");

  const end = posted.find((m) => m.type === "messageEnd" && m.message.role === "assistant");
  assert.equal(end.message.blocks[0].text, "Hello world !");
  assert.equal(end.message.blocks[1].kind, "toolcall");
  assert.equal(end.message.streaming, false);

  const ts = posted.find((m) => m.type === "toolStart");
  assert.equal(ts.tool.toolName, "bash");
  const te = posted.find((m) => m.type === "toolEnd");
  assert.equal(te.status, "done");
  assert.equal(te.exitCode, 0);
  assert.equal(te.output, "hi\n");

  assert.equal(c.state, "idle");
  assert.equal(c.messages.length, 2);
  await c.dispose();
});

test("controller: permission request surfaces and denial blocks the tool", async (t) => {
  const { deps, posted, uiRequests } = harness("ui");
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.send("hi", []);
  await waitFor(() => uiRequests.length > 0);

  const perm = posted.find((m) => m.type === "permissionRequest");
  assert.equal(perm.request.title, "Allow bash?");
  assert.equal(perm.request.message, "echo hi");

  c.respondUi(uiRequests[0].id, { confirmed: false });
  await waitFor(() => posted.some((m) => m.type === "toolEnd" && m.status === "error"));
  await waitFor(() => posted.some((m) => m.type === "runState" && m.running === false));
  await c.dispose();
});

test("controller: history rebuild skips system, restores tool results", async (t) => {
  const { deps, posted } = harness("history");
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();

  const reset = posted.find((m) => m.type === "reset");
  assert.equal(reset.messages.length, 3); // user + assistant + bashExecution bubble, system skipped
  assert.equal(reset.messages[1].blocks[0].kind, "thinking");
  assert.equal(reset.messages[1].blocks[1].text, "earlier answer");
  assert.equal(reset.messages[1].blocks[2].kind, "toolcall");
  assert.equal(reset.messages[2].blocks[0].text, "!echo past");
  assert.equal(reset.messages[2].blocks[1].kind, "toolcall");

  const sync = posted.find((m) => m.type === "toolsSync");
  assert.equal(sync.tools.length, 2);
  assert.equal(sync.tools[0].status, "done");
  assert.equal(sync.tools[0].output, "wrote a.txt");
  assert.equal(sync.tools[0].canDiff, true);
  assert.equal(sync.tools[1].output, "past\n");
  await c.dispose();
});

test("controller: new session clears UI state", async (t) => {
  const { deps, posted } = harness("history");
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  assert.ok(c.messages.length > 0);
  await c.newSession();
  assert.equal(c.messages.length, 0);
  const resets = posted.filter((m) => m.type === "reset");
  assert.equal(resets[resets.length - 1].messages.length, 0);
  await c.dispose();
});

test("controller: tree flattens message entries with depth, leaf and forkable", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.tree();
  const tree = posted.find((m) => m.type === "sessionTree");
  // only actionable branch points: the user prompt; assistant reply omitted
  assert.equal(tree.nodes.length, 1);
  assert.equal(tree.nodes[0].id, "e1");
  assert.equal(tree.nodes[0].depth, 0);
  assert.equal(tree.nodes[0].forkable, true);
  assert.equal(tree.nodes[0].active, true, "on active branch path");
});

test("controller: forkAt returns original text and reloads session", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  const text = await c.forkAt("e1");
  assert.equal(text, "first question");
  const resets = posted.filter((m) => m.type === "reset");
  assert.ok(resets.length >= 2, "reload posted reset");
});

test("controller: editResend navigates in-session and returns full prompt text", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  const text = await c.editResend("e1");
  assert.equal(text, "first question");
  assert.ok(posted.some((m) => m.type === "sessionTree"), "tree refreshed after rewind");
  assert.ok(posted.some((m) => m.type === "reset"), "history rebuilt");
});

test("controller: switchSession reloads history and state", async (t) => {
  const { deps, posted } = harness("history");
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  assert.equal(c.messages.length, 3);
  await c.switchSession("/tmp/other.jsonl");
  assert.ok(posted.some((m) => m.type === "reset"));
  assert.equal(c.state, "idle");
});

test("controller: auto-names unnamed session after first settled prompt", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.send("hi", []);
  await waitFor(() => posted.some((m) => m.type === "state" && m.sessionName === "hi"));
  assert.equal(c.sessionName, "hi");
});

test("controller: markdown export contains user and assistant sections", async (t) => {
  const { deps } = harness("history");
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  const md = await c.exportMarkdown();
  assert.ok(md.includes("## User"));
  assert.ok(md.includes("earlier question"));
  assert.ok(md.includes("## Assistant"));
  assert.ok(md.includes("earlier answer"));
  assert.ok(md.includes("tool result (write)"));
});

test("controller: models/thinking/commands refreshed at startup", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  const models = posted.filter((m) => m.type === "models").pop();
  assert.equal(models.models[0].id, "test-model");
  const thinking = posted.filter((m) => m.type === "thinkingLevels").pop();
  assert.deepEqual(thinking.levels, ["off", "high"]);
  const cmds = posted.find((m) => m.type === "commands");
  // 内置命令（/compact 等）排在最前，pi 提供的命令跟在后面
  assert.equal(cmds.commands[0].source, "builtin");
  assert.ok(cmds.commands.some((x) => x.name === "deploy"), "pi-provided command still listed");
});

test("controller: setModel updates state and refreshes thinking", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.setModel("test", "other-model");
  assert.equal(c.currentModelId, "other-model");
  const models = posted.filter((m) => m.type === "models").pop();
  assert.equal(models.currentId, "other-model");
});

test("controller: runBash streams deltas and finishes with exit code", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.runBash("echo hi");
  const start = posted.find((m) => m.type === "toolStart" && m.tool.toolCallId.startsWith("userbash-"));
  assert.ok(start, "user bash card");
  assert.equal(start.tool.args.command, "echo hi");
  const bubble = posted.find((m) => m.type === "messageStart" && m.message.role === "user" && m.message.blocks[0]?.text === "!echo hi");
  assert.ok(bubble, "synthetic !command bubble");
  assert.equal(bubble.message.blocks[1].kind, "toolcall");
  const end = posted.find((m) => m.type === "toolEnd" && m.toolCallId.startsWith("userbash-"));
  assert.equal(end.status, "done");
  assert.equal(end.exitCode, 0);
  assert.equal(end.output, "hi\n");
  assert.ok(posted.some((m) => m.type === "runState" && m.running === false));
});

test("controller: setFlags round-trips through get_state", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.setFlags({ autoCompaction: false, steeringMode: "all" });
  const flags = posted.filter((m) => m.type === "sessionFlags").pop();
  assert.equal(flags.autoCompaction, false);
  assert.equal(flags.steeringMode, "all");
});

test("controller: unexpected exit auto-restarts then gives up after crash loop", async (t) => {
  const { deps, posted } = harness("exit-early", { autoRestart: true });
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  // mock exits 30ms after each get_state。
  //
  // 崩溃 3 次后放弃 = 重启 **2** 次：第 3 次崩溃时 `crashTimestamps` 已经含本次，
  // `length < 3` 不成立，直接进 error。之前写成 `<= 3` 实际是 4 次崩溃才放弃，
  // 与 README 的「gives up after three crashes」对不上。
  await waitFor(() => c.state === "error", 20000);
  const restarts = posted.filter((m) => m.type === "system" && m.text.includes("Restarting pi"));
  assert.equal(restarts.length, 2);
  assert.ok(posted.some((m) => m.type === "state" && m.state === "error"));
});

test("controller: autoRestart disabled goes straight to error", async (t) => {
  const { deps, posted } = harness("exit-early", { autoRestart: false });
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await waitFor(() => c.state === "error", 8000);
  assert.equal(posted.filter((m) => m.type === "system" && m.text.includes("Restarting pi")).length, 0);
});

test("controller: autoTitle uses side process and names session", async (t) => {
  const { deps, posted } = harness("normal", { autoTitle: true });
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.send("hi", []);
  await waitFor(() => posted.some((m) => m.type === "state" && m.sessionName === "Mock title"), 15000);
  assert.equal(c.sessionName, "Mock title");
});

test("controller: retryLast resends last user prompt", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.send("first question", []);
  await waitFor(() => posted.some((m) => m.type === "runState" && m.running === false));
  await c.retryLast();
  await waitFor(() => posted.filter((m) => m.type === "messageStart" && m.message.role === "user").length === 2);
  const prompts = posted.filter((m) => m.type === "messageStart" && m.message.role === "user");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].message.blocks[0].text, "first question");
});

test("controller: context pressure posted above threshold", async (t) => {
  const { deps, posted } = harness("highctx");
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  const p = posted.find((m) => m.type === "contextPressure");
  assert.ok(p, "pressure posted");
  assert.equal(p.percent, 85);
});

test("controller: abort settles the run", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.abort();
  await waitFor(() => posted.some((m) => m.type === "runState" && m.running === false));
  assert.equal(c.state, "idle");
  await c.dispose();
});
// ---- 重启恢复：会话必须作为**启动参数**交给 pi ----
// 为什么这么测：以前恢复靠“启动后 switch_session”，pi 会先开出一个空白会话，
// 切换失败就停在空白页。现在必须一启动就带上 --session <文件>。

const baseConfig = {
  piPath: "",
  continueSession: false,
  autoAttachContext: true,
  autoCompaction: true,
  autoRetry: true,
  steeringMode: "one-at-a-time",
  autoRestart: true,
  autoTitle: true,
};

test("launch args: restore session uses --session, not --continue", () => {
  const args = buildLaunchArgs({ ...baseConfig, sessionPath: "/s/A.jsonl" }, "/bridge.ts");
  assert.deepEqual(args.slice(0, 4), ["--mode", "rpc", "--session", "/s/A.jsonl"]);
  assert.ok(!args.includes("--continue"), "sessionPath and --continue are mutually exclusive");
  assert.deepEqual(args.slice(4), ["-e", "/bridge.ts"]);
});

test("launch args: --session wins even if continueSession is set", () => {
  const args = buildLaunchArgs({ ...baseConfig, continueSession: true, sessionPath: "/s/B.jsonl" }, "/bridge.ts");
  assert.ok(args.includes("--session"));
  assert.ok(!args.includes("--continue"));
});

test("launch args: plain resume and fresh sessions", () => {
  const cont = buildLaunchArgs({ ...baseConfig, continueSession: true }, "/bridge.ts");
  assert.deepEqual(cont, ["--mode", "rpc", "--continue", "-e", "/bridge.ts"]);
  const fresh = buildLaunchArgs(baseConfig, "/bridge.ts");
  assert.deepEqual(fresh, ["--mode", "rpc", "-e", "/bridge.ts"]);
});

test("controller: refreshCommands merges builtin commands ahead of pi commands", async (t) => {
  const { deps, posted } = harness();
  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  await c.refreshCommands();
  await waitFor(() => posted.some((m) => m.type === "commands"));

  const msg = posted.filter((m) => m.type === "commands").pop();
  const names = msg.commands.map((x) => x.name);
  assert.ok(names.includes("compact"), "builtin /compact listed");
  assert.ok(names.includes("export"), "builtin /export listed");
  assert.ok(names.includes("deploy"), "pi-provided command still listed");
  // 内置在前
  assert.equal(msg.commands[0].source, "builtin");
  // 内置命令不重复
  assert.equal(names.filter((n) => n === "compact").length, 1);
});

test("removeQueued: deletes one entry and re-queues the rest with its original kind", async () => {
  // pi 的 RPC 只有 `clear_queue`（全清），没有单条删除。用户排了三条消息、
  // 只想撤掉中间那条时，只能全清再重打 —— 所以 removeQueued 走：
  //   clear_queue 取回全部 → 丢掉目标 → 剩下的按原顺序、原 kind 重新 prompt 入队。
  //
  // 这里用 `Object.create(Controller.prototype)` 绕过构造函数（不 spawn 子进程），
  // 只把该方法依赖的字段摆上：client / running / queuedMedia / deps。
  const calls = [];
  const posts = [];
  const c = Object.create(Controller.prototype);
  c.client = {
    alive: true,
    request: async (command, args) => {
      calls.push({ command, args });
      if (command === "clear_queue") {
        // 模拟队列：两条 steer、一条 follow-up
        return { steering: ["first", "second", "third"], followUp: ["later"] };
      }
      return {};
    },
  };
  c.running = true;
  c.queuedMedia = { steer: [], followUp: [] };
  c.deps = { post: (m) => posts.push(m), log: () => {} };

  // 删掉 steer 队列里下标 1 的 "second"
  await c.removeQueued("steer", 1);

  assert.equal(calls[0].command, "clear_queue", "先全清拿到当前队列");
  const requeued = calls.slice(1);
  assert.deepEqual(
    requeued.map((r) => r.args.message),
    ["first", "third", "later"],
    "剩下的按原顺序重发：steer 在前，followUp 在后",
  );
  assert.deepEqual(
    requeued.map((r) => r.args.streamingBehavior),
    ["steer", "steer", "followUp"],
    "kind 必须保留，否则重新入队的位置就变了",
  );
  assert.ok(
    requeued.every((r) => r.command === "prompt"),
    "重发用的是 prompt + streamingBehavior（运行中的入队语义）",
  );
  assert.equal(posts.length, 0, "顺利时不打扰用户");
});

test("removeQueued: does nothing when pi is idle", async () => {
  // 空闲时没有队列；此时再发 prompt 会变成一条**新消息**，绝不能重发。
  const calls = [];
  const c = Object.create(Controller.prototype);
  c.client = { alive: true, request: async (command) => (calls.push(command), {}) };
  c.running = false;
  c.queuedMedia = { steer: [], followUp: [] };
  c.deps = { post: () => {}, log: () => {} };
  await c.removeQueued("steer", 0);
  assert.deepEqual(calls, [], "空闲状态下直接返回，一个请求都不发");
});

test("removeQueued: re-queues images that were attached to a queued message", async () => {
  // pi 的 queue_update / clear_queue 只回传**文本**，图片在 RPC 层看不见。
  // 不把发送时记下的图片补回去，用户粘的图会在「删一条」之后消失。
  const calls = [];
  const img = { data: "AAAA", mimeType: "image/png" };
  const c = Object.create(Controller.prototype);
  c.client = {
    alive: true,
    request: async (command, args) => {
      calls.push({ command, args });
      if (command === "clear_queue") return { steering: ["with pic", "plain"], followUp: [] };
      return {};
    },
  };
  c.running = true;
  c.queuedMedia = { steer: [[img], []], followUp: [] };
  c.deps = { post: () => {}, log: () => {} };

  await c.removeQueued("steer", 1); // 删掉 "plain"，留下 "with pic"

  const requeued = calls.slice(1);
  assert.equal(requeued.length, 1);
  assert.equal(requeued[0].args.message, "with pic");
  assert.deepEqual(requeued[0].args.images, [{ type: "image", data: "AAAA", mimeType: "image/png" }]);
  // 重新入队只剩 "with pic"，它那张图必须跟着回去；被删掉那条本来就没图
  assert.deepEqual(c.queuedMedia, { steer: [[img]], followUp: [] }, "留下的那条图片要跟着重发，删掉那条不留痕");
});

test("buildQueued: image-only messages keep their own pictures (no cross-talk)", async () => {
  // 「只粘一张图、没打字」的排队消息文本是空串。多条空串之间无法用文本区分，
  // 所以图片必须按**顺序**对齐 —— 按文本匹配会让它们互相串图。
  const a = { data: "AAAA", mimeType: "image/png" };
  const b = { data: "BBBB", mimeType: "image/png" };
  const c = Object.create(Controller.prototype);
  // 三条排队消息：第一条带图 A、第二条纯文字、第三条带图 B
  c.queuedMedia = { steer: [[a], [], [b]], followUp: [] };

  const entries = c.buildQueued(["", "hello", ""], "steer");
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0].images, [a], "第一条（只有图）应对上 A");
  assert.deepEqual(entries[1].images, [], "纯文字那条不带图");
  assert.deepEqual(entries[2].images, [b], "第三条（只有图）应对上 B，不能拿到 A");
  // 文本原样保留，空白由视图层决定怎么渲染
  assert.deepEqual(entries.map((e) => e.text), ["", "hello", ""], "文本要原样传下去");
});

test("buildQueued: consuming from the head keeps the tail aligned", async () => {
  // 队列是 FIFO，pi 消费队头。消掉两条之后，剩下两条应仍然对上自己的图片。
  const a = { data: "AAAA", mimeType: "image/png" };
  const b = { data: "BBBB", mimeType: "image/png" };
  const c = Object.create(Controller.prototype);
  c.queuedMedia = { steer: [[a], [], [b]], followUp: [] };

  // pi 消费掉前两条，只剩最后一条
  const entries = c.buildQueued([""], "steer");
  assert.deepEqual(entries[0].images, [b], "剩下的那条应拿到尾部的 B");
  // 记录也被裁短，不会无限长
  assert.equal(c.queuedMedia.steer.length, 1, "media 应裁到与队列同样长");
});

// ------------------------------------------------ 无工作区时的目录回退 ----

test("resolveStartCwd: a workspace folder always wins over lastCwd", async () => {
  const { resolveStartCwd } = await import("./build/rpc.cjs");
  const folder = { uri: { fsPath: "/proj/a" } };
  assert.equal(resolveStartCwd([folder], "/proj/old", () => true), "/proj/a");
  // 有工作区时即使 lastCwd 还在也不该用它
  assert.equal(resolveStartCwd([folder, { uri: { fsPath: "/proj/b" } }], undefined, () => true), "/proj/a");
});

test("resolveStartCwd: with no workspace it falls back to lastCwd", async () => {
  // 这个回退是「空窗口也能继续用」的关键。
  //
  // 用户实测的 bug：空窗口启动时 buildFor 有这层兜底（建好了会话、能对话），
  // 关掉面板后 tab 被销毁，再点插件走 onTabAction —— 那里**只看 workspaceFolders**，
  // 于是空 → 弹「open a workspace folder first」。表现是「第一次能开，第二次才报错」。
  const { resolveStartCwd } = await import("./build/rpc.cjs");
  assert.equal(resolveStartCwd(undefined, "/proj/old", () => true), "/proj/old");
  assert.equal(resolveStartCwd([], "/proj/old", () => true), "/proj/old");
});

test("resolveStartCwd: a stale lastCwd is ignored", async () => {
  // 目录被删掉之后不能硬用它建会话（pi 会在一个不存在的 cwd 里启动）
  const { resolveStartCwd } = await import("./build/rpc.cjs");
  assert.equal(resolveStartCwd(undefined, "/gone", () => false), undefined);
  assert.equal(resolveStartCwd(undefined, undefined, () => true), undefined);
  assert.equal(resolveStartCwd([], undefined, () => true), undefined);
});


// ------------------------------------------- 改动文件列表的路径规范化 ----

test("resolvePathKey: windows treats e:/foo and E_BSLASH_foo as one file", async () => {
  // 用户实测：「点文件修改列表里的文件，还是打开文件，不是 diff」。
  //
  // pi 的工具参数经常是 `e:/std/proj/src/a.ts`（小写盘符 + 正斜杠），
  // 而列表回传的是相对路径、解析成 `E:\std\proj\src\a.ts`（大写 + 反斜杠）。
  // 旧实现 `isAbsolute(raw) ? raw : path.resolve(...)` 对绝对路径原样返回，
  // 于是 Map key 的字符串形态不一致 → 查不到快照 → 退回「直接打开文件」。
  const { resolvePathKey } = await import("./build/rpc.cjs");
  const BS = String.fromCharCode(92); // 反斜杠：本文件的写入链路会吃掉转义，只能构造
  const cwd = `E:${BS}std${BS}proj`;

  const slashAbs = resolvePathKey(cwd, "e:/std/proj/src/a.ts", "win32");
  const bslashAbs = resolvePathKey(cwd, `E:${BS}std${BS}proj${BS}src${BS}a.ts`, "win32");
  const slashRel = resolvePathKey(cwd, "src/a.ts", "win32");
  const bslashRel = resolvePathKey(cwd, `src${BS}a.ts`, "win32");

  assert.equal(slashAbs.key, bslashAbs.key, "正斜杠 / 小写盘符 与 反斜杠 / 大写盘符 必须同 key");
  assert.equal(bslashAbs.key, slashRel.key, "相对路径解析后要与绝对路径同 key");
  assert.equal(slashRel.key, bslashRel.key, "相对路径的正反斜杠也要归一");

  // absPath 归一到反斜杠，供 vscode.Uri.file 使用。
  // 盘符的大小写保留调用方传进来的那一个（Windows 文件系统不敏感，不必强改）。
  assert.equal(slashAbs.absPath.toLowerCase(), `e:${BS}std${BS}proj${BS}src${BS}a.ts`);
  assert.equal(slashRel.absPath, `E:${BS}std${BS}proj${BS}src${BS}a.ts`);
});

test("resolvePathKey: POSIX keeps case sensitivity", async () => {
  // Linux/macOS 上 A.ts 和 a.ts 是两个不同的文件，不能小写化。
  //
  // 注意：这个测试在 Windows 上跑时，`path.resolve` 仍然是 win32 实现，
  // 所以路径形态带盘符 —— 我们要验证的只是「platform !== win32 时不做 toLowerCase」。
  const { resolvePathKey } = await import("./build/rpc.cjs");
  const BS = String.fromCharCode(92);
  const upper = resolvePathKey(`C:${BS}proj`, `C:${BS}proj${BS}A.ts`, "linux");
  const lower = resolvePathKey(`C:${BS}proj`, `C:${BS}proj${BS}a.ts`, "linux");
  assert.notEqual(upper.key, lower.key, "POSIX 必须区分大小写");
  assert.ok(upper.key.endsWith("A.ts"), "key 应保留原始大小写");
});

test("resolvePathKey: collapses dot segments", async () => {
  const { resolvePathKey } = await import("./build/rpc.cjs");
  const BS = String.fromCharCode(92);
  const a = resolvePathKey(`E:${BS}proj`, "./src/../src/a.ts", "win32");
  assert.equal(a.absPath, `E:${BS}proj${BS}src${BS}a.ts`);
});

// --------------------------------------------------- 会话树：回退语义 ----

test("controller: rewind pins the leaf so the tree marks the rewound turn as current", async (t) => {
  // 用户实测 bug：「go here 到第一轮，再打开 session tree，显示我在最新一轮，
  // 有时候还不把第一轮显示到最新」。
  //
  // 根因不在视图层：pi 的 navigateTree(= sessionManager.branch(id)) **只移动 leaf 指针、
  // 不写任何 entry**，而会话文件是 append-only 的 —— 文件末尾还是被放弃分支的末端。
  // 宿主原来「只看文件最后一条」推 leaf，于是重新拉树时 current 必然停在旧分支。
  //
  // 这个用例走的是**真实路径**（读会话文件，而不是 get_entries RPC 兜底）。
  const { deps, posted, dir } = harness();
  const sessionFile = path.join(dir, "sess.jsonl");
  const line = (id, parentId, role, text) =>
    JSON.stringify({ id, parentId, type: "message", message: { role, content: [{ type: "text", text }] } });
  fs.writeFileSync(
    sessionFile,
    [
      line("u1", null, "user", "first question"),
      line("a1", "u1", "assistant", "first answer"),
      line("u2", "a1", "user", "second question"),
      line("a2", "u2", "assistant", "second answer"),
    ].join("\n") + "\n",
  );
  process.env.PI_MOCK_SESSION_FILE = sessionFile;
  t.after(() => {
    delete process.env.PI_MOCK_SESSION_FILE;
  });

  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();
  assert.equal(c.sessionFile, sessionFile, "应当走「直接读会话文件」这条路，而不是 RPC 兜底");

  const lastTree = () => posted.filter((m) => m.type === "sessionTree").pop();

  await c.tree();
  let tree = lastTree();
  assert.equal(tree.leafId, "a2", "回退前：文件末尾就是当前叶子");
  assert.equal(tree.nodes.find((n) => n.id === "u2").isLeaf, true);

  // 树里点「go here」回到第一轮（提问 + 它的回答）
  await c.rewindTo("u1", "a1");
  tree = lastTree();
  assert.equal(tree.leafId, "a1", "回退后 current 必须落在回退点，而不是旧分支末尾");
  assert.equal(tree.nodes.find((n) => n.id === "u1").isLeaf, true, "第一轮成为当前叶子");
  assert.equal(tree.nodes.find((n) => n.id === "u2").isLeaf, false, "旧分支的最后一轮不再是 current");
  assert.equal(tree.nodes.find((n) => n.id === "u1").active, true, "回退点仍在 active 链上");
  assert.equal(tree.nodes.find((n) => n.id === "u2").active, false, "被放弃的分支要淡化（不在 active 链上）");

  // 用户必须被告知「这一步真的分叉了」——不然他看到旁支变灰只会以为树算错了
  assert.ok(
    posted.some((m) => m.type === "system" && /separate branch/.test(m.text ?? "")),
    "rewind 之后要解释分叉语义",
  );

  /**
   * 也必须说明「文件不跟着回退」。
   *
   * pi 的 `sessionManager.branch(id)` 只有一行 `this.leafId = id` ——
   * 移动会话指针，不碰磁盘。不说清楚的话，「Rewound」会被理解成
   * 「工作区也回去了」，然后用户对着与对话不一致的代码继续提问。
   */
  assert.ok(
    posted.some((m) => m.type === "system" && /NOT rolled back/.test(m.text ?? "")),
    "rewind 之后必须说明文件不会跟着回退",
  );
  // 并且要指出该去哪儿处理
  assert.ok(
    posted.some((m) => m.type === "system" && /changes panel/.test(m.text ?? "")),
    "要告诉用户去哪儿撤销文件改动",
  );

  // 再开一次树（界面上的「打开面板」会重新 requestTree）——结果必须稳定，不能又跳回最新一轮
  await c.tree();
  tree = lastTree();
  assert.equal(tree.leafId, "a1", "重复拉树不应把 current 跳回旧分支");

  // 从回退点继续对话 → pi append 新条目 → 钉住值自动失效，叶子回到文件末尾
  fs.appendFileSync(
    sessionFile,
    [line("u3", "a1", "user", "third question"), line("a3", "u3", "assistant", "third answer")].join("\n") + "\n",
  );
  await c.tree();
  tree = lastTree();
  assert.equal(tree.leafId, "a3", "会话长过了：钉住值作废，叶子回到文件末尾");
  assert.equal(tree.nodes.find((n) => n.id === "u3").isLeaf, true, "新分支才是 current");
  assert.equal(tree.nodes.find((n) => n.id === "u1").isLeaf, false);
});

test("controller: rewind with summarize keeps 'current' on the rewound turn (branch_summary must not steal it)", async (t) => {
  // 「回退时顺带总结被放弃的分支」是**显式选项**（树面板勾选框）。
  //
  // 开启后 pi 的真实副作用：在共同祖先下面 append 一个 `branch_summary` 条目，
  // 并把 leaf 指向那个摘要节点。如果不处理，树里所有节点的 turnEndId 都等不到它
  // → `isLeaf` 全 false → current 徽标直接消失。
  //
  // 宿主靠 `leafPin`（记的是用户点的 target）把 current 钉住；同时摘要节点本身
  // 不进树（`buildSessionTreeFromEntries` 只输出提问）。这里用 mock 复刻这个副作用。
  const { deps, posted, dir } = harness();
  const sessionFile = path.join(dir, "sess-summarize.jsonl");
  const line = (id, parentId, role, text) =>
    JSON.stringify({ id, parentId, type: "message", message: { role, content: [{ type: "text", text }] } });
  fs.writeFileSync(
    sessionFile,
    [
      line("u1", null, "user", "first question"),
      line("a1", "u1", "assistant", "first answer"),
      line("u2", "a1", "user", "second question"),
      line("a2", "u2", "assistant", "second answer"),
    ].join("\n") + "\n",
  );
  process.env.PI_MOCK_SESSION_FILE = sessionFile;
  t.after(() => {
    delete process.env.PI_MOCK_SESSION_FILE;
  });

  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();

  await c.rewindTo("u1", "a1", true);

  // mock 只在收到 `--summarize` 时才写摘要条目：先确认开关真的传下去了
  const tail = fs.readFileSync(sessionFile, "utf8").trim().split("\n").pop();
  assert.match(tail, /"type":"branch_summary"/, "开启开关后 pi 会 append branch_summary 条目");
  assert.match(tail, /"id":"bs-summary"/);

  const tree = posted.filter((m) => m.type === "sessionTree").pop();
  assert.equal(tree.leafId, "a1", "current 仍然钉在用户点的位置，而不是摘要节点");
  assert.equal(tree.nodes.find((n) => n.id === "u1").isLeaf, true);
  assert.ok(
    tree.nodes.every((n) => n.role === "user"),
    "branch_summary 这类结构节点不能出现在树里（否则缩进会被逐层推深）",
  );
  assert.ok(
    posted.some((m) => m.type === "system" && /summarized the branch you left/.test(m.text ?? "")),
    "开启摘要后提示要说明摘要已进入当前分支的上下文",
  );

  // 关掉开关（默认）时不能出现摘要条目
  fs.appendFileSync(sessionFile, line("u3", "a1", "user", "third question") + "\n");
  await c.rewindTo("u1", "a1");
  const tail2 = fs.readFileSync(sessionFile, "utf8").trim().split("\n").pop();
  assert.ok(!/"type":"branch_summary"/.test(tail2), "默认（不开摘要）不写任何摘要条目");
});

test("controller: edit+resend pins the PARENT as current, like pi does", async (t) => {
  /**
   * 用户实测反馈：「点某条提问的 edit+resend，对话历史停在它之前、输入框是它的
   * 文本，但 session tree 显示它是当前节点 —— 它不是还没执行吗？」
   *
   * 根因不是回退目标错了，而是**钉 leaf 钉错了**。pi 的 navigateTree 内部有：
   *
   *     resolveTreeNavigationTarget(entry):
   *       user message → { newLeafId: entry.parentId, editorText: 该消息文本 }
   *       其他          → { newLeafId: entry.id }
   *
   * 也就是「编辑一条提问」= 回到它**之前**（重新发送会成为同级分支）。
   * 我们之前直接 `pinLeaf(target)`，把 user message 的 id 当成 leaf 钉住了，
   * 于是 current 标在一条尚未执行（也不会被执行）的提问上。
   */
  const { deps, posted, dir } = harness();
  const sessionFile = path.join(dir, "edit-resend.jsonl");
  const line = (id, parentId, role, text) =>
    JSON.stringify({ id, parentId, type: "message", message: { role, content: [{ type: "text", text }] } });
  fs.writeFileSync(
    sessionFile,
    [
      line("u1", null, "user", "first question"),
      line("a1", "u1", "assistant", "first answer"),
      line("u2", "a1", "user", "second question"),
      line("a2", "u2", "assistant", "second answer"),
    ].join("\n") + "\n",
  );
  process.env.PI_MOCK_SESSION_FILE = sessionFile;
  t.after(() => {
    delete process.env.PI_MOCK_SESSION_FILE;
  });

  const c = new Controller(deps);
  t.after(() => c.dispose());
  await c.start();

  const lastTree = () => posted.filter((m) => m.type === "sessionTree").pop();

  await c.tree();
  assert.equal(lastTree().nodes.find((n) => n.id === "u2").isLeaf, true, "回退前 current 在第二轮");

  // 编辑第二条提问
  const text = await c.editResend("u2");
  assert.equal(text, "second question", "输入框拿到的仍是这条提问的原文");

  const tree = lastTree();
  assert.equal(tree.nodes.find((n) => n.id === "u2").isLeaf, false, "被编辑的提问不能标成 current —— 它还没执行");
  assert.equal(tree.nodes.find((n) => n.id === "u1").isLeaf, true, "current 应落在上一条提问（pi 把 leaf 移到了它的 parent）");
  assert.equal(tree.leafId, "a1", "leaf 是上一条提问所在回合的末尾");
});

test("controller: first-token timing is logged, and changes nothing else", async (t) => {
  /**
   * 用户反馈「发消息后 pi is working 要转很久，工具跑完也一样」。
   * 这条链路有两段完全不同的耗时（pi 的 preflight / 模型的首 token 延迟），
   * 肉眼分不出来 —— 所以先加**只记录**的采样点，拿到数字再决定改哪里。
   *
   * 这个用例只验证：日志出现一次、格式对、并且不影响任何状态。
   */
  const logs = [];
  const { deps, posted } = harness();
  const depsWithLog = { ...deps, log: (s) => logs.push(s) };
  const c = new Controller(depsWithLog);
  t.after(() => c.dispose());
  await c.start();

  await c.send("hi", []);
  await waitFor(() => posted.some((m) => m.type === "messageEnd"));
  await new Promise((r) => setTimeout(r, 120));

  const line = logs.find((l) => l.includes("[timing]"));
  assert.ok(line, `应当打印一行 [timing]，实际日志：${logs.slice(-4).join(" | ")}`);
  assert.match(line, /prompt→ack \d+ms/, "要包含 RPC 往返");
  assert.match(line, /preflight \d+ms/, "要包含 pi preflight 段");
  assert.match(line, /first token \d+ms/, "要包含模型首 token 段");

  // 只记录，不改行为：状态仍然正常回落
  await waitFor(() => posted.filter((m) => m.type === "runState").pop()?.running === false);
  assert.ok(true, "运行状态照常结束");
});

test("controller: restart reloads the SAME session, not a fresh one", async (t) => {
  /**
   * 用户报的 bug：「点了 show conversation only 后，再点 restart pi process，
   * 不是刷新当前的 session 而是新的 session」。
   *
   * 和「只看对话」无关 —— 那只是 webview 的局部状态。真正的成因在 `start()`：
   * 它用 `deps.getConfig().sessionPath` 拼 `--session`，而那个值是 **createTab
   * 时的闭包参数**；新建 tab 时它是 `undefined`，于是「新建 → 聊几轮 → Restart」
   * 起的是空白会话。
   *
   * 这里直接看子进程收到的 argv —— 只有它能证明 pi 到底加载了哪个会话。
   */
  const { deps, dir } = harness();
  const sessionFile = path.join(dir, "live.jsonl");
  const argvFile = path.join(dir, "argv.json");
  const line = (id, parentId, role, text) =>
    JSON.stringify({ id, parentId, type: "message", message: { role, content: [{ type: "text", text }] } });
  fs.writeFileSync(sessionFile, [line("u1", null, "user", "hello"), line("a1", "u1", "assistant", "hi")].join("\n") + "\n");

  process.env.PI_MOCK_SESSION_FILE = sessionFile;
  process.env.PI_MOCK_ARGV_FILE = argvFile;
  t.after(() => {
    delete process.env.PI_MOCK_SESSION_FILE;
    delete process.env.PI_MOCK_ARGV_FILE;
  });

  const c = new Controller(deps);
  t.after(() => c.dispose());

  // 模拟「新建会话」：config 里没有 sessionPath，pi 启动后自己报一个会话文件
  await c.start();
  assert.equal(c.sessionFile, sessionFile, "pi 通过 get_state 报了会话文件");

  const readArgv = () => {
    try {
      return JSON.parse(fs.readFileSync(argvFile, "utf8"));
    } catch {
      return [];
    }
  };
  assert.ok(!readArgv().includes("--session"), "首次启动是全新会话，不带 --session");

  // 点 Restart
  await c.restart();

  const argv = readArgv();
  /**
   * 先确认这份 argv 是**会话进程**写的。
   *
   * `checkAuth()` 在每次 start 之后都会 spawn `pi auth check …`，那个子进程
   * 也继承了 PI_MOCK_ARGV_FILE —— 早期版本因此把会话进程写的内容覆写掉，
   * 断言读到的是 `auth check --provider …`，在 macOS 上稳定翻车
   * （Windows/ubuntu 只是时序凑巧躲过）。mock 现在靠 `--mode` 只记录会话进程，
   * 这里加断言防止以后又退回去。
   */
  assert.ok(argv.includes("--mode"), `这份 argv 必须来自会话进程，实际：${argv.join(" ")}`);
  assert.ok(argv.includes("--session"), `重启必须显式加载会话文件，实际参数：${argv.join(" ")}`);
  assert.equal(argv[argv.indexOf("--session") + 1], sessionFile, "加载的就该是刚在用的那个会话");
  assert.ok(!argv.includes("--continue"), "有 --session 时不要再用 --continue");
});
