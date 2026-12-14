/**
 * webview 的 jsdom 回归测试。
 *
 * 做法：把 dist 产物丢进 jsdom，模拟宿主消息，然后对 DOM 断言。覆盖两层约束：
 *   - 同一个 `HostMessage` → 期望的 class 结构与文案（视图层的契约）；
 *   - 共享 reducer / 搜索 / 滚动规则由 `shared.test.mjs` 单独覆盖。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const { JSDOM, VirtualConsole } = await import(pathToFileURL(path.join(root, "node_modules", "jsdom", "lib", "api.js")).href);

function mountVue() {
  const bundle = fs.readFileSync(path.join(root, "dist", "webview.js"), "utf8");

  /**
   * jsdom 默认把「事件监听器里抛出的异常」当 `console.error` 打一行就完事 ——
   * **不会让测试失败**。这里踩过一次真实事故：
   * 有一条测试的 `messageEnd` 消息格式写错了（缺 `message` 字段，协议要求
   * `{ type: "messageEnd"; message: UIMessage }`），reducer 在 `msg.message.id`
   * 上抛 TypeError → 状态根本没更新 → 但测试依然全绿。
   *
   * 现在用自定义 VirtualConsole 收集 jsdomError，并在 `send()` 返回后立刻抛出，
   * 让「静默崩溃」变成「测试失败」。这条守卫对所有 jsdom 测试生效。
   */
  const jsdomErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (err) => jsdomErrors.push(err));

  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="root"></div></body></html>`, {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    url: "https://localhost/",
    virtualConsole,
  });
  const posted = [];
  dom.window.acquireVsCodeApi = () => ({
    /**
     * 用 structuredClone 模拟 VSCode 的真实 postMessage：
     * 它通过结构化克隆传输，**Proxy / 函数等不可克隆对象会抛 DataCloneError**。
     * 这正是 Vue 响应式数组直接发送时“消息静默丢失”的原因，这里让它变成测试失败。
     */
    postMessage: (m) => {
      structuredClone(m);
      posted.push(m);
    },
    getState: () => undefined,
    setState: () => {},
  });
  dom.window.eval(bundle);
  const send = (m) => {
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: m }));
    // 事件监听器里的异常会被 jsdom 吞掉，这里重新抛出来让测试失败
    if (jsdomErrors.length) {
      const err = jsdomErrors.shift();
      throw err.cause ?? err.detail ?? err;
    }
  };
  const doc = () => dom.window.document;
  /**
   * 关掉这个 jsdom 窗口，并清掉它内部排队的定时器。
   *
   * 为什么需要：组件里有一个 250ms 的 `setInterval` 给「等模型 3s」这类
   * 状态计时。jsdom 的 `pretendToBeVisual` 让它用 Node 的定时器实现，
   * 组件没被卸载时这些定时器会**阻止测试进程退出** ——
   * 所有用例都通过，但进程挂到超时被杀（实测 120s+）。
   *
   * 组件的 `onUnmounted` 里自己会 clearInterval，但 jsdom 测试从不卸载根组件，
   * 所以由这里兜底。`dom.window.close()` 会一并清理它创建的定时器。
   */
  mountedWindows.push(dom.window);
  const dispose = () => {
    try {
      dom.window.close();
    } catch {
      /* 窗口可能已经被关掉了 */
    }
  };
  return { posted, send, dom, doc, dispose };
}

const tick = (ms = 70) => new Promise((r) => setTimeout(r, ms));

/**
 * 所有 mount 过的 jsdom 窗口。
 *
 * 调 `mountVue()` 的用例有 100 多条，逐条加 `t.after(dispose)` 既啰嗦又容易漏。
 * 这里统一登记，进程退出前一次性关掉 —— 主要是为了让组件里的计时器
 * （`setInterval` 用于「等模型 3s」）不再阻止 Node 退出。
 */
const mountedWindows = [];

/**
 * 所有测试跑完后统一关掉这些窗口。
 *
 * ⚠️ 不能用 `process.on("beforeExit")`：定时器让事件循环一直非空，
 * `beforeExit` 根本不会触发 —— 而清理又正是为了让定时器停下，形成死锁
 * （实测：109 条用例全通过，进程挂到 200 秒被超时杀掉）。
 * `node:test` 的顶层 `after` 在所有用例结束后一定执行，才是正确的时机。
 */
after(() => {
  for (const w of mountedWindows.splice(0)) {
    try {
      w.close();
    } catch {
      /* 已关闭 */
    }
  }
});


/**
 * 滚动动画的测试辅助：跳转改成自己驱动 `scrollTop` 之后（见 `animateScrollTo`），
 * 原来 mock `wrap.scrollTo` 的断言全部失效 —— 现在要等动画跑完再看最终位置。
 *
 * @param wrap `.messages` 元素
 * @param initial 初始 scrollTop
 * @returns `{ get, history }`：当前位置 / 每次赋值的记录
 */
function trackScroll(wrap, initial) {
  let top = initial;
  const history = [];
  Object.defineProperty(wrap, "scrollTop", {
    get: () => top,
    set: (v) => {
      top = v;
      history.push(v);
    },
    configurable: true,
  });
  /**
   * 顺带接管 `scrollTo`：跳转走的是**浏览器原生**平滑滚动（`behavior: "smooth"`），
   * 而 jsdom 里 `scrollTo` 是个空实现 —— 不接管的话 scrollTop 永远不动，
   * 测试会"看起来通过但其实什么都没验证"。
   */
  let lastBehavior;
  wrap.scrollTo = (opts) => {
    const t = typeof opts === "object" && opts !== null ? opts.top : opts;
    const y = typeof t === "object" ? t?.top : t;
    if (typeof opts === "object" && opts !== null) lastBehavior = opts.behavior;
    if (typeof y === "number") {
      top = y;
      history.push(y);
    }
  };
  const state = () => ({
    lastBehavior,
    history,
  });
  return { get: () => top, history, get lastBehavior() { return lastBehavior; }, state };
}


/**
 * 等滚动动画"停下来"而不是死等固定时长。
 *
 * `animateScrollTo` 的时长按距离计算（260~800ms），jsdom 的 rAF 又是 setTimeout 驱动的，
 * 固定 `tick(900)` 在不同机器上会不稳定 —— 这里每 60ms 采样一次，连续两次不动就算稳定。
 *
 * @param get 读取当前 scrollTop
 */
async function settledScroll(get, limitMs = 2000) {
  const t0 = Date.now();
  let last = get();
  let stable = 0;
  while (Date.now() - t0 < limitMs) {
    await tick(60);
    const now = get();
    if (Math.abs(now - last) < 1) {
      stable += 1;
      if (stable >= 2) return now;
    } else {
      stable = 0;
    }
    last = now;
  }
  return get();
}

test("vue: mounts, posts ready, reuses the shared CSS classes", async () => {
  const { posted, send, doc } = mountVue();
  await tick();

  assert.ok(doc().querySelector(".app"), "vue app mounted");
  assert.ok(posted.some((m) => m.type === "ready"), "ready posted to host");
  assert.ok(doc().querySelector(".messages-inner"), "messages-inner reused");
  assert.ok(doc().querySelector(".header-title"), "header rendered");
  // 迁移已完成：不应再出现“Vue UI (stage N)”这类开发期提示条。
  // 连接正常（idle）时整个 banner 都不应该渲染。
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  await tick();
  assert.equal(doc().querySelector(".banner"), null, "no migration banner when the connection is fine");
});

test("vue: renders a restored transcript (reset) with markdown and timeline rows", async () => {
  const { send, doc } = mountVue();
  await tick();

  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "reset",
    messages: [
      { id: "u1", role: "user", blocks: [{ kind: "text", text: "hello pi" }], timestamp: Date.now() },
      { id: "a1", role: "assistant", blocks: [{ kind: "text", text: "**hi** there" }], streaming: false, timestamp: Date.now() },
    ],
  });
  await tick();

  assert.equal(doc().querySelectorAll(".tl-row").length >= 2, true, "timeline rows rendered");
  assert.ok(doc().querySelector(".user-card"), "user bubble uses the shared class");
  assert.match(doc().querySelector(".user-text")?.textContent ?? "", /hello pi/);
  assert.match(doc().querySelector(".markdown")?.innerHTML ?? "", /<strong>hi<\/strong>/, "markdown rendered via v-html");
});

test("vue: streams assistant deltas and shows the caret", async () => {
  const { send, doc } = mountVue();
  await tick();

  send({ type: "messageStart", message: { id: "s1", role: "assistant", blocks: [], streaming: true } });
  send({ type: "delta", messageId: "s1", blockIndex: 0, kind: "text", delta: "partial" });
  await tick();

  assert.match(doc().querySelector(".markdown")?.textContent ?? "", /partial/, "streamed text visible");
  assert.ok(doc().querySelector(".cursor"), "streaming caret rendered");

  send({
    type: "messageEnd",
    message: { id: "s1", role: "assistant", blocks: [{ kind: "text", text: "partial done" }], streaming: false },
  });
  await tick();
  assert.ok(!doc().querySelector(".cursor"), "caret removed when the message settles");
});

test("vue: tool cards stay collapsed while running and collapse again when done", async () => {
  // 行为变更（用户要求）：工具卡**默认一律收起**，运行中也不自动展开 ——
  // 之前「运行的 bash 自动展开」会让长命令输出把消息区顶得乱跳；
  // 运行结束仍然自动收起（"输出结束就关掉"）。
  const { send, doc, dom } = mountVue();
  await tick();

  send({
    type: "messageStart",
    message: { id: "a2", role: "assistant", blocks: [{ kind: "toolcall", toolCallId: "t1", toolName: "bash", args: {} }], streaming: true },
  });
  send({ type: "toolStart", tool: { toolCallId: "t1", toolName: "bash", status: "running", args: { command: "ls -la" } } });
  await tick();

  const card = doc().querySelector(".tool-card");
  assert.ok(card, "tool card rendered");
  assert.match(card.textContent ?? "", /bash/, "tool name shown");
  assert.equal(doc().querySelector(".tool-body-wrap.open"), null, "running card is collapsed by default");

  // 用户手动点开标题行 → 运行时可以看到实时输出
  doc().querySelector(".tool-header").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".tool-body-wrap.open"), "clicking the header expands the card");

  // 运行结束：即使之前手动展开过也要收起（"输出结束就关掉"）
  send({ type: "toolEnd", toolCallId: "t1", status: "done", output: "a\nb", durationMs: 1200, exitCode: 0 });
  await tick();
  assert.equal(doc().querySelector(".tool-body-wrap.open"), null, "auto-collapses when finished");
  {
    const cls = doc().querySelector(".tool-card")?.getAttribute("class") ?? "";
    assert.ok(cls.split(/\s+/).includes("tool-done"), `status class applied (got "${cls}")`);
  }
});

test("vue: session switch (reset) is applied to the timeline", async () => {
  const { send, doc } = mountVue();
  await tick();

  send({ type: "reset", messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text: "first session" }] }] });
  await tick();
  assert.match(doc().querySelector(".user-text")?.textContent ?? "", /first session/);

  send({ type: "reset", messages: [{ id: "u2", role: "user", blocks: [{ kind: "text", text: "second session" }] }] });
  await tick();
  assert.match(doc().querySelector(".user-text")?.textContent ?? "", /second session/);
  assert.ok(!(doc().body.textContent ?? "").includes("first session"), "previous transcript replaced");
});
test("vue: tool card recovers command from the shell echo when args are missing", async () => {
  // 真实 bug：历史回放的 toolState 没有 args → 卡片头部空、展开只有 OUT。
  // pi 的 bash 输出首行是 `> <cmd>`，共享层的 toolCommand() 用它回退。
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "reset",
    messages: [{ id: "a1", role: "assistant", blocks: [{ kind: "toolcall", toolCallId: "t1", toolName: "bash", args: {} }] }],
  });
  send({
    type: "toolsSync",
    tools: [
      {
        toolCallId: "t1",
        toolName: "bash",
        status: "done",
        args: {},
        output: "> tsc --noEmit -p tsconfig.json\nall good\n",
        exitCode: 0,
      },
    ],
  });
  await tick();

  const header = doc().querySelector(".tool-header")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  assert.match(header, /Typecheck/, "summary derived from the echoed command");
  assert.equal(doc().querySelector(".tool-body-wrap.open"), null, "finished card starts collapsed");

  doc().querySelector(".tool-header")?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".io-in"), "expanded card now has an IN box");
  assert.match(doc().querySelector(".io-in .io-pre")?.textContent ?? "", /tsc --noEmit/);

  // Vue 的 `<pre>` 会保留模板里的缩进/换行 —— 回归保护：
  // OUT 框的文本必须与输出**逐字节相等**（不能多出开头空白或额外空行）。
  const out = doc().querySelector(".io-out .io-pre");
  // 期望值：与送入 toolEnd/toolsSync 的 output 完全一致（结尾也有换行）
  const expected = ["> tsc --noEmit -p tsconfig.json", "all good", ""].join("\n");
  assert.equal(out?.textContent, expected, "no template whitespace leaked into <pre>");
});

// ---- 阶段 2：输入框（composer）----

test("vue: composer sends text, clears itself, and emits sent", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  await tick();

  const ta = doc().querySelector("textarea.input");
  assert.ok(ta, "composer rendered");
  ta.value = "hello vue";
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const btn = [...doc().querySelectorAll("button")].find((b) => b.getAttribute("title") === "Send");
  assert.ok(btn, "send button present");
  btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  const sent = posted.find((m) => m.type === "send");
  assert.ok(sent, "send message posted");
  assert.equal(sent.text, "hello vue");
  assert.equal(sent.attachContext, true, "attach-context toggle forwarded");
  assert.equal(doc().querySelector("textarea.input")?.value, "", "input cleared after send");
});

test("vue: composer slash menu lists commands and Tab inserts one", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({ type: "commands", commands: [{ name: "compact" }, { name: "model" }] });
  await tick();

  const ta = doc().querySelector("textarea.input");
  ta.focus();
  ta.value = "/co";
  ta.setSelectionRange(3, 3);
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const items = [...doc().querySelectorAll(".mention-item")];
  assert.equal(items.length, 1, "only the matching command is listed");
  assert.match(items[0].textContent ?? "", /compact/);
  assert.ok(posted.some((m) => m.type === "requestCommands"), "commands requested from host");

  ta.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  await tick();
  assert.match(doc().querySelector("textarea.input")?.value ?? "", /^\/compact $/, "Tab completed the command");
});

test("vue: composer mention query is posted while typing @", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  await tick();

  const ta = doc().querySelector("textarea.input");
  ta.focus();
  ta.value = "look at @src/ho";
  ta.setSelectionRange(15, 15); // 光标必须在末尾，否则 caretText 少一个字
  
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const q = posted.filter((m) => m.type === "mentionQuery").pop();
  assert.ok(q, "mentionQuery posted");
  assert.equal(q.query, "src/ho");

  // 宿主回候选 → 菜单出现 → 点击插入
  send({ type: "mentions", query: "src/ho", files: ["src/host/controller.ts"] });
  await tick();
  const item = doc().querySelector(".mention-item");
  assert.ok(item, "mention menu shown");
  item.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.match(doc().querySelector("textarea.input")?.value ?? "", /@src\/host\/controller\.ts /, "the @ is preserved (pi needs the reference form)");
});

test("vue: running composer steers and can queue a follow-up", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "running", model: "M" });
  // 注意：`running` 由 runState 驱动（init 的 state 只设置连接状态）
  send({ type: "runState", running: true });
  await tick();

  assert.ok(doc().querySelector(".send-btn.stop"), "stop button visible while running");
  const ta = doc().querySelector("textarea.input");
  ta.value = "steer this";
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const followBtn = [...doc().querySelectorAll("button")].find((b) => b.textContent?.trim() === "follow-up");
  assert.ok(followBtn, "follow-up toggle present");
  followBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  ta.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await tick();
  const msg = posted.filter((m) => m.type === "send").pop();
  assert.equal(msg.behavior, "followUp", "Enter queues a follow-up when toggled");
});

test("vue: composer ignores Enter while an IME composition is active", async () => {
  // 中文输入法组字时 Enter = 上屏候选词，不能触发发送
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  await tick();

  const ta = doc().querySelector("textarea.input");
  ta.focus();
  ta.value = "你好";
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const composing = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true });
  Object.defineProperty(composing, "isComposing", { value: true });
  ta.dispatchEvent(composing);
  await tick();
  assert.equal(posted.filter((m) => m.type === "send").length, 0, "no send during composition");

  // 组字结束后 Enter 才发送
  ta.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await tick();
  const sends = posted.filter((m) => m.type === "send");
  assert.equal(sends.length, 1, "sends after composition ends");
  assert.equal(sends[0].text, "你好");
});

test("vue: completing a mention closes the menu (caret moves to the end)", async () => {
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  await tick();

  const ta = doc().querySelector("textarea.input");
  ta.focus();
  ta.value = "@src/ho";
  ta.setSelectionRange(7, 7);
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  send({ type: "mentions", query: "src/ho", files: ["src/host/x.ts"] });
  await tick();
  assert.ok(doc().querySelector(".mention-item"), "menu shown");

  doc().querySelector(".mention-item").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".mention-item"), null, "menu closed after completion");
});

test("vue: Esc dismisses the completion menu", async () => {
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({ type: "commands", commands: [{ name: "compact" }] });
  await tick();

  const ta = doc().querySelector("textarea.input");
  ta.focus();
  ta.value = "/c";
  ta.setSelectionRange(2, 2);
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".mention-item"), "menu shown");

  ta.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".mention-item"), null, "Esc hides the menu");
});

test("vue: sending with an image attachment posts clonable plain objects", async () => {
  // 回归保护：`images` 是 Vue 响应式数组（Proxy），直接 postMessage 会 DataCloneError，
  // 消息静默丢失（真实 bug：点发送毫无反应，宿主日志里连收都没收到）。
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  // 宿主推一张图片进输入框（走 attachImages 的 seq 通道）
  send({ type: "attachImages", images: [{ data: "AAAA", mimeType: "image/png" }] });
  await tick();
  assert.ok(doc().querySelector(".image-chip"), "image chip rendered");

  const ta = doc().querySelector("textarea.input");
  ta.value = "with image";
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const btn = [...doc().querySelectorAll("button")].find((b) => b.getAttribute("title") === "Send");
  btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  const sent = posted.find((m) => m.type === "send");
  assert.ok(sent, "send message delivered (no DataCloneError)");
  // 注意：对象来自 jsdom 的 realm，不能直接 deepEqual 与 Node 的字面量比原型
  assert.equal(sent.images.length, 1);
  assert.equal(sent.images[0].data, "AAAA");
  assert.equal(sent.images[0].mimeType, "image/png");
  // 纯对象：改成普通数组/对象后仍可克隆（这里再确认一次）
  assert.doesNotThrow(() => structuredClone(sent));
});

// ---- 阶段 3：权限卡 / 确认框 ----

test("vue: permission card shows numbered options and answers by digit key", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "permissionRequest",
    request: { id: "q1", title: "Review write: a.ts", message: "content", toolName: "write", reviewPath: "a.ts" },
  });
  await tick();

  const card = doc().querySelector(".permission.perm-dialog");
  assert.ok(card, "permission modal rendered");
  const opts = [...doc().querySelectorAll(".perm-option")];
  assert.equal(opts.length, 3, "allow / always / deny");
  assert.match(opts[0].textContent ?? "", /1.*Yes — Accept/);
  assert.match(opts[1].textContent ?? "", /2.*Always write \(this session\)/);
  assert.match(opts[2].textContent ?? "", /3.*No — Reject/);
  assert.match(doc().querySelector(".permission-review-hint")?.textContent ?? "", /a\.ts/, "review hint visible");
  // 详情默认展开：审批人第一眼就要看到要操作的内容
  assert.ok(doc().querySelector(".perm-detail"), "details expanded by default");
  assert.match(doc().querySelector(".perm-cmd")?.textContent ?? "", /content/);

  // 仍然可以手动收起（⌄ 按钮）
  doc().querySelector(".perm-toggle").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(!doc().querySelector(".perm-detail"), "details can be collapsed manually");
  doc().querySelector(".perm-toggle").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".perm-detail"), "and expanded again");

  // 数字键 1 = 允许
  dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "1", bubbles: true }));
  await tick();
  const answer = posted.find((m) => m.type === "permissionResponse");
  assert.ok(answer, "permissionResponse posted");
  assert.equal(answer.allowed, true);
});

test("vue: permission card Esc denies, and the note input sends a steer message", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({ type: "permissionRequest", request: { id: "q2", title: "Allow bash?", message: "ls" } });
  await tick();

  const note = doc().querySelector("input.perm-note");
  note.value = "use rg instead";
  note.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  note.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await tick();

  const deny = posted.find((m) => m.type === "permissionResponse");
  assert.ok(deny, "denied on submit");
  assert.equal(deny.allowed, false);
  const steer = posted.filter((m) => m.type === "send").pop();
  assert.ok(steer, "instruction forwarded to pi");
  assert.equal(steer.text, "use rg instead");
  assert.equal(steer.behavior, "steer");

  // 新请求（干净的一张）→ Esc 拒绝
  send({ type: "permissionRequest", request: { id: "q3", title: "Allow bash?", message: "ls" } });
  // 队列里 q2 仍在（测试没有驱动宿主移除），先手动清掉
  send({ type: "permissionResolved", id: "q2", outcome: "denied" });
  await tick();
  dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  const last = posted.filter((m) => m.type === "permissionResponse").pop();
  assert.equal(last.id, "q3");
  assert.equal(last.allowed, false, "Esc denies");
});

test("vue: permission card ignores digit keys while typing in the note field", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({ type: "permissionRequest", request: { id: "q4", title: "Allow bash?", message: "ls" } });
  await tick();

  const before = posted.filter((m) => m.type === "permissionResponse").length;
  const note = doc().querySelector("input.perm-note");
  note.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "1", bubbles: true }));
  await tick();
  assert.equal(
    posted.filter((m) => m.type === "permissionResponse").length,
    before,
    "typing 1 in the note field must not allow the request",
  );
});

test("vue: confirm card confirms with Enter and cancels on backdrop click", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "confirmRequest",
    id: "c1",
    title: "Enable full-auto?",
    message: "pi will run tools without asking.",
    danger: true,
    confirmLabel: "Enable full-auto",
  });
  await tick();

  assert.ok(doc().querySelector(".confirm-overlay"), "confirm overlay rendered");
  assert.ok(doc().querySelector(".confirm-danger"), "danger styling applied");
  assert.match(doc().querySelector(".perm-msg")?.textContent ?? "", /without asking/);

  dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await tick();
  const ok = posted.find((m) => m.type === "confirmResponse");
  assert.ok(ok, "confirmResponse posted");
  assert.equal(ok.id, "c1");
  assert.equal(ok.confirmed, true);

  // 第二张卡：点遮罩取消
  send({ type: "confirmRequest", id: "c2", title: "Delete session?", message: "gone", danger: true });
  await tick();
  doc().querySelector(".confirm-overlay").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  const cancel = posted.filter((m) => m.type === "confirmResponse").pop();
  assert.equal(cancel.id, "c2");
  assert.equal(cancel.confirmed, false, "backdrop click cancels");
});

// ---- 阶段 4：工具条 / 面板 / 历史 / 搜索 / 统计 ----

test("vue: toolbar panels are exclusive and close on backdrop/Esc", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({ type: "sessionFlags", autoCompaction: true, autoRetry: true, steeringMode: "one-at-a-time" });
  await tick();

  const click = (title) => {
    const btn = [...doc().querySelectorAll("[title]")].find((e) => e.getAttribute("title") === title);
    assert.ok(btn, `button "${title}" exists`);
    btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  };
  const treeText = () => doc().querySelector(".session-tree")?.textContent ?? "";

  click("Session tree / fork / export");
  await tick();
  assert.match(treeText(), /Session tree/);
  assert.ok(posted.some((m) => m.type === "requestTree"), "tree requested from host");
  assert.ok(doc().querySelector(".panel-backdrop"), "backdrop present");

  // 互斥：打开另一个面板会收起前一个
  click("Loaded pi tools & extensions");
  await tick();
  assert.match(treeText(), /pi tools/);
  assert.ok(!treeText().includes("Session tree"), "previous panel closed");

  // 点空白关闭
  doc().querySelector(".panel-backdrop").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".session-tree"), null, "closed by backdrop click");

  // flags 面板 + Esc 关闭
  click("Session flags (compaction / retry / steering)");
  await tick();
  assert.ok(doc().querySelector(".flags-panel"), "flags panel open");
  dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".flags-panel"), null, "closed by Esc");
});

test("vue: session history lists sessions, filters, and resumes", async () => {
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  const now = Date.now();
  send({
    type: "sessionList",
    sessions: [
      { path: "/s/a.jsonl", id: "a", name: "Fix layout", snippet: "fix layout", mtime: now, userMessages: 3 },
      { path: "/s/b.jsonl", id: "b", snippet: "write notes", mtime: now - 3600_000, userMessages: 1 },
    ],
    currentPath: "/s/a.jsonl",
  });
  await tick();

  assert.ok(doc().querySelector(".history-pop"), "history overlay rendered");
  assert.equal(doc().querySelectorAll(".history-row").length, 2, "two rows");
  assert.match(doc().querySelector(".history-row.selected")?.textContent ?? "", /Fix layout/);

  // 过滤
  const input = doc().querySelector(".history-input");
  input.value = "notes";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  assert.equal(doc().querySelectorAll(".history-row").length, 1, "filtered to one row");

  // 点行恢复会话 → 面板关闭
  doc().querySelector(".history-row").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  const sw = posted.find((m) => m.type === "switchSession");
  assert.ok(sw, "switchSession posted");
  assert.equal(sw.path, "/s/b.jsonl");
  assert.equal(doc().querySelector(".history-pop"), null, "history closed after resume");
});

test("vue: Ctrl+F search counts matches and jumps between them", async () => {
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "reset",
    messages: [
      { id: "u1", role: "user", blocks: [{ kind: "text", text: "alpha beta gamma" }] },
      { id: "a1", role: "assistant", blocks: [{ kind: "text", text: "beta again" }] },
    ],
  });
  await tick();

  dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".search-bar"), "search bar opened");

  const input = doc().querySelector(".search-bar .history-input");
  input.value = "beta";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  assert.match(doc().querySelector(".search-count")?.textContent ?? "", /1\/2/, "two matches, first selected");

  // 下一个命中
  doc().querySelector('[title="Next match"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.match(doc().querySelector(".search-count")?.textContent ?? "", /2\/2/);

  // 高亮 <mark> 出现在消息里
  assert.ok(doc().querySelector("mark"), "matches highlighted");
});

test("vue: footer stats popover and changed-files bar render", async () => {
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "Test Model" });
  send({
    type: "stats",
    tokens: 1234,
    cost: 0.0567,
    contextPercent: 42,
    contextTokens: 42_000,
    contextWindow: 100_000,
    breakdown: { input: 900, output: 100, cacheRead: 200, cacheWrite: 34 },
  });
  send({ type: "changedFiles", files: ["a.ts", "b.ts"] });
  await tick();

  assert.match(doc().querySelector(".footer")?.textContent ?? "", /1,234 tok · \$0\.0567/);
  assert.ok(doc().querySelector(".ctx-meter"), "context meter present");

  doc().querySelector(".ctx-meter").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.match(doc().querySelector(".stats-pop")?.textContent ?? "", /Session input/);

  // 变更条展开后能看到文件名
  doc().querySelector(".changed-toggle").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.deepEqual(
    [...doc().querySelectorAll(".changed-item")].map((b) => b.textContent?.trim()),
    ["a.ts", "b.ts"],
  );
});

test("vue: sent images can be reopened from the transcript", async () => {
  // pi 的会话数据里图片带 base64；宿主保留后，历史里的图片 chip 可以点开预览
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "reset",
    messages: [
      {
        id: "u1",
        role: "user",
        blocks: [
          { kind: "text", text: "what is this?" },
          { kind: "image", mimeType: "image/png", data: "QUJD" },
        ],
      },
    ],
  });
  await tick();

  const chip = doc().querySelector(".image-chip");
  assert.ok(chip, "image chip rendered");
  assert.ok(chip.className.includes("clickable"), "chip marked as clickable when data exists");
  const thumb = doc().querySelector(".image-chip-thumb");
  assert.ok(thumb, "thumbnail rendered");
  assert.equal(thumb.getAttribute("src"), "data:image/png;base64,QUJD");

  // 点开大图
  chip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".lightbox"), "lightbox opened");
  assert.match(doc().querySelector(".lightbox-img")?.getAttribute("src") ?? "", /^data:image\/png;base64,QUJD/);

  // Esc 关闭
  dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".lightbox"), null, "lightbox closed by Esc");
});

test("vue: image without data is not clickable (budget trimmed)", async () => {
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "reset",
    messages: [{ id: "u1", role: "user", blocks: [{ kind: "image", mimeType: "image/jpeg" }] }],
  });
  await tick();

  const chip = doc().querySelector(".image-chip");
  assert.ok(chip, "chip still rendered");
  assert.ok(!chip.className.includes("clickable"), "no data → not clickable");
  assert.equal(doc().querySelector(".image-chip-thumb"), null, "no thumbnail without data");
  assert.match(chip.textContent ?? "", /image\.jpg/);
  chip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".lightbox"), null, "clicking does nothing");
});

test("vue: session tree stays readable with long histories", async () => {
  // 长会话：缩进封顶、默认只显示最近 60 条、按钮 hover 才显示、只在当前叶子标 current
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });

  const nodes = Array.from({ length: 120 }, (_, i) => ({
    id: `n${i}`,
    depth: i, // 故意做极深的树，验证缩进封顶
    role: "user",
    text: `prompt ${i}`,
    isLeaf: i === 119,
    forkable: true,
    active: true, // 线性会话：全在 active 链上（正是噪音来源）
  }));
  send({ type: "sessionTree", nodes, leafId: "n119" });
  // 打开 tree 面板
  const btn = [...doc().querySelectorAll("[title]")].find((e) => e.getAttribute("title") === "Session tree / fork / export");
  btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  assert.match(doc().querySelector(".tree-count")?.textContent ?? "", /120/, "total count shown");
  assert.equal(doc().querySelectorAll(".tree-row").length, 60, "only the last 60 entries are rendered");
  assert.match(doc().querySelector(".btn-secondary")?.textContent ?? "", /Show 60 earlier entries/);

  // 缩进封顶 200px
  const rows = [...doc().querySelectorAll(".tree-row")];
  const deepest = rows[rows.length - 1];
  assert.equal(deepest.getAttribute("style")?.includes("padding-left: 200px"), true, "indent capped at 200px");

  // active 噪音：120 条都 active，但只有 1 个 current 徽标
  assert.equal(doc().querySelectorAll(".tree-badge").length, 1, "only the current leaf is badged");
  assert.match(doc().querySelector(".tree-badge")?.textContent ?? "", /current/);

  // fork 按钮在 DOM 里（hover 只是 CSS 控制透明度）
  assert.ok(doc().querySelector(".tree-btn"), "fork buttons still available");

  // 展开全部
  doc().querySelector(".btn-secondary").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.equal(doc().querySelectorAll(".tree-row").length, 120, "expanded to all entries");

  // 点 fork 仍然发消息
  doc().querySelector(".tree-btn").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(posted.some((m) => m.type === "forkAt"), "fork still posts");
});

test("vue: session tree marks the rewound turn as current and keeps it on screen", async () => {
  // 用户实测 bug：「go here 到第一轮，再打开 session tree，显示我在最新一轮，
  // 有时候还不把第一轮会话显示到最新」。
  //
  // 视图层两个必须的行为：
  //  1. current 用宿主的 **isLeaf**（= turnEndId === leafId）判，
  //     不能用「最后一个 active 节点」—— 分叉后旧分支节点可能排在后面；
  //  2. 默认只渲染最近 60 条，但**当前节点必须在可见窗口里**，
  //     否则回退到很靠前的轮次时，那一行被折在「Show N earlier entries」后面，
  //     看起来就像没回退。
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });

  // 120 条线性历史，当前叶子在第 5 轮（= 用户"go here"到的位置）
  const nodes = Array.from({ length: 120 }, (_, i) => ({
    id: `n${i}`,
    depth: i,
    role: "user",
    text: `prompt ${i}`,
    isLeaf: i === 5,
    forkable: true,
    // DFS 顺序下旧分支排在后面：最后一条 active 是 n119 —— 正是错误判据的结果
    active: i >= 5,
    turnEndId: `e${i}`,
  }));
  send({ type: "sessionTree", nodes, leafId: "e5" });

  const btn = [...doc().querySelectorAll("[title]")].find((e) => e.getAttribute("title") === "Session tree / fork / export");
  btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  // current 徽标落在第 5 轮那一行
  const currentRow = doc().querySelector(".tree-current");
  assert.ok(currentRow, "要有 current 行");
  assert.match(currentRow.querySelector(".tree-text")?.textContent ?? "", /prompt 5/, "current 是回退到的那一轮");
  assert.equal(doc().querySelectorAll(".tree-badge").length, 1, "全局只有一个 current 徽标");

  // 当前行必须在可见窗口里（没被折叠）
  const texts = [...doc().querySelectorAll(".tree-text")].map((e) => e.textContent);
  assert.ok(texts.includes("prompt 5"), "当前节点不能被折进 Show earlier entries");
  assert.equal(doc().querySelectorAll(".tree-row").length, 60, "仍然是 60 条窗口");

  // 后面的历史被折叠 → 提供一个明确的出口
  assert.match(doc().querySelector(".btn-secondary")?.textContent ?? "", /Show 60 later entries/);
});

test("vue: session tree separates branches so a side branch never looks like a parent", async () => {
  // 用户实测反馈：「我在最新对话，可是父亲节点都是灰色的」「最新对话层次结构也不对」。
  //
  // 真相：他之前点过 `go here`，pi 真的把会话切回那一刻 —— 之后的消息是新分支，
  // 旧分支完整留在树里但不算 active（灰）。而树的缩进封顶 200px，
  // 于是「旁支 depth 69」紧贴着「当前分支 depth 1」，看起来就像父子关系。
  //
  // 视图层要做的：跨分支处插一条分隔 + header 标出当前分支有多长。
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });

  const side = Array.from({ length: 70 }, (_, i) => ({
    id: `o${i}`,
    depth: i,
    role: "user",
    text: `old ${i}`,
    isLeaf: false,
    forkable: true,
    active: false, // 旁支 = 不是当前分支
  }));
  const current = [
    { id: "n0", depth: 1, role: "user", text: "current 1", isLeaf: false, forkable: true, active: true, turnEndId: "e0" },
    { id: "n1", depth: 2, role: "user", text: "current 2", isLeaf: true, forkable: true, active: true, turnEndId: "e1" },
  ];
  send({ type: "sessionTree", nodes: [...side, ...current], leafId: "e1" });

  const btn = [...doc().querySelectorAll("[title]")].find((e) => e.getAttribute("title") === "Session tree / fork / export");
  btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  // header 告诉你“当前分支只有 2 条”
  assert.match(doc().querySelector(".tree-branch-count")?.textContent ?? "", /branch 2/, "header 要标出当前分支长度");

  // 跨分支处有分隔，并指明下面是当前分支
  const sep = doc().querySelector(".tree-branch-sep");
  assert.ok(sep, "旁支和当前分支之间必须有分隔");
  assert.match(sep.textContent ?? "", /your current branch/, "分隔要说明下面是哪条分支");

  // 旁支仍然渲染（可点 go here 切回去），只是灰
  assert.ok([...doc().querySelectorAll(".tree-row")].some((r) => r.className.includes("tree-offbranch")));
  // current 仍然是当前分支的叶子
  assert.match(doc().querySelector(".tree-current .tree-text")?.textContent ?? "", /current 2/);
});

test("vue: 'summarize the branch I leave' is opt-in and travels with go here", async () => {
  // pi 原生 `/tree` 是「offers to summarize」（问用户），不是默认总结。
  // 这里做成显式勾选：默认关 = 和以前完全一样；勾上才带 summarize。
  const { send, dom, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "sessionTree",
    nodes: [
      { id: "n0", depth: 0, role: "user", text: "first", isLeaf: false, forkable: true, active: true, turnEndId: "e0" },
      { id: "n1", depth: 1, role: "user", text: "second", isLeaf: true, forkable: true, active: true, turnEndId: "e1" },
    ],
    leafId: "e1",
  });

  const btn = [...doc().querySelectorAll("[title]")].find((e) => e.getAttribute("title") === "Session tree / fork / export");
  btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  const box = doc().querySelector(".tree-opt input");
  assert.ok(box, "面板里要有一个显式开关");
  assert.equal(box.checked, false, "默认关（不花 LLM 调用）");

  // 默认：go here 带 summarize: false
  const goHere = () =>
    [...doc().querySelectorAll(".tree-row")]
      .find((r) => !r.className.includes("tree-current"))
      .querySelector(".tree-btn:last-of-type");
  goHere().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  const first = posted.filter((m) => m.type === "rewindTo").pop();
  assert.equal(first.summarize, false, "默认不带摘要");
  assert.equal(first.endId, "e0", "仍然带 turnEndId");

  // 勾选后：带 summarize: true
  box.checked = true;
  box.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await tick();
  // 上一行还在 spinner 状态（sessionOp 未清），先回一条 forkResult 把它解除
  send({ type: "forkResult", entryId: "n0", kind: "rewind", ok: true });
  await tick();
  goHere().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  const second = posted.filter((m) => m.type === "rewindTo").pop();
  assert.equal(second.summarize, true, "勾选后回退要带上摘要开关");
});

test("vue: slash menu groups built-in commands apart from extension/skill ones", async () => {
  // 内置命令（宿主执行）与扩展/技能（交给 pi）来源不同，菜单里必须分组显示
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({
    type: "commands",
    commands: [
      { name: "compact", description: "Compact the context now", source: "builtin" },
      { name: "new", description: "Start a new session", source: "builtin" },
      { name: "deploy", description: "Deploy the app", source: "extension" },
      { name: "skill:find-skills", description: "Find skills", source: "skill" },
    ],
  });
  await tick();

  const ta = doc().querySelector("textarea.input");
  ta.focus();
  ta.value = "/";
  ta.setSelectionRange(1, 1);
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const titles = [...doc().querySelectorAll(".mention-group")].map((e) => e.textContent?.trim());
  assert.deepEqual(titles, ["Built-in", "Extension", "Skill"], "groups in fixed order");
  assert.equal(doc().querySelectorAll(".mention-item").length, 4, "all commands still listed");

  // 选中内置命令仍然只是填进输入框（回车后由宿主执行，不发 prompt）
  const first = doc().querySelector(".mention-item");
  assert.match(first.textContent ?? "", /compact/);
  first.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.match(doc().querySelector("textarea.input")?.value ?? "", /^\/compact $/);
});

test("vue: completion menu closes when clicking anywhere outside the composer", async () => {
  const { send, dom, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M" });
  send({ type: "commands", commands: [{ name: "compact", source: "builtin" }] });
  await tick();

  const ta = doc().querySelector("textarea.input");
  ta.focus();
  ta.value = "/";
  ta.setSelectionRange(1, 1);
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".mention-item"), "menu shown");

  // 点聊天区（composer 之外）
  const messages = doc().querySelector(".messages") ?? doc().body;
  messages.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".mention-item"), null, "menu closed by outside click");

  // 再输入一个字符 → 菜单重新出现（dismissed 会被重置）
  ta.value = "/c";
  ta.setSelectionRange(2, 2);
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".mention-item"), "typing re-opens the menu");

  // 点 composer 内部（输入框）不应关闭
  ta.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".mention-item"), "clicking inside the composer keeps it open");
});

test("css: the pinned card overhangs the tool cards by the same amount on both sides", () => {
  // 用户诉求：「左侧和右侧一样、比工具卡多一点、不要顶到时间线」。
  // 「比工具卡多一点」= 吸顶卡比工具卡**宽**一点（浮层包住消息列）；
  // 「左右宽度设成一样」= 吸顶卡超出工具卡的量左右相等（对称的浮层）。
  //
  // 参考值：内容列左边缘 48（padding 24 + rail 14 + gap 10），右边缘 16，轨道右边缘 38。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  /** 取某个 class 规则的声明块（取第一次出现的 `
.xxx {`） */
  const blockOf = (selector) => {
    const at = css.indexOf(selector + " {");
    assert.ok(at >= 0, "找不到 " + selector + " 规则");
    const end = css.indexOf("}", at);
    assert.ok(end > at, selector + " 规则没有正常闭合");
    return css.slice(at, end);
  };

  /** 从声明块里抓第一个匹配的数字 */
  const numOf = (re, text, label) => {
    const m = re.exec(text);
    assert.ok(m, "解析 " + label + " 失败");
    return Number(m[1]);
  };

  const messagesBlock = blockOf(".messages");
  const padLeft = numOf(/padding:\s*[\d.]+px\s+[\d.]+px\s+[\d.]+px\s+([\d.]+)px/, messagesBlock, ".messages padding-left");
  const padRight = numOf(/padding:\s*[\d.]+px\s+([\d.]+)px\s+[\d.]+px\s+[\d.]+px/, messagesBlock, ".messages padding-right");
  const railW = numOf(/width:\s*([\d.]+)px/, blockOf(".tl-rail"), ".tl-rail width");
  const rowGap = numOf(/gap:\s*([\d.]+)px/, blockOf(".tl-row"), ".tl-row gap");

  const left = numOf(/--float-inset-left:\s*([\d.]+)px/, css, "--float-inset-left");
  // right 写成了 calc(...)，这里按表达式求出实际值。
  // 支持两种形态：`16px + var(--md-scrollbar-w)`、`16px + var(--md-scrollbar-w) - 4px`
  const scrollbarW = numOf(/--md-scrollbar-w:\s*([\d.]+)px/, css, "--md-scrollbar-w");
  const rightExpr = /--float-inset-right:\s*calc\(([^;]+)\)/.exec(css);
  assert.ok(rightExpr, "解析 --float-inset-right 失败（应为 calc(...)）");
  const consts = rightExpr[1].match(/([\d.]+)px/g)?.map((v) => Number(v.replace("px", ""))) ?? [];
  assert.ok(consts.length >= 1 && consts.length <= 2, "calc 里的像素常量只应有 1~2 个");
  const hasScrollbar = rightExpr[1].includes("var(--md-scrollbar-w)");
  assert.ok(hasScrollbar, "right 必须把滚动条宽度算进去（否则会顶到滚动条）");
  // 第一个常量是 padding-right，第二个（若有）是额外偏移，按减法处理
  const right = consts.length === 2 ? consts[0] + scrollbarW - consts[1] : consts[0] + scrollbarW;

  const cardLeft = padLeft + railW + rowGap; // 工具卡左边缘
  // 工具卡右边缘 = padding-right + 滚动条实宽（滚动条会挤窄内容区）
  const cardRight = padRight + scrollbarW;
  const railEnd = padLeft + railW; // 轨道右边缘

  const expandLeft = cardLeft - left;
  const expandRight = cardRight - right;

  // 用户要求：超出工具卡的左右宽度相同（对称）
  assert.ok(expandLeft > 0, "吸顶卡左边应比工具卡外扩（left=" + left + "px < " + cardLeft + "px）");
  assert.ok(expandRight > 0, "吸顶卡右边应比工具卡外扩（right=" + right + "px < " + cardRight + "px）");
  assert.equal(
    expandLeft,
    expandRight,
    "左右超出工具卡的宽度应相同（左 " + expandLeft + "px / 右 " + expandRight + "px）",
  );
  assert.ok(left > railEnd, "left (" + left + "px) 必须大于轨道右边缘 (" + railEnd + "px)，不能顶到时间线");
  // 1px 描边 + 阴影扩散需要余量，贴太近视觉上会像压住轨道
  assert.ok(left - railEnd >= 2, "左侧距轨道右边缘至少要留 2px（现在 " + (left - railEnd) + "px）");
  // 右侧不能压住滚动条：卡片右边缘必须落在滚动条左侧
  assert.ok(
    right >= scrollbarW,
    "right (" + right + "px) 不应小于滚动条宽度 (" + scrollbarW + "px)，否则会压住滚动条",
  );
});

test("css: every state-layer target has a border-radius", () => {
  // 防回归：`.md-interactive::after` 用 `border-radius: inherit`，宿主自己没有圆角时
  // 算出来是 0 —— hover 高亮会变成直角矩形，在圆角容器里戳出角
  // （用户截图反馈「鼠标悬浮是阴影没对齐」）。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  const groupStart = css.indexOf("):hover::after");
  assert.ok(groupStart > 0, "找不到 state layer 选择器组");
  const open = css.lastIndexOf(":is(", groupStart);
  const classes = css
    .slice(open + 4, groupStart)
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.startsWith("."))
    .map((c) => c.slice(1));
  assert.ok(classes.length > 10, `选择器组解析异常（只取到 ${classes.length} 个）`);

  /**
   * 判断某个 class 的任一条规则里是否声明了 border-radius。
   *
   * 用 indexOf 手写扫描而不是正则：class 名里有 `-`、`.is()` 这些字符，
   * 拼正则容易漏转义，手写更直白。
   */
  const hasRadius = (cls) => {
    const needle = "\n." + cls + " {";
    let from = 0;
    for (;;) {
      const start = css.indexOf(needle, from);
      if (start < 0) return false;
      const end = css.indexOf("}", start);
      if (end < 0) return false;
      if (css.slice(start, end).includes("border-radius")) return true;
      from = end;
    }
  };

  const withoutRadius = classes.filter((cls) => !hasRadius(cls));
  assert.deepEqual(withoutRadius, [], `这些元素的 hover 高亮会是直角: ${withoutRadius.join(", ")}`);
});

test("css: every animation and transition uses M3 motion tokens", () => {
  // 防回归：M3 的动效规范要求曲线与时长集中管理（standard / emphasized / linear
  // + duration scale）。散落的 `ease` / `ease-in-out` / `0.12s` 会让同一界面出现
  // 好几种手感，也让「prefers-reduced-motion 统一关闭」之外没有第二个总闸。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const lines = css.split("\n");

  /**
   * 把一条声明拼完整。
   *
   * 为什么要拼：`.float-user` 的 transition 写成了多行
   *   transition:
   *     box-shadow var(...),
   *     border-color var(...);
   * 只按行判断会把第一行误判成「没有 token」。
   */
  const readDecl = (startIndex) => {
    let decl = lines[startIndex].trim();
    let j = startIndex;
    while (!decl.includes(";") && j + 1 < lines.length) {
      j += 1;
      decl += " " + lines[j].trim();
    }
    return decl;
  };

  const offenders = [];
  const hardCodedEase = [];
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (!/^(animation|transition)\s*:/.test(t)) return;
    const decl = readDecl(i);
    // 白名单 1：显式关闭动画（prefers-reduced-motion 段）
    if (decl.includes("none")) return;
    // 白名单 2：文本插入点闪烁周期与系统光标对齐，不是设计 token（已在注释说明）
    if (decl.includes("1200ms")) return;
    if (!decl.includes("var(--md-")) offenders.push(`L${i + 1}: ${decl}`);
    // `ease` / `ease-in-out` 等裸曲线不允许出现在声明里（前面不能是 `--md-ease-`）
    const bare = /(^|[\s,(])ease(-in|-out|-in-out)?(\s|,|;|$)/.exec(decl);
    if (bare) hardCodedEase.push(`L${i + 1}: ${decl}`);
  });

  assert.deepEqual(offenders, [], "这些 animation / transition 没有使用 --md-* token");
  assert.deepEqual(hardCodedEase, [], "这些 animation / transition 用了硬编码 easing");

  for (const token of [
    "--md-ease-standard",
    "--md-ease-standard-decelerate",
    "--md-ease-emphasized-decelerate",
    "--md-ease-emphasized-accelerate",
    "--md-ease-linear",
    "--md-ease-breathe",
    "--md-dur-short4",
    "--md-dur-medium2",
    "--md-dur-loop-breathe",
    "--md-dur-loop-spin",
  ]) {
    assert.ok(css.includes(token + ":"), `缺少动效 token ${token}`);
  }
});

test("vue: the jump-to-latest FAB hides while the completion menu is open", async () => {
  // 菜单（@ 文件 / 斜杠命令）是从输入框向上弹的浮层，会盖住消息区底部；
  // 「跳到最新」FAB 浮在同一块区域，两者叠在一起（用户截图反馈）。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  send({ type: "commands", commands: [{ name: "compact", source: "builtin" }] });
  await tick();

  // 造出「离底部很远」的状态 → showJump 为真
  const el = doc().querySelector(".messages");
  Object.defineProperty(el, "scrollHeight", { value: 2000, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: 600, configurable: true });
  Object.defineProperty(el, "scrollTop", { value: 200, configurable: true, writable: true });
  el.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".jump-bottom"), "FAB 应该在远离底部时显示");

  const ta = doc().querySelector("textarea.input");
  ta.value = "/";
  ta.setSelectionRange(1, 1);
  ta.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".mention-popup"), "命令菜单已打开");
  assert.equal(doc().querySelector(".jump-bottom"), null, "菜单打开时 FAB 应隐藏");

  // Esc 收起菜单 → FAB 回来
  ta.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await tick();
  assert.ok(doc().querySelector(".jump-bottom"), "菜单关闭后 FAB 应恢复");
});

test("vue: the context chip is a filter chip with a leading check", async () => {
  // 用户问「这个按钮是干啥的」→ 说明 `@` 单独一个符号认不出来。
  // 现在改成 M3 Filter chip：leading 对勾（选中才出现）+ `@` + 文字 label，
  // 并用 aria-pressed 暴露开关状态（只靠底色区分对色盲不友好）。
  const { send, posted, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  await tick();

  const chip = doc().querySelector(".pill-toggle.attach-toggle");
  assert.ok(chip, "上下文 chip 存在");
  assert.ok(chip.querySelector(".pill-check"), "有 leading 对勾");
  assert.equal((chip.querySelector(".pill-at")?.textContent ?? "").trim(), "@");
  assert.equal((chip.querySelector(".pill-label")?.textContent ?? "").trim(), "context");
  assert.ok(chip.classList.contains("active"), "autoAttachContext=true 时为选中态");
  assert.equal(chip.getAttribute("aria-pressed"), "true");

  chip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  const off = doc().querySelector(".pill-toggle.attach-toggle");
  assert.ok(!off.classList.contains("active"), "点击后取消选中");
  assert.equal(off.getAttribute("aria-pressed"), "false");
  assert.ok(
    posted.some((m) => m.type === "setAutoContext" && m.value === false),
    "仍然会通知宿主切换 autoAttachContext",
  );
});

test("css: the composer bar shrinks instead of pushing the send button out", () => {
  // 截图事故：面板约 620px 宽时，＋ / >_ / @context / 模型名 / high / Full-auto / 发送
  // 加起来超过容器宽，而它们都是 flex-shrink: 0 —— 工具条既不换行也不收缩，
  // 发送键被顶到输入框外面。这里把「允许收缩 + 逐级降级」的规则钉住。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  // `.composer-bar` 有多条规则（基础 + skin 覆盖），要检查"任一条"里有没有 min-width: 0
  const barBlocks = [];
  for (let at = css.indexOf(".composer-bar {"); at > 0; at = css.indexOf(".composer-bar {", at + 1)) {
    barBlocks.push(css.slice(at, css.indexOf("}", at)));
  }
  assert.ok(barBlocks.length > 0, "找不到 .composer-bar 规则");
  assert.ok(
    barBlocks.some((b) => /min-width:\s*0/.test(b)),
    ".composer-bar 需要 min-width: 0 才允许内部收缩",
  );

  // 下拉胶囊可收缩 + 文字省略
  assert.match(css, /\.composer-bar \.select-pill\s*\{[^}]*flex:\s*0 1 auto/s, "模型/权限胶囊必须允许收缩");
  assert.match(css, /\.composer-bar \.select-pill\s*\{[^}]*min-width:\s*0/s, "收缩需要 min-width: 0");
  assert.match(css, /\.composer-bar \.select-label\s*\{[^}]*text-overflow:\s*ellipsis/s, "模型名要能省略");

  // 逐级降级：620 隐藏 context 文字、520 隐藏权限文字
  assert.match(css, /@media \(max-width: 620px\)[\s\S]{0,220}\.pill-label\s*\{\s*display:\s*none/s, "<=620px 应隐藏 context 文字");
  assert.match(css, /@media \(max-width: 520px\)[\s\S]{0,260}\.perm-wrap \.select-label\s*\{\s*display:\s*none/s, "<=520px 应隐藏权限文字");

  // 换行只在更窄时兜底（不能一窄就换行，那会让输入框变高）
  assert.ok(
    !/@media \(max-width: 560px\)[\s\S]{0,100}\.composer-bar\s*\{[^}]*flex-wrap:\s*wrap/s.test(css),
    "560px 不应该再触发换行（收缩已经够用）",
  );
  assert.match(
    css,
    /@media \(max-width: 460px\)[\s\S]{0,100}\.composer-bar\s*\{[^}]*flex-wrap:\s*wrap/s,
    "<=460px 才允许换行兜底",
  );
});

test("css: composer chips use the dense 24px height", () => {
  // 用户反馈「这几个按钮太大了」：芯片高度 28px 配 11px 字，上下留白比字还高，
  // 在 350~600px 的面板里挤成一排胖胶囊。统一降到 M3 dense chip 的 24px。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  /**
   * 取某个选择器**最后一次声明**的 min-height。
   *
   * 不能只看最后一条规则块：同一个 class 在媒体查询里还有覆盖
   * （例如 <=460px 的 `.pill-toggle { padding / font-size }`），
   * 那条里没有 min-height，但也不该让断言失败。
   */
  const lastMinHeight = (selector) => {
    const needle = selector + " {";
    let from = 0;
    let value = null;
    for (;;) {
      const at = css.indexOf(needle, from);
      if (at < 0) break;
      const block = css.slice(at, css.indexOf("}", at));
      const m = /min-height:\s*([\d.]+)px/.exec(block);
      if (m) value = Number(m[1]);
      from = at + 1;
    }
    return value;
  };

  for (const sel of [".pill-toggle", ".select-pill"]) {
    const h = lastMinHeight(sel);
    assert.ok(h !== null, sel + " 应该显式声明 min-height");
    assert.ok(h <= 24, sel + " 的高度应为 dense chip 的 24px（现在是 " + h + "px）");
  }

  // 内部 trigger 不能把父级重新撑高
  const triggerH = lastMinHeight(".select-trigger");
  assert.ok(triggerH !== null, ".select-trigger 应该有 min-height");
  assert.ok(triggerH <= 24, ".select-trigger 不应高于 24px（现在 " + triggerH + "px）");
});

test("css: think block uses a tight line-height", () => {
  // 用户反馈：思考块里的行距太大。`.thought pre` 是 12px 等宽字，
  // 原来 line-height 18px（1.5），加上 pre 里的真实空行，段落间缝隙被放大到 36px。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  // 取最后一条 .thought pre 规则（皮肤段覆盖前面的基础规则）
  const needle = ".thought pre {";
  let from = 0;
  let block = "";
  for (;;) {
    const at = css.indexOf(needle, from);
    if (at < 0) break;
    block = css.slice(at, css.indexOf("}", at));
    from = at + 1;
  }
  assert.ok(block, "找不到 .thought pre 规则");

  const fontSize = Number(/font-size:\s*([\d.]+)px/.exec(block)?.[1]);
  const lineHeight = Number(/line-height:\s*([\d.]+)px/.exec(block)?.[1]);
  assert.ok(Number.isFinite(fontSize) && Number.isFinite(lineHeight), "解析字号/行距失败");

  const ratio = lineHeight / fontSize;
  assert.ok(ratio <= 1.3, `思考块行距应 <= 1.3（现在 ${lineHeight}px / ${fontSize}px = ${ratio.toFixed(2)}）`);
  assert.ok(ratio >= 1.2, `行距不能低于 1.2，否则中文与代码会粘连（现在 ${ratio.toFixed(2)}）`);
});

test("css: think blocks show everything, tool blocks stay capped", () => {
  // 用户要求：思考块点开后全显示、不要滚动条；工具块保持不变。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  /**
   * 取某个选择器最后一次声明块。
   *
   * needle 前面必须带换行：否则 `.io-pre {` 会匹配到 `.io-in .io-pre {`，
   * 拿到的是子选择器的规则（上限更小）。
   */
  const lastBlock = (selector) => {
    const needle = String.fromCharCode(10) + selector + " {";
    let from = 0;
    let block = "";
    for (;;) {
      const at = css.indexOf(needle, from);
      if (at < 0) break;
      block = css.slice(at, css.indexOf("}", at));
      from = at + 1;
    }
    return block;
  };

  const thought = lastBlock(".thought pre");
  assert.ok(thought, "找不到 .thought pre 规则");
  assert.match(thought, /max-height:\s*none/, "思考块不应再设高度上限");
  assert.ok(!/overflow-y:\s*auto/.test(thought), "思考块不应再有内部滚动条");
  assert.match(thought, /overflow:\s*visible/, "思考块内容应完整流出");

  // 长行仍然要折行 —— 不设高度上限后，横向溢出会变成页面级横向滚动
  const base = css.slice(css.indexOf(".thought pre {"), css.indexOf("}", css.indexOf(".thought pre {")));
  assert.match(base, /white-space:\s*pre-wrap/, "思考块需要保留 white-space: pre-wrap 才能折行");

  // 工具块的上限必须原封不动
  assert.match(
    lastBlock(".tool-body"),
    /max-height:\s*min\(40vh,\s*320px\)/,
    "工具卡上限应保持 min(40vh, 320px)",
  );
  assert.match(
    lastBlock(".io-pre"),
    /max-height:\s*min\(20vh,\s*160px\)/,
    ".io-pre 上限应保持 min(20vh, 160px)",
  );
});

test("css: tool cards keep their vertical padding tight", () => {
  // 用户反馈：工具卡里文字的上下空白太多。卡片高度 = padding*2 + 标题行 min-height(32)，
  // 原来是 8 + 32 + 8 = 48px，一屏多几个工具卡就显松散。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  /** 取某个选择器最后一次声明块（前面必须带换行，避免匹配子选择器） */
  const lastBlock = (selector) => {
    const needle = String.fromCharCode(10) + selector + " {";
    let from = 0;
    let block = "";
    for (;;) {
      const at = css.indexOf(needle, from);
      if (at < 0) break;
      block = css.slice(at, css.indexOf("}", at));
      from = at + 1;
    }
    return block;
  };

  const card = lastBlock(".tool-card");
  assert.ok(card, "找不到 .tool-card 规则");
  const pad = /padding:\s*([\d.]+)px\s+[\d.]+px/.exec(card);
  assert.ok(pad, ".tool-card 应有 padding: <y>px <x>px");
  assert.ok(Number(pad[1]) <= 4, "工具卡垂直内边距应 <= 4px（现在 " + pad[1] + "px）");

  // 标题行必须还撑得住点击热区
  const header = lastBlock(".tool-header");
  const minH = /min-height:\s*([\d.]+)px/.exec(header);
  assert.ok(minH, ".tool-header 应有 min-height");
  assert.ok(Number(minH[1]) >= 28, "标题行 min-height 不应低于 28px，否则点击热区太小");
});

test("css: long lists skip off-screen layout, and icons carry aria-labels", () => {
  // 两个独立的护栏：
  //  1) 渲染隔离 —— 长会话里屏幕外的工具卡/思考块不参与 layout + paint；
  //     但不能加到滚动容器上（会让 scrollTop/scrollHeight 语义错乱）。
  //  2) 无障碍 —— 图标按钮必须有 aria-label（title 不是可靠的无障碍名称）。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  // 用字符串包含代替正则：换行在不同编辑器里写法不同，拆开判断更稳
  const cvBlockAt = css.indexOf("content-visibility: auto");
  assert.ok(cvBlockAt > 0, "缺少 content-visibility 规则");
  const cvBlock = css.slice(Math.max(0, cvBlockAt - 300), css.indexOf("}", cvBlockAt));
  assert.match(cvBlock, /\.tl-row/, "渲染隔离应包含 .tl-row");
  assert.match(cvBlock, /\.tool-card/, "渲染隔离应包含 .tool-card");
  assert.match(cvBlock, /\.thought/, "渲染隔离应包含 .thought");
  assert.match(cvBlock, /contain-intrinsic-size: auto 56px/, "需要占位尺寸避免滚动条跳动");

  // 滚动容器严禁加渲染隔离
  // 滚动容器本身（以及与滚动语义绑定的内容层）严禁加渲染隔离
  for (const sel of [".messages", ".messages-wrap", ".messages-inner"]) {
    for (let at = css.indexOf(String.fromCharCode(10) + sel + " {"); at > 0; at = css.indexOf(String.fromCharCode(10) + sel + " {", at + 1)) {
      const block = css.slice(at, css.indexOf("}", at));
      assert.ok(!/content-visibility/.test(block), sel + " 不能加 content-visibility（滚动语义会坏）");
    }
  }

  // 图标按钮的 aria-label：扫所有 .vue，逐个检查 class="icon-btn" / "bar-icon" 的 button
  const vueFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".vue")) vueFiles.push(full);
    }
  };
  walk(path.join(root, "src", "webview-vue"));

  const missing = [];
  for (const file of vueFiles) {
    const src = fs.readFileSync(file, "utf8");
    const buttons = src.match(/<button[^>]*class="[^"]*(?:icon-btn|bar-icon)[^"]*"[^>]*>/g) ?? [];
    for (const tag of buttons) {
      if (!tag.includes("aria-label")) missing.push(path.basename(file) + ": " + tag.replace(/\s+/g, " ").slice(0, 70));
    }
  }
  assert.deepEqual(missing, [], "这些图标按钮缺少 aria-label");
});

test("vue: only the message you just sent plays the enter animation", async () => {
  // 用户反馈「发送对话的动画比较僵硬」：用户消息是"啪"地出现的。
  // 现在给刚发送的那一条加一次淡入（.msg-enter），
  // 而历史消息 / 流式内容都不播 —— 否则打开会话时整屏会一起闪。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  await tick();

  // 历史消息（模拟恢复会话）：不应带进场标记
  send({
    type: "reset",
    messages: [
      { id: "old1", role: "user", blocks: [{ kind: "text", text: "old question" }] },
      { id: "old2", role: "assistant", blocks: [{ kind: "text", text: "old answer" }] },
    ],
  });
  await tick();
  assert.equal(doc().querySelector(".msg-enter"), null, "历史消息不应播放进场动画");

  // 用户发一条新消息
  send({
    type: "messageStart",
    message: { id: "new1", role: "user", blocks: [{ kind: "text", text: "fresh question" }], timestamp: Date.now() },
  });
  send({
    type: "messageEnd",
    message: { id: "new1", role: "user", blocks: [{ kind: "text", text: "fresh question" }], streaming: false },
  });
  await tick();

  const entering = doc().querySelector(".user-card.msg-enter");
  assert.ok(entering, "刚发送的用户消息应带 .msg-enter");
  assert.match(entering.textContent ?? "", /fresh question/);
  assert.equal(doc().querySelectorAll(".msg-enter").length, 1, "只应有一条在播动画");

  // 助手回复（流式内容）不应带标记
  send({
    type: "messageStart",
    message: { id: "a1", role: "assistant", blocks: [{ kind: "text", text: "thinking" }], streaming: true },
  });
  await tick();
  assert.equal(doc().querySelectorAll(".msg-enter").length, 1, "助手流式消息不参与进场动画");
});

test("vue: expanding a tool card survives a block reshuffle on messageEnd", async () => {
  // 用户反馈：展开思考/工具卡后，后续来了新的思考和卡片，正在看的那个被关掉了。
  //
  // 根因：`rows` 里 tool 行的 key 原来是 `${toolCallId}${blocks 下标}`。
  // 流式期间 blocks 是累积的，而 `messageEnd` 会用宿主的完整历史**整体替换**一次 ——
  // 历史里多了 thinking / text 块，toolcall 的下标就变了 → key 变化 → 工具卡被销毁重建
  // → 用户刚展开的卡片自己合上。key 现在只用 toolCallId。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  await tick();

  // 流式中：只有一个 toolcall block（下标 0）
  send({
    type: "messageStart",
    message: {
      id: "a1",
      role: "assistant",
      blocks: [{ kind: "toolcall", toolCallId: "t1", toolName: "bash", args: { command: "ls" } }],
      streaming: true,
    },
  });
  send({ type: "toolStart", tool: { toolCallId: "t1", toolName: "bash", status: "running", args: { command: "ls" } } });
  await tick();

  // 用户展开工具卡，并给 DOM 打个标记以便判断"是否被重建"
  const card = doc().querySelector(".tool-card");
  assert.ok(card, "工具卡已渲染");
  doc().querySelector(".tool-header").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".tool-body-wrap.open"), "点击后展开");
  card.setAttribute("data-mark", "before");

  // 结束：宿主给出完整历史，toolcall 的下标从 0 变成 1
  send({
    type: "messageEnd",
    message: {
      id: "a1",
      role: "assistant",
      blocks: [
        { kind: "thinking", text: "thought" },
        { kind: "toolcall", toolCallId: "t1", toolName: "bash", args: { command: "ls" } },
        { kind: "text", text: "done" },
      ],
      streaming: false,
      timestamp: Date.now(),
    },
  });
  await tick();

  assert.ok(
    doc().querySelector('.tool-card[data-mark="before"]'),
    "工具卡不应被重建（key 不能包含 blocks 下标）",
  );
  assert.ok(doc().querySelector(".tool-body-wrap.open"), "展开状态应保留");
});

test("vue: expanding a think block stops auto-follow and keeps the summary in place", async () => {
  // 用户反馈「有时候从头显示思考内容，有时候定位到了尾部」。
  //
  // 两个原因：
  //  1) 展开时如果仍在贴底跟随，下一个 delta 会把视图拽回底部 → 只剩尾部可见；
  //  2) 展开让内容变高而 scrollTop 不变 → summary 上移出视口 → 看到的是中段。
  // 修法：展开时退出跟随 + 把 summary 拉回原可视位置（用 scrollTop 补偿 layout drift）。
  //
  // 实现上思考块已从原生 `<details>` 改为受控 div：`<details>` 关闭时不渲染内容，
  // 做不了高度过渡。所以展开状态看 `.thought.open`（以及按钮的 aria-expanded）。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  await tick();

  send({
    type: "messageStart",
    message: {
      id: "a1",
      role: "assistant",
      blocks: [{ kind: "thinking", text: "line1\nline2\nline3" }],
      streaming: true,
    },
  });
  await tick();

  const thought = doc().querySelector(".thought");
  assert.ok(thought, "思考块已渲染");
  assert.ok(!thought.classList.contains("open"), "默认收起");
  assert.equal(doc().querySelector(".thought-summary")?.getAttribute("aria-expanded"), "false");

  thought.setAttribute("data-mark", "before");
  doc().querySelector(".thought-summary").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  const opened = doc().querySelector('.thought[data-mark="before"]');
  assert.ok(opened, "展开时不应重建思考块（重建会丢展开状态）");
  assert.ok(opened.classList.contains("open"), "点击后应展开");
  assert.equal(doc().querySelector(".thought-summary")?.getAttribute("aria-expanded"), "true");

  // 后续 delta 到达时不应把展开状态重置
  send({
    type: "messageStart",
    message: {
      id: "a1",
      role: "assistant",
      blocks: [{ kind: "thinking", text: "line1\nline2\nline3\nline4" }],
      streaming: true,
    },
  });
  await tick();
  assert.ok(doc().querySelector(".thought")?.classList.contains("open"), "新内容到达后应保持展开");
});

test("css: collapsing sections animate height with grid rows", () => {
  // 用户反馈「思考和工具卡展开动画僵硬」：`<details>` 与 `v-if` 都是瞬时切换。
  // 现在两者都走 `grid-template-rows: 0fr → 1fr`，过渡到内容自然高度。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  // 规则是合并选择器（`.thought-body,\n.tool-body-wrap {`），
  // 从 `.thought-body,` 起截到第一个 `}` 就是共享声明块
  const sharedAt = css.indexOf(".thought-body,");
  assert.ok(sharedAt > 0, "找不到折叠区共享规则（.thought-body, .tool-body-wrap）");
  const shared = css.slice(sharedAt, css.indexOf("}", sharedAt));

  assert.match(shared, /display:\s*grid/, "需要用 grid 才能过渡行高");
  // 必须写 `minmax(0, 0fr)`：裸 `0fr` 的最小值是 auto，行会被内容的 min-content 撑开
  // （工具卡收起时实测还有 6px，卡片下方就多出一块空白）。
  assert.match(shared, /grid-template-rows:\s*minmax\(0,\s*0fr\)/, "收起态应为 minmax(0, 0fr)");
  assert.match(shared, /transition:[^;]*grid-template-rows/, "应过渡 grid-template-rows");
  assert.match(shared, /var\(--md-ease-/, "曲线必须走 token");

  // 展开态 1fr
  const openAt = css.indexOf(".thought.open .thought-body");
  assert.ok(openAt > 0, "缺少展开态规则");
  assert.match(
    css.slice(openAt, css.indexOf("}", openAt)),
    /grid-template-rows:\s*minmax\(0,\s*1fr\)/,
    "展开态应为 minmax(0, 1fr)",
  );

  // 子元素必须裁剪 + min-height: 0，否则 0fr 时内容会溢出到下面的消息上
  const childAt = css.indexOf(".thought-body > *,");
  assert.ok(childAt > 0, "缺少子元素裁剪规则");
  const child = css.slice(childAt, css.indexOf("}", childAt));
  assert.match(child, /overflow:\s*hidden/, "0fr 时子元素必须裁剪");
  assert.match(child, /min-height:\s*0/, "grid 子元素需要 min-height: 0 才能压到 0");
});

test("vue: the context popover can compact the session", async () => {
  // 用户建议：把「压缩会话」放到 context detail 面板里。
  // 理由：那个面板本来只显示上下文用量（tokens / percent / breakdown），
  // 看到 85% 却没有任何操作入口；而压缩是"动作"，放在设置面板（flags）里语义也不对。
  const { send, posted, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  send({
    type: "stats",
    tokens: 1234,
    cost: 0.02,
    contextPercent: 85,
    contextTokens: 170000,
    contextWindow: 200000,
    breakdown: { input: 1000, output: 200, cacheRead: 30, cacheWrite: 4 },
  });
  await tick();

  // 点 footer 的进度条打开面板
  const meter = doc().querySelector(".ctx-meter");
  assert.ok(meter, "上下文进度条已渲染");
  meter.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  const pop = doc().querySelector(".stats-pop");
  assert.ok(pop, "点击后应展开上下文详情面板");
  assert.match(pop.textContent ?? "", /170,000/, "应显示 context tokens");

  const compactBtn = [...pop.querySelectorAll("button")].find((b) => /compact/i.test(b.textContent ?? ""));
  assert.ok(compactBtn, "面板里应有压缩按钮");

  compactBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  assert.ok(
    posted.some((m) => m.type === "compact"),
    "点击后应发出 compact 消息",
  );
  assert.equal(doc().querySelector(".stats-pop"), null, "发完应立即收起面板（避免挡住消息区）");

  // flags 面板里不应再有重复的压缩按钮（那是设置面板）
  send({ type: "sessionFlags", autoCompaction: true, autoRetry: false, steeringMode: "one-at-a-time" });
  await tick();
  doc().querySelector('[title*="Session flags"]')?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  const flags = doc().querySelector(".flags-panel");
  assert.ok(flags, "flags 面板已打开");
  assert.equal(
    [...flags.querySelectorAll("button")].filter((b) => /compact/i.test(b.textContent ?? "")).length,
    0,
    "flags 面板里不应再有 compact 按钮",
  );
});

test("vue: the expanded state of a think block lives above the component", async () => {
  // 用户反馈「看着思考内容，它自己关了」，而且只是偶发。
  //
  // 根因是**局部状态**：思考块的展开标记原本是 MessageRow 里的 `ref`，
  // 组件只要被重建一次（key 变化、窗口滑动、渲染结构调整…）就重置成收起。
  // 之前已经修过两条具体路径（工具卡的 key 含 blocks 下标、turn 的 key 含数组下标），
  // 但只要还有任何一条路径能导致重建，状态就会再丢一次。
  //
  // 现在状态提升到 App 的 `expandedThoughts`（按 messageId 索引），
  // 组件只是 `props.thoughtOpen` 的投影 —— 重建也不会丢。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  await tick();

  const messages = [
    { id: "u1", role: "user", blocks: [{ kind: "text", text: "q1" }] },
    {
      id: "a1",
      role: "assistant",
      blocks: [
        { kind: "thinking", text: "thought one" },
        { kind: "text", text: "answer one" },
      ],
      timestamp: Date.now(),
    },
  ];
  send({ type: "reset", messages });
  await tick();

  doc().querySelector(".thought-summary").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".thought")?.classList.contains("open"), "点击后展开");

  // 模拟"组件被重建"：重新下发同一批消息（id 相同，但对象是全新的）
  send({ type: "reset", messages: messages.map((m) => ({ ...m })) });
  await tick();

  assert.ok(
    doc().querySelector(".thought")?.classList.contains("open"),
    "展开状态应保存在页面级，重建后仍然展开",
  );
});

test("vue: clicking the pin card scrolls the transcript to that prompt", async () => {
  // 吸顶卡点击的问题（用户反馈「跳转逻辑问题很大」）：
  //  1. 用 `scrollIntoView({ block: "start" })` 会滚动所有可滚动祖先（webview 整页抖动），
  //     而且忽略容器 padding、目标贴死顶边；
  //  2. 长距离平滑滚动可能超过 1 秒，而抑制窗口只有 900ms —— 提前解除后
  //     吸顶卡会在滚动途中重新计算、来回闪；
  //  3. 连续两次跳转时，前一次的计时器会作废后一次的抑制（没有序号隔离）。
  // 现在：手动算目标 scrollTop 只滚 `.messages`，顶部留 12px，抑制窗口 3s + 序号隔离。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });

  const messages = [];
  for (let i = 0; i < 3; i += 1) {
    messages.push({ id: `u${i}`, role: "user", blocks: [{ kind: "text", text: `question ${i}` }] });
    messages.push({ id: `a${i}`, role: "assistant", blocks: [{ kind: "text", text: `answer ${i}` }], timestamp: 1 });
  }
  send({ type: "reset", messages });
  await tick();

  const wrap = doc().querySelector(".messages");
  const cards = [...doc().querySelectorAll(".user-card")];
  assert.equal(cards.length, 3, "三条用户消息各有一个锚点");

  // jsdom 不做布局：手工给出「内容坐标」，并让 rect 随 scrollTop 变化
  const TOPS = [0, 500, 1000];
  const scroll = trackScroll(wrap, 1100);
  Object.defineProperty(wrap, "scrollHeight", { value: 2000, configurable: true });
  Object.defineProperty(wrap, "clientHeight", { value: 400, configurable: true });
  wrap.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 0, width: 0, height: 400 });
  cards.forEach((card, i) => {
    card.getBoundingClientRect = () => ({
      top: TOPS[i] - wrap.scrollTop,
      bottom: TOPS[i] + 50 - wrap.scrollTop,
      left: 0,
      right: 0,
      width: 0,
      height: 50,
    });
  });

  // 滚到 1100 → 三条提问都滚出，吸顶卡显示最后一条
  wrap.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  await tick(250);

  const pin = doc().querySelector(".float-user");
  assert.ok(pin, "应显示吸顶卡");
  assert.match(pin.textContent ?? "", /question 2/, "吸顶卡显示最后一条滚出的提问");

  pin.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick(50);
  assert.equal(doc().querySelector(".float-user"), null, "跳转期间吸顶卡应隐藏（抑制重算）");

  const landed1 = await settledScroll(scroll.get);
  assert.equal(Math.round(landed1), 1000 - 12, "目标位置应减去 12px 顶部留白");
  // 走的是浏览器原生平滑滚动：`behavior` 必须是 smooth（自己驱动 rAF 那版被否掉了 ——
  // 连改三版曲线都不如原生，用户："还是效果不好"）
  assert.equal(scroll.lastBehavior, "smooth", "应请求浏览器做平滑滚动");
});

test("vue: the image lightbox lives on body so its overlay covers the viewport", async () => {
  // 用户反馈：查看历史消息里的图片时，点界面其他地方关不掉预览。
  //
  // 根因：消息行 `.tl-row` 为了长列表性能加了 `content-visibility: auto`，
  // 它隐含 `contain: layout paint` —— `position: fixed` 的子元素会相对**这一行**定位，
  // 遮罩只有一行那么高，点行外的地方打不到遮罩。
  // 修法：lightbox 用 `<Teleport to="body">`，fixed 重新相对视口。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });

  send({
    type: "reset",
    messages: [
      {
        id: "u1",
        role: "user",
        blocks: [
          { kind: "text", text: "看图" },
          { kind: "image", mimeType: "image/png", data: "AAAA" },
        ],
      },
    ],
  });
  await tick();

  // 点带 base64 的图片 chip → 打开预览
  const chip = doc().querySelector(".image-chip");
  assert.ok(chip, "图片 chip 已渲染");
  chip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();

  const box = doc().querySelector(".lightbox");
  assert.ok(box, "预览遮罩已打开");
  assert.equal(box.parentElement, doc().body, "遮罩必须挂在 body 下（否则受消息行的 contain 限制）");

  // 点击遮罩（图片之外的区域）应关闭
  box.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".lightbox"), null, "点遮罩应关闭预览");

  // 点图片本身不关闭（方便看细节）
  chip.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  const img = doc().querySelector(".lightbox-img");
  assert.ok(img, "预览已重新打开");
  img.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".lightbox"), "点图片本身不应关闭");

  // Esc 关闭
  doc().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.equal(doc().querySelector(".lightbox"), null, "Esc 应关闭预览");
});

test("vue: the expanded state of a tool card also lives above the component", async () => {
  // 与思考块同一套做法（用户要求把工具卡也一起提升，避免以后忘）。
  // 状态在 App 的 `expandedTools`（Set<toolCallId>），ToolCard 只投影 `props.toolOpen`。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  await tick();

  const messages = [
    {
      id: "a1",
      role: "assistant",
      blocks: [{ kind: "toolcall", toolCallId: "t1", toolName: "bash", args: { command: "ls" } }],
      streaming: true,
    },
  ];
  send({ type: "reset", messages });
  send({ type: "toolStart", tool: { toolCallId: "t1", toolName: "bash", status: "running", args: { command: "ls" } } });
  await tick();

  doc().querySelector(".tool-header").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".tool-body-wrap.open"), "点击后展开");

  // 模拟"组件被重建"：重新下发同一批消息（id 相同、对象是全新的）
  send({ type: "reset", messages: messages.map((m) => ({ ...m })) });
  await tick();
  assert.ok(
    doc().querySelector(".tool-body-wrap.open"),
    "展开状态应保存在页面级，重建后仍然展开",
  );

  // 运行结束 → 仍按原规则自动收起（这条产品行为不能因为状态提升而丢失）
  send({ type: "toolEnd", toolCallId: "t1", status: "done", output: "a", durationMs: 10, exitCode: 0 });
  await tick();
  assert.equal(doc().querySelector(".tool-body-wrap.open"), null, "运行结束后应自动收起");
});

test("css: the copy button row does not overlap the message text", () => {
  // 用户截图：assistant 消息下方的复制按钮，圆形背景压到了正文上。
  // `margin-top: -6px` 是按钮还是 18px 小方块时调的；现在它是 28px 的圆形
  // icon button（hover 还有一圈 state layer），负 margin 会让上半圈叠进正文。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  const at = css.indexOf(".assistant-msg .msg-actions {");
  assert.ok(at > 0, "找不到 assistant 操作行规则");
  const block = css.slice(at, css.indexOf("}", at));

  // 简写值可能是 `0`（无单位），所以每个分量都允许省略 px。
  // 现在只写三个分量（`2px 0 0`）—— 左边距由 `.tl-content` 的 flex 缩进给出。
  const m = /margin:\s*(-?[\d.]+)px\s+(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?(?:\s+(-?[\d.]+)px)?/.exec(block);
  assert.ok(m, "操作行应声明 margin: <top>px <x>px <bottom>px [<left>px]");
  assert.ok(Number(m[1]) >= 0, `操作行的 margin-top 不应为负（现在 ${m[1]}px，会压到正文）`);
  // 左边距只允许 0：这一行在 `.tl-content` 内，缩进已经由 grid/flex 给了
  assert.ok(
    !m[4] || Number(m[4]) === 0,
    `操作行的左边距应为 0（在 .tl-content 内），现在是 ${m[4]}px`,
  );

  // 圆形按钮本身要有足够高度，否则 hover 背景画不出来
  const btnAt = css.indexOf(".msg-action-btn {", css.indexOf("skin（S2）"));
  assert.ok(btnAt > 0, "找不到按钮规则");
  const btn = css.slice(btnAt, css.indexOf("}", btnAt));
  assert.match(btn, /border-radius:\s*var\(--md-radius-full\)/, "按钮应为圆形");
  const h = /height:\s*([\d.]+)px/.exec(btn);
  assert.ok(h && Number(h[1]) >= 28, "按钮高度至少 28px");

  // 轨道连线的 top 必须是 margin-top 的相反数
  const afterAt = css.indexOf(".assistant-msg:not(.no-tail):not(:last-child) .msg-actions::after");
  assert.ok(afterAt > 0, "找不到轨道连线规则");
  const afterBlock = css.slice(afterAt, css.indexOf("}", afterAt));
  const top = /top:\s*(-?[\d.]+)px/.exec(afterBlock);
  assert.ok(top, "轨道连线应有 top");
  assert.equal(
    Number(top[1]),
    -Number(m[1]),
    "轨道连线的 top 应为 margin-top 的相反数，否则会多画/少画一截",
  );
});

test("css: the think block shows an expand chevron", () => {
  // 用户反馈：思考块「Thought for 2s」看起来就是一行灰字，没有任何可以点开的提示。
  //
  // 根因是两个时代的选择器叠在一起：
  //   - 旧实现用文本字符箭头：`.thought-summary::after { content: " ⌄" }`
  //   - M3 改成 mask 图标后，负责清空 content 的那组选择器写的是
  //     `.thought summary::after`（**元素名** summary），但模板早已换成
  //     `<button class="thought-summary">` —— 这条从来没匹配上过。
  // 结果：content 仍是字符 "⌄"，又被后来加的 mask-image 按形状裁掉 → 什么都看不见。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  // 1) 不能再有字符箭头（它会被 mask 裁成空白）
  assert.ok(!/content:\s*"\s*[⌄⌃]/.test(css), "思考块不应再用字符箭头，全部走 mask 图标");

  // 2) `.thought-summary::after` 必须落在「清空 content + 给尺寸」的那一组里，
  //    而不是只拿到 mask-image（没有 content:"" 时伪元素还在渲染文本）。
  const groupRe = /([^{}]*\.thought-summary::after[^{}]*)\{([^{}]*)\}/g;
  let groupBlock = "";
  let gm;
  while ((gm = groupRe.exec(css))) {
    if (gm[1].includes(".empty::before") && gm[2].includes("content:")) { groupBlock = gm[2]; break; }
  }
  assert.ok(groupBlock, "`.thought-summary::after` 应加入清空 content 的选择器组");
  assert.match(groupBlock, /content:\s*""/, "该组必须把 content 置空，才会显示 mask 图标");
  assert.match(groupBlock, /width:\s*1em/, "该组提供默认尺寸");

  // 3) 单独的规则要给出 mask 图标，且展开/收起用不同的图标
  const ownRe = /([^{}]*\.thought-summary::after[^{}]*)\{([^{}]*)\}/g;
  let own = "";
  let om;
  while ((om = ownRe.exec(css))) {
    if (om[2].includes("expand-more")) { own = om[2]; break; }
  }
  assert.ok(own, "找不到思考块箭头规则（应声明 expand-more 的 mask-image）");
  assert.match(own, /mask-image:\s*var\(--md-ico-expand-more\)/, "收起态用 expand-more");
  const openAt = css.indexOf(".thought.open .thought-summary::after {");
  const open = css.slice(openAt, css.indexOf("}", openAt));
  assert.match(open, /mask-image:\s*var\(--md-ico-expand-less\)/, "展开态用 expand-less");
});

test("css: the tool card hover layer covers the whole card", () => {
  // 用户反馈：工具卡悬停时「阴影位置不对」。
  //
  // 实测（headless Chrome 量的几何）：卡片 36px 高 = padding 4px + 标题行 32px，
  // 而 `.tool-header` 的盒子正好 32px。state layer 用的是通用的 `inset: 0`，
  // 于是只盖住中间那条，上下各留 4px 白边 —— 看起来像一块灰条压在卡片里。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  const at = css.indexOf(".tool-header::after {");
  assert.ok(at > 0, "找不到工具卡 state layer 的覆盖规则");
  const block = css.slice(at, css.indexOf("}", at));

  const m = /inset:\s*(-?[\d.]+)(px)?\s+(-?[\d.]+)px\s+(-?[\d.]+)px/.exec(block);
  assert.ok(m, "应声明 inset: <top> <x> <bottom>");
  const top = Number(m[1]);          // 可能是无单位的 0
  const x = Number(m[3]);
  const bottom = Number(m[4]);
  assert.ok(bottom < 0, `inset-bottom 必须为负（吃掉卡片 4px padding），现在是 ${bottom}px`);
  assert.ok(x < 0, `inset 左右必须为负（扩到卡片边缘），现在是 ${x}px`);
  assert.equal(top, 0, "标题行已有 margin-top: -4px，上边不需要再扩");

  // 圆角要跟卡片一致，否则四角比卡片更“方”，悬停会露出灰角
  assert.match(block, /border-radius:\s*var\(--md-radius-md\)/, "state layer 圆角应与卡片同为 12px");
});

test("css: the working indicator is three bouncing dots with distinct colours", () => {
  // 演进：呼吸圆点 → 「环 + 旋转」→ 单点变形+换色 → **三个颜色不同的点依次跳动**。
  //
  // 为什么换成三个：单点无论怎么变形，节奏只有一条时间线，看着闷；
  // 三个点错开相位，读起来是"有东西在持续产出"，也更接近聊天气泡里的输入提示。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const vue = fs.readFileSync(path.join(root, "src", "webview-vue", "App.vue"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  // 模板里必须是三个 <i>
  assert.ok(
    /class="working-dots"[^>]*>\s*<i><\/i><i><\/i><i><\/i>/.test(vue),
    "模板应渲染三个点",
  );

  // 三个点颜色互不相同（用不同的语义色 token）
  const dotAt = flat.indexOf(".working-dots i:nth-child(1) {");
  assert.ok(dotAt > 0, "缺少第一个点的颜色规则");
  const dots = flat.slice(dotAt, flat.indexOf(".working::before", dotAt) > 0 ? flat.indexOf(".working::before", dotAt) : dotAt + 800);
  const colors = [...dots.matchAll(/background:\s*var\((--md-[a-z-]+)\)/g)].map((m) => m[1]);
  assert.ok(colors.length >= 3, `应有三条颜色规则，实际 ${colors.length}`);
  assert.equal(new Set(colors.slice(0, 3)).size, 3, `三个点颜色必须不同，实际 ${colors.slice(0, 3).join(", ")}`);

  // 依次跳动：后两个点的 animation-delay 必须递增
  const delays = [...flat.matchAll(/animation-delay:\s*calc\(var\(--md-dur-loop-breathe\)\s*\/\s*(\d+)\)/g)]
    .map((m) => Number(m[1]));
  assert.ok(delays.length >= 2, "后两个点应有不同的 animation-delay");
  assert.ok(delays[0] > delays[1], `相位应越来越大（先出现的是 /6，然后是 /3），实际 ${delays.join(", ")}`);

  // 动画本身：只动 transform / opacity（不触发布局），周期走 token
  const kfAt = flat.indexOf("@keyframes working-dot {");
  assert.ok(kfAt > 0, "缺少 working-dot keyframes");
  const kf = flat.slice(kfAt, flat.indexOf("\n}\n", kfAt));
  assert.match(kf, /transform:\s*translateY\(-4px\)/, "应向上跳动");
  assert.match(kf, /opacity/, "应同时做明暗变化");
  assert.ok(!/grid-template|width:/.test(kf), "只应动 transform / opacity");

  const ruleAt = flat.indexOf(".working-dots i {");
  const rule = flat.slice(ruleAt, flat.indexOf("\n}", ruleAt));
  assert.match(rule, /animation:\s*working-dot var\(--md-dur-loop-breathe\)/, "周期必须走 token");

  // 旧的单点实现不应残留
  assert.ok(!flat.includes("md-working-morph"), "旧的单点形变动画应已删除");
  assert.ok(!/\.working::before/.test(flat), "不应再有 .working::before 伪元素指示器");
});

test("css: the timeline rail stays continuous between rows", () => {
  // 用户截图：时间线中间断开几段。
  //
  // 两个独立原因，都只在真实渲染里看得出来（jsdom 没有布局，CSS 断言只能守住写法）：
  //
  //  1. `.tool-card` 有 `margin: 6px 0`。`.tl-content` 原来是普通 block，
  //     margin 会塌陷到它外面 —— `.tl-row` 的盒子高度不含那 12px，
  //     而 `.tl-rail` 是 flex 子项、高度跟着 `.tl-row` 走 → 每行轨道都短 12px。
  //     修法：`.tl-content { display: flow-root }` 建 BFC。
  //
  //  2. 消息底部那颗复制按钮所在的 `.msg-actions` 是 `opacity: 0`（hover 才显形），
  //     而补轨道的 `::after` 是它的伪元素 —— 伪元素继承父级 opacity，
  //     于是补线永远不可见，每条消息底部断一截。修法：opacity 下移到子元素。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  // 1) BFC
  const contentAt = css.indexOf(".tl-content {");
  assert.ok(contentAt > 0, "找不到 .tl-content 规则");
  const content = css.slice(contentAt, css.indexOf("\n}", contentAt));
  assert.match(content, /display:\s*flow-root/, "`.tl-content` 必须是 BFC，否则子元素 margin 会塌陷出去");

  // 2) 补线所在的容器不能整体透明
  const actionsAt = css.indexOf(".assistant-msg .msg-actions {");
  assert.ok(actionsAt > 0, "找不到 .msg-actions 规则");
  const actions = css.slice(actionsAt, css.indexOf("\n}", actionsAt));
  assert.ok(!/opacity:\s*0/.test(actions), "`.msg-actions` 不能整体 opacity:0 —— 会连带隐藏补轨道的 ::after");
  assert.match(actions, /position:\s*relative/, "补线需要定位基准");

  // 3) 淡入改由子元素承担，且补线规则仍在
  assert.match(css, /\.assistant-msg \.msg-actions > \*\s*\{[^}]*opacity:\s*0/, "按钮应淡入（子元素）");
  assert.match(css, /\.assistant-msg:hover \.msg-actions > \*\s*\{[^}]*opacity:\s*1/, "hover 时按钮显形");
  assert.ok(
    css.includes(".assistant-msg:not(.no-tail):not(:last-child) .msg-actions::after"),
    "补轨道的 ::after 规则必须保留",
  );
});

test("vue: only newly arrived cards play the enter animation", async () => {
  // 用户反馈：新的工具卡 / 思考块"弹出时很僵硬"（啪地出现）。
  //
  // 难点是门控：不能给 `.tool-card` 直接挂 CSS animation —— 打开历史会话时
  // 所有卡片会同时首次渲染，整屏一起淡入像界面在闪。
  // 所以由 App 追踪"增量出现的卡片"，只给它们加 `.card-enter`。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  send({
    type: "reset",
    messages: [
      { id: "old1", role: "user", blocks: [{ kind: "text", text: "hi" }] },
      {
        id: "old2",
        role: "assistant",
        blocks: [{ kind: "toolcall", toolCallId: "t-old", toolName: "read", args: { path: "a.js" } }],
      },
    ],
    tools: [{ toolCallId: "t-old", toolName: "read", status: "done", output: "ok" }],
  });
  await tick(120);

  // 1) 历史回放：卡片已在屏幕上，但不该带进场标记
  assert.ok(doc().querySelector(".tool-card"), "历史工具卡应渲染");
  assert.equal(doc().querySelector(".card-enter"), null, "打开历史会话时不应播放卡片进场动画");

  // 2) 静默窗口过去之后，新到的工具卡要带标记
  await tick(450);
  send({
    type: "messageStart",
    message: {
      id: "a-new",
      role: "assistant",
      blocks: [{ kind: "toolcall", toolCallId: "t-new", toolName: "bash", args: { command: "ls" } }],
      streaming: true,
    },
  });
  send({ type: "toolStart", tool: { toolCallId: "t-new", toolName: "bash", status: "running", output: "" } });
  await tick();

  const entering = doc().querySelector(".tool-card.card-enter");
  assert.ok(entering, "新出现的工具卡应播放进场动画");
  assert.match(entering.textContent ?? "", /bash/);

  // 3) 动画结束后标记要撤销，否则后续重渲染会反复重播
  await tick(450);
  assert.equal(doc().querySelector(".tool-card.card-enter"), null, "进场标记应在 400ms 后撤销");
});

test("vue: a new think block gets the same enter treatment", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  await tick(450);

  send({
    type: "messageStart",
    message: { id: "a1", role: "assistant", blocks: [], streaming: true },
  });
  send({ type: "delta", messageId: "a1", blockIndex: 0, kind: "thinking", delta: "let me look" });
  await tick();

  assert.ok(doc().querySelector(".thought.card-enter"), "新出现的思考块应播放进场动画");
  await tick(450);
  assert.equal(doc().querySelector(".thought.card-enter"), null, "进场标记应撤销");
});

test("css: toolbar panels share one width strategy and one 'current row' language", () => {
  // 用户反馈：session tree「太宽」，而且「颜色区分不明显」，
  // 随后补了一句「其他的 session history 之类的也要风格统一」。
  //
  // 两件事：
  //  1. 宽度：`.session-tree` 原来是 `left/right 12px` 铺满整个面板 ——
  //     宽面板里一行拉出 800px，标题二三十字、右边全空。
  //     现在有 `max-width`，窄面板仍然贴边。
  //  2. 当前行：会话树用「淡底 + 左侧色条」，会话历史却用 VS Code 列表那套
  //     实色高亮 + 白字 —— 两个面板并排看像两套 UI。统一到 M3 的淡色层级。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");

  // 1) 宽度与对齐（先归一化换行符 —— 本地脚本可能写出 CRLF）
  const flat = css.replace(/\r\n/g, "\n");
  const treeAt = flat.indexOf(".session-tree {\n  flex-shrink: 0;");
  assert.ok(treeAt > 0, "找不到 .session-tree 的尺寸规则");
  const tree = flat.slice(treeAt, flat.indexOf("\n}", treeAt));
  assert.match(tree, /width:\s*min\(560px,\s*calc\(100%\s*-\s*24px\)\)/, "会话树应使用确定宽度（右对齐后不能靠两侧留白决定）");
  // 工具栏图标全在右侧，面板却从左边弹出会离触发它的按钮很远，
  // 而且和同样右对齐的会话历史不在一条线上。
  assert.match(tree, /left:\s*auto/, "工具栏面板应右对齐（left: auto）");
  assert.match(tree, /right:\s*12px/, "工具栏面板应贴右边缘 12px，与会话历史一致");

  // 2) 「当前行」统一：两处都用 color-mix 的淡主色底 + inset 左侧色条
  const ruleOf = (sel) => {
    const at = css.indexOf(sel);
    assert.ok(at > 0, `找不到规则 ${sel}`);
    return css.slice(at, css.indexOf("\n}", at));
  };
  for (const sel of [".tree-current {", ".history-row.selected {"]) {
    const body = ruleOf(sel);
    assert.match(body, /background:\s*color-mix\(in srgb, var\(--md-primary-text\) 18%/, `${sel} 应使用 18% 淡主色底`);
    assert.match(body, /box-shadow:\s*inset 3px 0 0 var\(--md-primary-text\)/, `${sel} 应有左侧 3px 色条`);
    assert.match(body, /font-weight:\s*600/, `${sel} 应加粗`);
  }
  // 历史列表不能再走 VS Code 的实色选中（那会让两个面板风格分裂）
  assert.ok(
    !/\.history-row\.selected\s*\{[^}]*vscode-list-activeSelectionBackground/.test(css),
    "会话历史不应再用 list-activeSelectionBackground",
  );

  // 3) 死 class：ChangesPanel 复用的是 .session-tree，`.changes-panel` 已无人使用
  assert.ok(!css.includes(".changes-panel"), "`.changes-panel` 是死代码，应已删除");
});

test("vue: jump-to-latest hides the pin card so it cannot hijack the scroll", async () => {
  // 用户反馈：点过「跳到最新」之后，再点吸顶卡跳转失败。
  //
  // 根因：`jumpToBottom()` 只设了 `stickToBottom`，没有开抑制窗口 ——
  // 平滑滚动要几百毫秒，这期间吸顶卡还挂着**滚动开始前**算出来的 id。
  // 用户在滚动途中点它，`jumpTo` 用**正在变化的 scrollTop** 算目标，
  // 算出来的是过期位置；滚动结束后贴底逻辑再一盖，看起来就是"点了没反应"。
  //
  // 现在两个跳转都走同一个抑制窗口：期间 `.float-user` 直接隐藏，
  // 滚动停稳（scrollend / 超时）后由 computeFloat 重新决定是否显示。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });

  const messages = [];
  for (let i = 0; i < 3; i += 1) {
    messages.push({ id: `u${i}`, role: "user", blocks: [{ kind: "text", text: `question ${i}` }] });
    messages.push({ id: `a${i}`, role: "assistant", blocks: [{ kind: "text", text: `answer ${i}` }], timestamp: 1 });
  }
  send({ type: "reset", messages });
  await tick();

  const wrap = doc().querySelector(".messages");
  const cards = [...doc().querySelectorAll(".user-card")];
  const TOPS = [0, 500, 1000];
  const scroll = trackScroll(wrap, 1100);
  Object.defineProperty(wrap, "scrollHeight", { value: 2000, configurable: true });
  Object.defineProperty(wrap, "clientHeight", { value: 400, configurable: true });
  wrap.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 0, width: 0, height: 400 });
  cards.forEach((card, i) => {
    card.getBoundingClientRect = () => ({
      top: TOPS[i] - scroll.get(),
      bottom: TOPS[i] + 50 - scroll.get(),
      left: 0, right: 0, width: 0, height: 50,
    });
  });

  // 1) 滚上去 → 吸顶卡出现
  wrap.scrollTop = 1100;
  wrap.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  await tick(250);
  assert.ok(doc().querySelector(".float-user"), "滚上去后应出现吸顶卡");

  // 2) 点「跳到最新」→ 吸顶卡必须立刻消失（不能留一个会劫持滚动的过期 id）
  doc().querySelector(".jump-bottom").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  // 离场过渡 150ms：过渡期间元素仍留在 DOM（带 float-leave-active），要等它结束
  await tick(220);
  assert.equal(doc().querySelector(".float-user"), null, "跳到底部期间吸顶卡必须隐藏");
  const landed2 = await settledScroll(scroll.get);
  assert.equal(Math.round(landed2), 2000, "应滚到底部");

  // 3) 滚动停稳：scrollend 解除抑制
  wrap.scrollTop = 2000;
  wrap.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  wrap.dispatchEvent(new dom.window.Event("scrollend", { bubbles: true }));
  await tick(120);

  // 4) 抑制解除后按位置重新计算：所有提问都完全滚出 → 仍会显示最后一条
  //    （`pickFloatIndex` 只在"下一条用户消息已进入视口"时抑制，这里没有下一条）
  const pin = doc().querySelector(".float-user");
  assert.ok(pin, "滚到底部后吸顶卡按位置重新出现");
  assert.match(pin.textContent ?? "", /question 2/);

  // 5) 这时点它必须真的跳过去（修好之后才有这个保证）
  pin.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  const landed3 = await settledScroll(scroll.get);
  assert.equal(Math.round(landed3), 1000 - 12, "应跳回该提问（1000 - 12px 留白）");
});

test("vue: just-unmounted anchors fall back to a DOM lookup", async () => {
  // `jumpTo` 原来只查 `anchorEls` 注册表，查不到就静默 return ——
  // 用户看到的是"点了没反应"，也没有任何日志。现在退回 DOM 查询 + 留痕。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  send({
    type: "reset",
    messages: [
      { id: "u1", role: "user", blocks: [{ kind: "text", text: "q" }] },
      { id: "a1", role: "assistant", blocks: [{ kind: "text", text: "a" }], timestamp: 1 },
      { id: "u2", role: "user", blocks: [{ kind: "text", text: "q2" }] },
      { id: "a2", role: "assistant", blocks: [{ kind: "text", text: "a2" }], timestamp: 2 },
    ],
  });
  await tick();

  const wrap = doc().querySelector(".messages");
  const scroll = trackScroll(wrap, 600);
  Object.defineProperty(wrap, "scrollHeight", { value: 1200, configurable: true });
  Object.defineProperty(wrap, "clientHeight", { value: 400, configurable: true });
  wrap.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 0, width: 0, height: 400 });
  // 两条用户消息都要给位置：吸顶卡显示的是**最后一条**完全滚出的
  const TOPS = { u1: 0, u2: 300 };
  for (const [id, top] of Object.entries(TOPS)) {
    const card = doc().querySelector(`.user-card[id="anchor-${id}"]`);
    assert.ok(card, `缺少锚点 ${id}`);
    card.getBoundingClientRect = () => ({
      top: top - wrap.scrollTop, bottom: top + 40 - wrap.scrollTop,
      left: 0, right: 0, width: 0, height: 40,
    });
  }

  // 直接点吸顶卡（目标比当前 scrollTop 小，且被 clamp 在可滚动范围内）
  const pin = doc().querySelector(".float-user");
  assert.ok(pin, "应显示吸顶卡");
  pin.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await settledScroll(scroll.get);

  assert.equal(Math.round(scroll.get()), 300 - 12, "目标 = 锚点位置 - 12px 留白");
  assert.ok(scroll.get() <= 1200 - 400, "目标不应超出可滚动范围");
});

test("css: content-visibility only sits on the row container, not inside it", () => {
  // 用户截图：工具卡"上下留白宽度不一致"（文字下方多出一大块空白）。
  //
  // 根因：`content-visibility: auto` 也加在了 `.tool-card` / `.thought` 上。
  // 被跳过渲染时高度取 `contain-intrinsic-size` 的估算值 56px，加 8px padding = 64px，
  // 而收起态内容只有 32px —— 下方凭空多出 32px。
  //
  // `.tl-row` 已经包住整行内容，跳过一行就等于跳过了里面的卡片/思考块，
  // 所以只保留容器这一层既能拿到性能收益，又不会被内部元素的高度差异坑到。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  // 同一个选择器在文件里出现多次（布局一处、视觉一处），要全部收集起来看
  const rulesOf = (sel) => {
    const out = [];
    const needle = sel + " {";
    let at = flat.indexOf(needle);
    while (at >= 0) {
      const prev = at === 0 ? "\n" : flat[at - 1];
      if (prev === "\n") out.push(flat.slice(at, flat.indexOf("\n}", at)));
      at = flat.indexOf(needle, at + 1);
    }
    assert.ok(out.length, `找不到规则 ${sel}`);
    return out;
  };
  const joined = (sel) => rulesOf(sel).join("\n");

  assert.match(joined(".tl-row"), /content-visibility:\s*auto/, "行容器应保留 content-visibility");
  for (const sel of [".tool-card", ".thought"]) {
    assert.ok(
      !/content-visibility/.test(joined(sel)),
      `${sel} 不应带 content-visibility（估算高度与展开态差太远，会留下空白）`,
    );
  }

  // 估算高度要接近真实行高（文本行 ~22px、带工具卡的行 ~52px），56px 偏大
  const m = /contain-intrinsic-size:\s*auto\s+(\d+)px/.exec(joined(".tl-row"));
  assert.ok(m, ".tl-row 应给出 contain-intrinsic-size");
  assert.ok(Number(m[1]) <= 48, `估算高度 ${m[1]}px 偏大，会让滚动时位置跳动`);
});

test("css: collapsed sections resolve to zero height, not to their min-content", () => {
  // 用户截图：工具卡「上部空白比下部空白小」。
  //
  // 根因是 `grid-template-rows: 0fr` 的隐含最小值是 `auto`
  // （等价于 `minmax(auto, 0fr)`）—— grid 行会被子元素的**最小内容高度**撑开。
  // 实测：工具卡收起时 `.tool-body-wrap` 仍有 6px（`.io-card` 的边框 + padding 贡献），
  // 卡片下方就凭空多 6px（量出来 gapAbove 7 / gapBelow 13）。
  //
  // 写 `minmax(0, ...)` 才是真正的 0：修复后 gapAbove 7 / gapBelow 7，bodyWrap 高 0。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  const rulesOf = (sel) => {
    const out = [];
    const needle = sel + " {";
    let at = flat.indexOf(needle);
    while (at >= 0) {
      const prev = at === 0 ? "\n" : flat[at - 1];
      if (prev === "\n") out.push(flat.slice(at, flat.indexOf("\n}", at)));
      at = flat.indexOf(needle, at + 1);
    }
    assert.ok(out.length, `找不到规则 ${sel}`);
    return out;
  };
  const joined = (sel) => rulesOf(sel).join("\n");

  // 收起态：两条规则（thought / tool）共享同一个声明块，必须都是 minmax(0, 0fr)
  const base = flat.slice(flat.indexOf(".thought-body,\n.tool-body-wrap {"));
  const decl = base.slice(0, base.indexOf("\n}"));
  assert.match(decl, /grid-template-rows:\s*minmax\(0,\s*0fr\)/, "收起态必须是 minmax(0, 0fr)");

  const openAt = flat.indexOf(".thought.open .thought-body,\n.tool-body-wrap.open {");
  assert.ok(openAt > 0, "找不到展开态规则");
  const openDecl = flat.slice(openAt, flat.indexOf("\n}", openAt));
  assert.match(openDecl, /grid-template-rows:\s*minmax\(0,\s*1fr\)/, "展开态必须是 minmax(0, 1fr)");

  // 全文件不应再有裸的 `0fr` / `1fr`（会被 min-content 撑开）
  assert.ok(!/grid-template-rows:\s*(0fr|1fr)\s*;/.test(flat), "不应再出现裸的 0fr / 1fr");
});

test("vue: a jump near the bottom does not get pulled back down", async () => {
  // 用户反馈：点吸顶卡后「往上滚了一点，又向下弹回去」。
  //
  // 根因：`decideScroll` 有一条"只要不是向上滚、且离底 < 80px 就 resume"的规则
  // （原意是让程序化贴底自己恢复跟随）。平滑滚动的**最后一帧** top 与上一帧相同，
  // 于是 `scrolledUp=false`；如果跳转目标离底部不到 80px，这一帧就被判成 resume
  // → `stickToBottom` 变回 true → 下一条消息/工具更新立刻把视图拉回底部。
  //
  // 这组数字是特意构造的：跳转后 distToBottom = 1200-738-400 = 62px < 80px 阈值。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  send({
    type: "reset",
    messages: [
      { id: "u0", role: "user", blocks: [{ kind: "text", text: "q0" }] },
      { id: "a0", role: "assistant", blocks: [{ kind: "text", text: "a0" }], timestamp: 1 },
      { id: "u1", role: "user", blocks: [{ kind: "text", text: "q1" }] },
      { id: "a1", role: "assistant", blocks: [{ kind: "text", text: "a1" }], timestamp: 2 },
    ],
  });
  await tick();

  const wrap = doc().querySelector(".messages");
  let scrollAssigns = 0;
  let top = 790;
  Object.defineProperty(wrap, "scrollHeight", { value: 1200, configurable: true });
  Object.defineProperty(wrap, "clientHeight", { value: 400, configurable: true });
  Object.defineProperty(wrap, "scrollTop", {
    get: () => top,
    set: (v) => { scrollAssigns += 1; top = v; },
    configurable: true,
  });
  wrap.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 0, width: 0, height: 400 });
  const TOPS = { u0: 0, u1: 750 };
  for (const [id, t] of Object.entries(TOPS)) {
    const card = doc().querySelector(`.user-card[id="anchor-${id}"]`);
    card.getBoundingClientRect = () => ({
      top: t - top, bottom: t + 40 - top,
      left: 0, right: 0, width: 0, height: 40,
    });
  }

  // 滚到 790：u1 完全滚出 → 吸顶卡显示 u1
  top = 790;
  wrap.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  await tick(250);
  const pin = doc().querySelector(".float-user");
  assert.ok(pin, "应显示吸顶卡");

  pin.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await settledScroll(() => top);
  assert.equal(Math.round(top), 750 - 12, "应滚到该提问（750 - 12px 留白）");

  // 跳转结束时距底部只有 62px（1200 - 738 - 400），远小于 80px 阈值。
  // 如果收尾时让 `decideScroll` 去猜，最后几帧"既不上也不下"会被判成 resume，
  // 于是一次内容更新就把视图拉回底部。
  //
  // 现在收尾是显式的：`suppressFloat(followAfter: boolean)` 直接指定
  // "跳转结束后是否继续跟随"，`jumpTo` 传 false。这里验证它确实兜住了。
  send({ type: "toolStart", tool: { toolCallId: "t1", toolName: "bash", status: "done", output: "" } });
  await tick(250);
  assert.ok(
    top < 900,
    `跳转完成后不应被贴底拉回（当前 ${top}，scrollHeight 是 1200）`,
  );
  assert.ok(scrollAssigns > 0, "动画应当逐帧写过 scrollTop");
});

test("vue: after a pin-card jump the jump-to-latest button appears", async () => {
  // 用户反馈：点吸顶卡之后，「跳到最新」按钮没出现。
  //
  // 根因是我上一轮的修复写早了：`onScroll` 在跳转抑制期间直接 `return`，
  // 把 `showJump` 的更新也一起跳过了 —— 但这个显隐是**纯视觉**的，
  // 必须跟着滚动实时更新，否则用户滚到上面却没有回底部的入口。
  //
  // 复现场景要和用户一致：**从底部开始**（此刻按钮是隐藏的），
  // 底部时最后一条提问已经滚出 → 吸顶卡可见；点它跳到上方 → 按钮必须出现。
  const { send, doc, dom } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", sessionName: "s" });
  send({
    type: "reset",
    messages: [
      { id: "u0", role: "user", blocks: [{ kind: "text", text: "q0" }] },
      { id: "a0", role: "assistant", blocks: [{ kind: "text", text: "a0" }], timestamp: 1 },
      { id: "u1", role: "user", blocks: [{ kind: "text", text: "q1" }] },
      { id: "a1", role: "assistant", blocks: [{ kind: "text", text: "a1" }], timestamp: 2 },
    ],
  });
  await tick();

  const wrap = doc().querySelector(".messages");
  let top = 1200;                       // 底部：1600 - 400
  wrap.scrollTo = (o) => { top = o.top; };
  Object.defineProperty(wrap, "scrollHeight", { value: 1600, configurable: true });
  Object.defineProperty(wrap, "clientHeight", { value: 400, configurable: true });
  Object.defineProperty(wrap, "scrollTop", {
    get: () => top,
    set: (v) => { top = v; },
    configurable: true,
  });
  wrap.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 0, width: 0, height: 400 });
  const TOPS = { u0: 0, u1: 800 };
  for (const [id, t] of Object.entries(TOPS)) {
    const card = doc().querySelector(`.user-card[id="anchor-${id}"]`);
    card.getBoundingClientRect = () => ({
      top: t - top, bottom: t + 40 - top, left: 0, right: 0, width: 0, height: 40,
    });
  }

  wrap.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  await tick(250);

  // 底部：按钮隐藏，但最后一条提问已滚出 → 吸顶卡可见
  assert.equal(doc().querySelector(".jump-bottom"), null, "在底部时不应显示「跳到最新」");
  const pin = doc().querySelector(".float-user");
  assert.ok(pin, "底部时吸顶卡仍显示最后一条提问");

  // 点吸顶卡 → 跳到 788，距底部 412px
  pin.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await settledScroll(() => top);
  assert.equal(Math.round(top), 788, "应滚到目标提问");

  // 跳转期间（jumpSuppress 仍为 true）的滚动也必须更新按钮显隐
  wrap.dispatchEvent(new dom.window.Event("scroll", { bubbles: true }));
  await tick(80);
  assert.ok(
    doc().querySelector(".jump-bottom"),
    "跳转后远离底部时「跳到最新」必须出现（不能因为抑制窗口被跳过）",
  );
});

test("css: the pin card animates in and out instead of popping", async () => {
  // 用户反馈：「jump to latest 的动画有点生硬」。
  //
  // 原来是只有进场动画（`animation: float-user-in`），消失靠 `v-if` 直接摘掉 ——
  // 点「跳到最新」时卡片"啪"地不见。现在用 `<Transition name="float">`，进出都有过渡。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const vue = fs.readFileSync(path.join(root, "src", "webview-vue", "App.vue"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  assert.match(vue, /<Transition name="float">/, "吸顶卡应包在 Vue Transition 里");
  for (const cls of [".float-enter-active", ".float-leave-active"]) {
    const at = flat.indexOf(cls + " {");
    assert.ok(at > 0, `缺少 ${cls}`);
    const body = flat.slice(at, flat.indexOf("\n}", at));
    assert.match(body, /transition:/, `${cls} 应有过渡`);
    assert.match(body, /var\(--md-ease-/, `${cls} 曲线必须走 token`);
  }
  // 进入 / 离开用不同曲线：进 emphasized-decelerate（落得稳）、出 accelerate（收得干脆）
  assert.match(flat.slice(flat.indexOf(".float-enter-active {")), /^[\s\S]{0,200}emphasized-decelerate/);
  const leaveAt = flat.indexOf(".float-leave-active {");
  assert.match(flat.slice(leaveAt, leaveAt + 260), /emphasized-accelerate/, "离场应更快更干脆");

  // 旧的纯进场 keyframes 不应残留（会和 Transition 打架，导致进场播两遍）
  assert.ok(!flat.includes("@keyframes float-user-in"), "旧的 float-user-in 应已删除");
});

test("css: bars outside the transcript align with the message column", () => {
  // 用户截图：「2 files changed this run」这个按钮戳出了时间线。
  //
  // 变更条 / 通知 / 队列都挂在消息区**外面**（App 的直接子元素），
  // 拿不到 `.messages` 的 padding，得自己对齐。消息内容列在 **48px**：
  //   `.messages` 的 padding-left 24 + 时间线轨道 14 + 行内 gap 10 = 48
  // 原来写 12px，比工具卡靠左 36px。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  const rulesOf = (sel) => {
    const out = [];
    const needle = sel + " {";
    let at = flat.indexOf(needle);
    while (at >= 0) {
      const prev = at === 0 ? "\n" : flat[at - 1];
      if (prev === "\n") out.push(flat.slice(at, flat.indexOf("\n}", at)));
      at = flat.indexOf(needle, at + 1);
    }
    assert.ok(out.length, `找不到规则 ${sel}`);
    return out;
  };

  // 三条共用一组选择器给左边距
  const groupAt = flat.indexOf(".changed-files,\n.notices,\n.queue-bar {");
  assert.ok(groupAt > 0, "缺少状态条的共用左边距规则");
  const group = flat.slice(groupAt, flat.indexOf("\n}", groupAt));
  assert.match(group, /padding-left:\s*48px/, "共用规则应把左边距设为 48px");

  for (const sel of [".changed-files", ".notices", ".queue-bar"]) {
    const rules = rulesOf(sel);
    // **最后一条**不能再用整体 `padding:` 简写 ——
    // 之前就是 skin 段的 `padding: 4px 12px` 把 48px 顶掉的，
    // 它排在基础层之后，靠顺序取胜。
    const last = rules[rules.length - 1];
    assert.ok(
      !/^\s*padding:\s/m.test(last),
      `${sel} 最后一条规则不应使用整体 padding 简写（会覆盖左边距）：${last.trim().split("\n").slice(0, 2).join(" ")}`,
    );
  }
});

test("queue chips: each one can be deleted without clearing the rest", () => {
  // 用户反馈：steer / follow-up 列表「不要一次全清除」。
  // 以前只有一个 Clear 按钮，排了三条只想撤中间那条也得全清。
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "QueueBar.vue"), "utf8");

  // 1) 每条 chip 有自己的删除按钮，走 removeQueued（不是 clearQueue）
  assert.match(src, /class="queue-drop"/, "chip 里要有单条删除按钮");
  assert.match(src, /type: 'removeQueued'|type: "removeQueued"/, "点 × 应发 removeQueued");
  assert.match(src, /aria-label/, "图标按钮必须有 aria-label");
  // 2) Clear all 仍然保留（批量清空是合法需求）
  assert.match(src, /type: 'clearQueue'|type: "clearQueue"/, "Clear all 仍应发 clearQueue");

  // 3) index 必须是**该队列内**的下标。合并列表的下标会删错人 ——
  //    steer[0] 和 followUp[0] 在合并列表里是 0 和 1，宿主拿 1 去 filter steering 就错了。
  assert.match(src, /queue\.steering\.map\(\(entry, index\)/, "steering 的下标要单独保留");
  assert.match(src, /queue\.followUp\.map\(\(entry, index\)/, "followUp 的下标要单独保留");
  assert.match(src, /index:\s*it\.index/, "发出去的必须是队列内下标");
  assert.ok(
    !/v-for="\(it,\s*i\)/.test(src),
    "模板不应用合并列表的下标 —— 那会把 steer[0] 和 followUp[0] 混为一谈",
  );

  // 4) kind 的值必须和 pi 的 streamingBehavior 一致（"steer" / "followUp"）
  assert.match(src, /kind: "steer" as const/, 'kind 应为 "steer"');
  assert.match(src, /kind: "followUp" as const/, 'kind 应为 "followUp"');
});

test("css: queue chip truncates its text but keeps the delete button visible", () => {
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  // chip 是 flex 容器：kind 前缀 + 可省略的正文 + ×
  const chipAt = flat.indexOf(".queue-chip {");
  const chip = flat.slice(chipAt, flat.indexOf("\n}", chipAt));
  assert.match(chip, /display:\s*inline-flex/);
  // ⚠️ flex 子项默认 `min-width: auto`，不置 0 则 text-overflow 永不触发
  assert.match(chip, /min-width:\s*0/);

  // 省略号要落在正文上，不能落在整个 chip 上 ——
  // 否则 × 按钮会被一起裁掉
  const textAt = flat.indexOf(".queue-text {");
  assert.ok(textAt > 0, "缺少 .queue-text 规则");
  const text = flat.slice(textAt, flat.indexOf("\n}", textAt));
  assert.match(text, /text-overflow:\s*ellipsis/);
  assert.match(text, /overflow:\s*hidden/);

  // × 按钮不能被压缩（否则窄窗口下会被 flex 挤成 0 宽）
  const dropAt = flat.indexOf(".queue-drop {");
  assert.ok(dropAt > 0, "缺少 .queue-drop 规则");
  const drop = flat.slice(dropAt, flat.indexOf("\n}", dropAt));
  assert.match(drop, /flex-shrink:\s*0/);
  assert.match(drop, /width:\s*16px/);
  assert.match(drop, /height:\s*16px/);
});

test("notices: every notice can be dismissed, and ttl ones expire on their own", () => {
  // 用户反馈：压缩上下文的提示常驻不消失 ——「要么自动关闭要么提供关闭的方式」。
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "Notices.vue"), "utf8");

  // 1) 每条 notice 都带 × 按钮，图标按钮必须有 aria-label
  assert.match(src, /class="notice-dismiss"/, "notice 要有关闭按钮");
  assert.match(src, /aria-label="Dismiss notice"/, "图标按钮必须有 aria-label");
  assert.match(src, /emit\('dismiss'|emit\("dismiss"/, "点 × 要冒泡给父组件");

  // 2) ttl 自动消失：必须起定时器并在销毁时清理（否则会对着已卸载的组件 emit）
  assert.match(src, /setTimeout\(/, "ttl 应起定时器");
  assert.match(src, /n\.ttl/, "应读取 notice 上的 ttl");
  assert.match(src, /onBeforeUnmount/, "组件卸载时要清掉定时器");

  // 3) 宿主侧：compaction 的两条通知共用 key（替换而非叠加），成功的带 ttl
  const host = fs.readFileSync(path.join(root, "src", "host", "controller.ts"), "utf8");
  const compaction = host.slice(host.indexOf('case "compaction_start"'), host.indexOf('case "auto_retry_start"'));
  // 4 处实际代码（start + end 的三个分支）+ 1 处在注释里
  assert.ok(
    (compaction.match(/key: "compaction"/g) ?? []).length >= 4,
    "compaction_start + end 的三个分支都要带同一个 key",
  );
  assert.match(compaction, /ttl: 8000/, "成功的 compaction 结果应自动消失");
});

test("css: the notice dismiss button sits next to the text, not at the far edge", () => {
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  const at = flat.indexOf(".notice-text {");
  assert.ok(at > 0, "缺少 .notice-text 规则");
  const rule = flat.slice(at, flat.indexOf("\n}", at));
  // 只看声明、跳过注释 —— 规则里那段注释本身就写着「不要 flex: 1」，会误伤自己
  const decls = rule
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith("/*") && !t.startsWith("*") && !t.startsWith("//");
    })
    .join("\n");
  // ⚠️ 踩过一次：写 `flex: 1` 会把 × 推到容器最右边，短提示的 × 离文字隔一大段空白。
  assert.ok(!/flex:\s*1\b/.test(decls), ".notice-text 不能用 flex: 1（会把 × 推到最右边）");

  const dismissAt = flat.indexOf(".notice-dismiss {");
  assert.ok(dismissAt > 0, "缺少 .notice-dismiss 规则");
  const dismiss = flat.slice(dismissAt, flat.indexOf("\n}", dismissAt));
  assert.match(dismiss, /flex-shrink:\s*0/, "× 不能被文字挤没");
  assert.match(dismiss, /16px/, "× 的可点区域至少 16px");
});

test("assistant actions: the copy button hugs the last text row, not the message tail", () => {
  // 用户连续两次截图反馈「为什么这儿有一个复制按钮」。
  //
  // 真正的毛病不是「该不该显示」，而是**位置**：`.msg-actions` 原本挂在整条消息
  // 的末尾。当消息结构是「文字 → 工具卡」时（模型先说明再调工具，很常见），
  // 按钮就跑到工具卡下方，隔着一段空白悬在那里，看起来像凭空出现。
  //
  // 现在它渲染在 TimelineRow 内部、且只挂到最后一段正文那一行（`i === lastTextIdx`）。
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "MessageRow.vue"), "utf8");

  assert.match(
    src,
    /i === lastTextIdx && !message\.streaming && \(copyText \|\| canRetry\)/,
    "复制/重试行应绑定在最后一段正文所在的行上",
  );

  // 只应有一个 `.msg-actions`（用户消息那个是 `msg-actions user-actions`），
  // 且必须出现在 `</TimelineRow>` **之前** —— 之后就是消息末尾了。
  const plain = src.match(/class="msg-actions"/g) ?? [];
  assert.equal(plain.length, 1, "助手消息只应有一处 msg-actions");
  const at = src.indexOf('class="msg-actions"');
  const tlEnd = src.lastIndexOf("</TimelineRow>");
  assert.ok(at > 0 && at < tlEnd, "msg-actions 必须在 TimelineRow 内部，不能在消息末尾");
});

test("css: assistant actions inside tl-content must not double-indent", () => {
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  const at = flat.indexOf(".assistant-msg .msg-actions {");
  assert.ok(at > 0, "缺少 .assistant-msg .msg-actions 规则");
  const rule = flat.slice(at, flat.indexOf("\n}", at));
  const decls = rule
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith("/*") && !t.startsWith("*");
    })
    .join("\n");

  // `.tl-content` 的左边缘已经在 rail 右侧 24px（14 + 10 gap），
  // 再补 margin-left 就是双重缩进。
  assert.ok(!/margin:[^;]*\s24px/.test(decls), ".msg-actions 在 tl-content 内不应再补 24px 左边距");
});

test("queue chips: render thumbnails for attached images", () => {
  // 用户反馈：follow-up / steer 里放了图片「看不了」。
  // pi 的 queue_update 只回传文本，图片是宿主按入队顺序补回来的（QueuedMessage.images），
  // chip 必须把它画出来 —— 否则「只粘一张图」的消息在待发送列表里什么都没有。
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "QueueBar.vue"), "utf8");

  assert.match(src, /class="queue-thumb"/, "chip 里要有图片缩略图");
  assert.match(src, /entry\.images/, "应读取条目上的 images");
  assert.match(src, /data:image|data:\$\{|dataUrlOf/, "缩略图要用 data URL 渲染");
  // 点缩略图能看大图（复用 ImageLightbox）
  assert.match(src, /ImageLightbox/, "应能点开大图预览");
  assert.match(src, /preview\s*=/, "点缩略图要设置预览状态");

  // 只有 mimeType、没有 base64 时不能画出破图，要退回图标占位
  assert.match(src, /v-else[^>]*Icon|Icon v-else/, "没有图片数据时应显示占位图标");
});

test("css: the queue thumbnail is a fixed-size square that cannot be squeezed", () => {
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");
  const at = flat.indexOf(".queue-thumb {");
  assert.ok(at > 0, "缺少 .queue-thumb 规则");
  const rule = flat.slice(at, flat.indexOf("\n}", at));
  assert.match(rule, /flex-shrink:\s*0/, "窄窗口下缩略图不能被文字挤没");
  assert.match(rule, /width:\s*16px/);
  assert.match(rule, /height:\s*16px/);
});

test("css: the header bar stays close to the size of a VS Code title bar", () => {
  // 用户截图反馈：头部「高度太大，挤占内容显示区域」。
  // 原来 `min-height: 56px` —— 那是按 M3 的 small top app bar（64dp）来的移动端尺寸。
  // 桌面上面板本来就不高，VS Code 自己的编辑器 tab 栏才 35px 左右。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  // 取**最后一条** .header 规则（skin 段覆盖基础层）
  const rules = [];
  let at = flat.indexOf(".header {");
  while (at >= 0) {
    const prev = at === 0 ? "\n" : flat[at - 1];
    if (prev === "\n") rules.push(flat.slice(at, flat.indexOf("\n}", at)));
    at = flat.indexOf(".header {", at + 1);
  }
  assert.ok(rules.length > 0, "找不到 .header 规则");

  const minHeights = rules
    .map((r) => /min-height:\s*(\d+)px/.exec(r))
    .filter(Boolean)
    .map((m) => Number(m[1]));
  // 生效的是最后声明的那个
  const effective = minHeights[minHeights.length - 1];
  assert.ok(effective != null, ".header 应显式声明 min-height");
  assert.ok(effective <= 40, `.header 高度应贴近 VS Code 标题栏（现在 ${effective}px，建议 ≤40）`);
  // 但也不能矮到把 32px 的 icon button 挤出去
  assert.ok(effective >= 32, `.header 至少要容下 32px 的 icon button（现在 ${effective}px）`);
});

test("css: the composer stays compact (the send button sets its height)", () => {
  // 用户反馈：「这一块也可以再压缩下高度」。
  //
  // 关键在 `.send-btn` —— 它是 `.composer-bar` 里最高的元素，直径直接决定整条的高度：
  //   40px 按键 → 51px 工具条 + 34px 输入区 = 90px 的 composer
  //   32px 按键 → 39px 工具条 + 30px 输入区 = 74px
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  /** 取某个选择器**最后一条**规则（skin 段覆盖基础层，判定要以它为准） */
  const lastRule = (sel) => {
    const rules = [];
    let at = flat.indexOf(sel + " {");
    while (at >= 0) {
      const prev = at === 0 ? "\n" : flat[at - 1];
      if (prev === "\n") rules.push(flat.slice(at, flat.indexOf("\n}", at)));
      at = flat.indexOf(sel + " {", at + 1);
    }
    assert.ok(rules.length > 0, `找不到 ${sel} 规则`);
    return rules[rules.length - 1];
  };

  const send = lastRule(".send-btn");
  const w = /width:\s*(\d+)px/.exec(send);
  const h = /height:\s*(\d+)px/.exec(send);
  assert.ok(w && h, ".send-btn 应显式声明宽高");
  assert.ok(Number(h[1]) <= 32, `发送键高度应 ≤32px（现在 ${h[1]}px，会把工具条撑高）`);
  assert.ok(Number(h[1]) >= 28, `发送键不能小于 28px（现在 ${h[1]}px，点击目标太小）`);

  const bar = lastRule(".composer-bar");
  const pad = /padding:\s*(\d+)px/.exec(bar);
  if (pad) assert.ok(Number(pad[1]) <= 3, `.composer-bar 上下内边距应 ≤3px（现在 ${pad[1]}px）`);

  const input = lastRule(".input");
  const ipad = /padding:\s*(\d+)px\s+\d+px\s+(\d+)px/.exec(input);
  if (ipad) {
    assert.ok(Number(ipad[1]) <= 7, `.input 上内边距应 ≤7px（现在 ${ipad[1]}px）`);
    assert.ok(Number(ipad[2]) <= 5, `.input 下内边距应 ≤5px（现在 ${ipad[2]}px）`);
  }
});

test("changed files: click opens a diff, the icon opens the file itself", () => {
  // 用户问：「点击后显示文件内容好，还是显示 diff 好？」
  //
  // 结论：默认 diff，但必须留一条「打开文件」的路。
  //   1. 列表标题是「N files changed this run」，语义是「这次改了什么」，
  //      diff 直接回答；打开完整文件时大文件里看不出哪几行是本次改的。
  //   2. VS Code 自己的 SCM 面板默认点击也是 diff（肌肉记忆）。
  //   3. 但 diff 改不了代码 —— 所以右侧留一个打开文件的图标入口。
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "ChangedFilesBar.vue"), "utf8");

  assert.match(src, /mode: 'diff'|mode: "diff"/, "点文件名应打开 diff");
  assert.match(src, /mode: 'file'|mode: "file"/, "应有一个直接打开文件的入口");
  assert.match(src, /aria-label/, "图标按钮必须有 aria-label");

  // 两个按钮各司其职：主按钮是文件名，次按钮是图标
  assert.match(src, /class="changed-item"/, "行主体是文件名按钮");
  assert.match(src, /class="changed-open"/, "右侧是「打开文件」按钮");
});

test("css: the open-file icon is visible without hovering (affordance)", () => {
  // 一开始写成 `opacity: 0`，只有 hover 整行才出现 —— 那样没人知道有这个入口。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");
  const at = flat.indexOf(".changed-open {");
  assert.ok(at > 0, "缺少 .changed-open 规则");
  const rule = flat.slice(at, flat.indexOf("\n}", at));
  const opacity = /opacity:\s*([\d.]+)/.exec(rule);
  assert.ok(opacity, ".changed-open 应显式声明 opacity");
  assert.ok(Number(opacity[1]) > 0, "图标默认不能完全透明（否则等于没有入口）");
  assert.ok(Number(opacity[1]) < 1, "但也不该和文件名抢注意力");

  // hover 底色画在行上，否则图标区域没有底色，整行看起来是断开的
  assert.match(flat, /\.changed-row:hover\s*\{[^}]*background/, "hover 底色应由 .changed-row 提供");
});

test("extension: creating a tab without a workspace falls back to lastCwd", () => {
  // 用户实测的 bug：VS Code 没打开文件夹时——
  //   1. 打开插件 → 能对话（buildFor 用 lastCwd 兜底建了会话）
  //   2. 关掉面板 → tab 连同会话被销毁
  //   3. 再打开插件 → 才弹「open a workspace folder first」
  //
  // 根因：`onTabAction` 的 newTab 分支只看 `workspaceFolders`，
  // 漏了 `buildFor` 里那套 lastCwd 兜底。两处逻辑现在共用 `resolveCwd()`。
  //
  // extension.ts 依赖 vscode API 没法单测，这里做静态断言。
  const src = fs.readFileSync(path.join(root, "src", "extension.ts"), "utf8");

  const start = src.indexOf('if (action.type === "newTab") {');
  assert.ok(start > 0, "找不到 onTabAction 的 newTab 分支");
  // 取到这个分支的结尾（下一个 else if）
  const end = src.indexOf('} else if (action.type === "switchTab") {', start);
  assert.ok(end > start, "newTab 分支结构变了，请更新这条测试");
  const branch = src.slice(start, end);

  assert.match(branch, /resolveCwd\(\)/, "newTab 必须走 resolveCwd()（含 lastCwd 兜底）");
  assert.ok(
    !/workspaceFolders\?\.\[0\]|workspaceFolders\?\.find/.test(branch),
    "newTab 不应直接读 workspaceFolders —— 那样空窗口下会误报「先打开文件夹」",
  );

  // resolveCwd 本身要同时考虑两件事
  assert.match(src, /resolveStartCwd\(\s*vscode\.workspace\.workspaceFolders,/, "resolveCwd 应以工作区为首选");
  assert.match(src, /radian\.lastCwd/, "resolveCwd 应读取 lastCwd 兜底");
});

test("session tree: fork / edit+resend / rewind show a busy state while they run", () => {
  // 用户反馈：点了 edit+resend，处理慢的时候「不知道是卡住了还是怎么回事儿」。
  //
  // 这三步都要走宿主的 `prompt(/vscode-nav)` + reload + tree 往返，timeout 60s。
  // 现在点击瞬间就把那一行切成 spinner（本地 dispatch，不等宿主回执）。
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "SessionTree.vue"), "utf8");

  assert.match(src, /busyId\?:/, "应接收 busyId prop");
  assert.match(src, /class="tree-busy"/, "处理中要有个可见的提示");
  assert.match(src, /class="tree-spinner"/, "要有旋转指示器");
  assert.match(src, /role="status"/, "状态变化要让读屏能听到");
  assert.match(src, /aria-live="polite"/);

  // 关键顺序：先 dispatch 本地动作（立刻变 spinner），再发消息给宿主
  const act = src.slice(src.indexOf("function act("), src.indexOf("function act(") + 600);
  assert.match(act, /dispatch\(\{ type: "sessionOpStart"/, "点击后应立刻进入处理中");
  assert.ok(
    act.indexOf("dispatch(") < act.indexOf("postSafe("),
    "必须先 dispatch 再 postSafe —— 宿主那边要 60s 才超时，等回执再显示就太晚",
  );
});

test("session tree: a 'go here' action rewinds without touching the input", () => {
  // 用户问：「edit+resend 后我想返回之前的内容，我该怎么做」。
  //
  // 答案：树里每条节点都有 `go here` —— 纯 rewind（不回填输入框）。
  // edit+resend 只是 rewind + prefill 原文，旧分支一直留在树里，点回去即可。
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "SessionTree.vue"), "utf8");
  assert.match(src, /act\('rewind'/, "应有 go here 按钮");
  assert.match(src, /type: "rewindTo"/, "go here 应发 rewindTo");
  // 当前节点不需要「回到这里」，否则按钮永远在（模板里节点变量是 row.node）
  assert.match(src, /v-if="row\.node\.id !== currentId"/, "当前节点不应显示 go here");

  const controller = fs.readFileSync(path.join(root, "src", "host", "controller.ts"), "utf8");
  // 签名随 summarize 开关扩了一个可选参数；默认必须是 false（不花 LLM 调用）
  assert.match(
    controller,
    /async rewindTo\(entryId: string, endId\?: string, summarize = false\)/,
    "宿主要有 rewindTo(entryId, endId, summarize = false)",
  );
  // editResend 复用 rewindTo，避免两套 rewind 逻辑漂移
  const editResend = controller.slice(controller.indexOf("async editResend("));
  // 允许直接 `return this.rewindTo(entryId)`（统一提示文案由 rewindTo 负责）
  assert.match(editResend.slice(0, 400), /this\.rewindTo\(entryId\)/, "editResend 应复用 rewindTo");
});

test("css: the tree spinner only animates transform", () => {
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  const at = flat.indexOf(".tree-spinner {");
  assert.ok(at > 0, "缺少 .tree-spinner 规则");
  const rule = flat.slice(at, flat.indexOf("\n}", at));
  assert.match(rule, /animation:/, "应该是动画而不是静态圈");
  assert.match(rule, /border-top-color:\s*currentColor/, "用 border 造环，不要额外元素");
  assert.match(rule, /flex-shrink:\s*0/, "不能被长标题挤扁");

  const kf = flat.slice(flat.indexOf("@keyframes tree-spin"), flat.indexOf("@keyframes tree-spin") + 200);
  assert.match(kf, /transform:\s*rotate\(360deg\)/, "关键帧只动 transform（不触发重排）");
  assert.ok(!/width|height|top:|left:/.test(kf), "旋转关键帧不应改尺寸或位置");
});

test("session tree: rewind does not create a checkpoint entry (summarize is opt-in)", () => {
  // 用户反馈：「点 go here 它新建了一个分支，节点还不是我点的那一个」。
  //
  // 根因是 bridge 里把 `navigateTree(target, { summarize: true })` 当成**默认**行为 ——
  // 带 summarize 时 pi 会在共同祖先下面 append 一个 `branch_summary` 条目
  // （旧代码还给它打了 `vscode-checkpoint` label），会话叶子落在那个摘要上，于是：
  //   · 用户点 4，看到的最新内容是 3 和它的回复（4 被折叠进摘要）；
  //   · 树里堆满 branch / vscode-checkpoint（截图里的缩进逐层加深）。
  //
  // pi 的 `sessionManager.branch(id)` 只做 `this.leafId = id`，**不创建任何条目** ——
  // 新分支只在「回退之后继续对话」时自然形成。这才是 rewind 的默认语义。
  //
  // 现在 summarize 仍然可达，但必须是**用户显式勾选**（`--summarize` flag），
  // 不能无条件 `{ summarize: true }`。
  const bridge = fs.readFileSync(path.join(root, "src", "bridge", "pi-vscode-bridge.ts"), "utf8");
  const at = bridge.indexOf('pi.registerCommand("vscode-nav"');
  assert.ok(at > 0, "找不到 vscode-nav 命令");
  const handler = bridge.slice(at, bridge.indexOf("ctx.ui.notify", at));
  // 去掉注释再断言 —— 注释本身就在解释这些规则，直接扫原文会误伤自己
  const code = handler
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  assert.ok(!/vscode-checkpoint/.test(code), "不该再给节点打 vscode-checkpoint 标签");
  // summarize 只能来自 flag，且必须是**条件**形式（默认 undefined）
  assert.match(code, /--summarize/, "summarize 只能通过显式 flag 触发");
  assert.match(
    code,
    /summarize \? \{ summarize: true \} : undefined/,
    "summarize 必须是条件开关，默认为 undefined（不能无条件开）",
  );
  assert.match(code, /ctx\.navigateTree\(target,/, "target 仍然是唯一的导航目标");

  // 树里也不显示 pi 的内部结构节点
  const controller = fs.readFileSync(path.join(root, "src", "host", "controller.ts"), "utf8");
  const treeFn = controller.slice(controller.indexOf("async tree()"), controller.indexOf("async tree()") + 6000);
  assert.ok(!/role: "branch"/.test(treeFn), "branch_summary / label 节点不应进入树（没有信息量，还把缩进逐层推深）");
});

test("session tree: 'go here' asks the host for the end of that turn", () => {
  // 树里只显示提问，「回到这里」必须带上 turnEndId，
  // 否则会话会停在提问本身、回答不见了
  const src = fs.readFileSync(path.join(root, "src", "webview-vue", "components", "SessionTree.vue"), "utf8");
  assert.match(src, /act\('rewind', row\.node\.id, row\.node\.turnEndId\)/, "go here 要传 turnEndId");
  assert.match(src, /endId: turnEndId/, "消息里要带上 endId");

  const protocol = fs.readFileSync(path.join(root, "src", "shared", "protocol.ts"), "utf8");
  assert.match(protocol, /turnEndId\?: string/, "树节点要有 turnEndId 字段");
});

test("fork also puts the prompt back in the input", () => {
  // 用户反馈：「fork 后输入框也没有回填」。
  //
  // pi 的 `runtimeHost.fork()` 返回 `selectedText`（那条提问的原文），
  // TUI 里紧接着 `editor.setText(result.selectedText ?? "")` —— 这个字段存在的
  // 唯一目的就是回填。以前这里是 `if (m.edit && text)`，只有 edit+resend 才回填。
  const src = fs.readFileSync(path.join(root, "src", "host", "chatViewProvider.ts"), "utf8");
  const at = src.indexOf('case "forkAt": {');
  assert.ok(at > 0, "找不到 forkAt 分支");
  const branch = src.slice(at, src.indexOf('case "rewindTo": {', at));
  // 去掉注释，避免注释里的 `if (m.edit && text)` 字样误伤
  const code = branch.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");

  assert.match(code, /if \(text\) this\.postTo\(id, \{ type: "prefill", text \}\)/, "fork 与 edit 都应回填原文");
  assert.ok(!/if \(m\.edit && text\)/.test(code), "不能只在 edit+resend 时回填 —— fork 也要");
});

test("session rename: title is clickable and commits to pi", () => {
  // 用户要「会话重命名」。pi 有 `set_session_name` RPC
  // （底层 `sessionManager.appendSessionInfo`，名字会写进会话文件），
  // 所以重启、历史列表、导出时都是同一个名字 —— 不是只存在 webview 里的临时状态。
  const app = fs.readFileSync(path.join(root, "src", "webview-vue", "App.vue"), "utf8");

  // 标题是可点的按钮（有名字 / 没名字都能点）
  assert.match(app, /class="header-model"/, "标题应是可点元素");
  assert.match(app, /title="Rename this session"/, "要提示可重命名");
  assert.match(app, /Untitled session/, "没命名时也要能点进去命名");
  // 编辑态是 input，三种提交/取消方式
  assert.match(app, /class="header-rename"/, "编辑态用 input");
  assert.match(app, /@keydown\.enter\.prevent="commitRename"/, "Enter 提交");
  assert.match(app, /@keydown\.esc\.prevent="cancelRename"/, "Esc 取消");
  assert.match(app, /@blur="commitRename"/, "失焦也提交（不要让人以为改动丢了）");
  assert.match(app, /type: "renameSession"/, "提交应发 renameSession");

  const protocol = fs.readFileSync(path.join(root, "src", "shared", "protocol.ts"), "utf8");
  assert.match(protocol, /type: "renameSession"; name: string/, "协议里要有 renameSession");

  const controller = fs.readFileSync(path.join(root, "src", "host", "controller.ts"), "utf8");
  const at = controller.indexOf("async renameSession(");
  assert.ok(at > 0, "宿主要有 renameSession");
  const fn = controller.slice(at, at + 1200);
  assert.match(fn, /set_session_name/, "要走 pi 的 set_session_name（写进会话文件）");
  // 用户手动命过名之后，不要再被「首条提问自动命名」覆盖
  assert.match(fn, /this\.autoNamed = true/, "手动命名后要锁住自动命名");
  assert.match(fn, /onLabel\?\.\(clean\)/, "要同步更新标签页标题");
});

test("css: the rename input is wide enough to actually edit", () => {
  // `<input>` 不会按内容自适应。只写 `max-width: 30%` 时它会落在浏览器默认的
  // size=20 上，长标题编辑时只能看到前半截（截图验证：显示到「UI 布」就断了）。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");
  const at = flat.indexOf(".header-rename {");
  assert.ok(at > 0, "缺少 .header-rename 规则");
  const rule = flat.slice(at, flat.indexOf("\n}", at));
  // 跳过注释：这段注释本身就在解释「为什么不能只写 max-width」
  const decls = rule
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith("/*") && !t.startsWith("*") && !t.startsWith("//");
    })
    .join("\n");
  assert.match(decls, /width:\s*min\(/, "要给显式宽度（min() 防止窄面板溢出）");
  assert.ok(!/max-width:\s*30%/.test(decls), "不能只靠 max-width —— input 不会自适应内容");
});

test("empty window: the real working directory is shown instead of a promise about the workspace", async () => {
  // 场景（用户实测截图）：VS Code 没打开任何文件夹，直接点开 Radian。
  // 面板能开 —— `resolveStartCwd` 会用 `radian.lastCwd` 兜底建会话，pi 在那个
  // 旧目录里跑。但旧空态文案写死 “Pi runs in your workspace folder” ——
  // 这是句假话，而且用户完全看不到 pi 会改哪个项目。
  const { send, doc } = mountVue();
  await tick();

  send({
    type: "init",
    config: { autoAttachContext: true },
    state: "idle",
    // 反斜杠用 String.fromCharCode 拼，避免这个文件被 shell / python 二次转义吃掉
    cwd: ["E:", "old-project", "demo"].join(String.fromCharCode(92)),
    hasWorkspace: false,
  });
  await tick();

  const empty = doc().querySelector(".empty");
  assert.ok(empty, "空态应该渲染");
  assert.match(empty.textContent ?? "", /No folder open/, "空窗口下不能说 'your workspace folder'");
  assert.match(empty.textContent ?? "", /old-project/, "必须写出 pi 真正跑的目录");
  assert.ok(empty.querySelector(".empty-cwd"), "路径要有独立样式（等宽 + 底色）");

  // 提示条：空态文案只活到“第一条消息之前”，而风险发生在按发送键的那一刻，
  // 所以必须有一条常驻在输入框旁边的提示。
  const bar = doc().querySelector(".no-workspace");
  assert.ok(bar, "无工作区时要有常驻提示条");
  assert.match(bar?.textContent ?? "", /old-project/, "提示条也要写出真实目录");
  assert.ok(bar?.querySelector(".no-workspace-btn"), "要给出打开文件夹的入口");
});

test("empty window: nothing extra is shown when a workspace folder is open", async () => {
  // 有工作区时目录是用户自己选的、确定的 —— 再常驻一条“正在用你的文件夹”只会是噪音。
  const { send, doc } = mountVue();
  await tick();

  send({ type: "init", config: { autoAttachContext: true }, state: "idle", cwd: "E:\\proj", hasWorkspace: true });
  await tick();

  assert.equal(doc().querySelector(".no-workspace"), null, "有工作区时不该出现提示条");
  assert.match(doc().querySelector(".empty")?.textContent ?? "", /workspace folder/, "有工作区时保留原文案");
});

test("css: the no-folder bar shares the input box's horizontal padding", () => {
  // 截图验证过：两者用 96px（clamp 中段）时如果一边写 `24px` 就会错位。
  // `--composer-pad` 必须定义在 `.app` 上 —— `.no-workspace` 是 `.composer-wrap` 的
  // 兄弟节点，读不到对方的局部变量，只能各写一份 clamp()，改一处就会不同步。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");

  const appAt = flat.indexOf(".app {");
  assert.ok(appAt > 0, "缺少 .app 规则");
  const appRule = flat.slice(appAt, flat.indexOf("\n}", appAt));
  assert.match(appRule, /--composer-pad:\s*clamp\(/, "--composer-pad 必须定义在 .app 上供兄弟节点继承");

  const wrapAt = flat.indexOf(".composer-wrap {");
  const wrapRule = flat.slice(wrapAt, flat.indexOf("\n}", wrapAt));
  assert.ok(!/--composer-pad:/.test(wrapRule), ".composer-wrap 不该再重复定义这个变量");
  assert.match(wrapRule, /padding:[^;]*var\(--composer-pad\)/, ".composer-wrap 要用共享变量");

  const barAt = flat.indexOf(".no-workspace {");
  assert.ok(barAt > 0, "缺少 .no-workspace 规则");
  const barRule = flat.slice(barAt, flat.indexOf("\n}", barAt));
  assert.match(barRule, /margin:[^;]*var\(--composer-pad\)/, "提示条左右必须跟输入框对齐");
  assert.ok(!/margin:[^;]*\b24px\b/.test(barRule), "不能硬编码 24px —— 宽面板下 clamp 会给出 96px");
  // 长路径不能把按钮挤出去：flex 子项默认 min-width: auto，省略号永远不触发
  assert.match(flat, /\.no-workspace-text\s*\{[^}]*min-width:\s*0/s, ".no-workspace-text 需要 min-width: 0");
});

test("auth banner: no credentials shows a plain hint, with no action buttons", async () => {
  // 设计决定：认证这块**只提示，不做登录**。
  // 早期版本在 banner 上放 Sign in / Recheck，要复刻 pi 的登录流程
  // （选方式 → 选 provider → 浏览器/粘贴 key，需要真实 TTY），做出来比用户
  // 自己去终端跑 `pi` 再 `/login` 还绕。现在只把话讲清楚。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: { autoAttachContext: true }, state: "idle", model: "M", hasWorkspace: true });
  await tick();
  assert.equal(doc().querySelector(".banner"), null, "健康状态下不该有 banner");

  send({ type: "authStatus", status: "not_ready", provider: "deepseek", reason: "credentials_not_configured" });
  await tick();

  const banner = doc().querySelector(".banner");
  assert.ok(banner, "没凭证时要出现 banner");
  assert.ok(banner.classList.contains("banner-warn"), "认证问题用 warn 色，不是 error 红");
  const text = banner.textContent ?? "";
  assert.match(text, /deepseek has no credentials/, "要写出是哪个 provider");
  // 给出可执行的下一步：终端跑 pi，再 /login。光说“没凭证”等于没说。
  assert.match(text, /\/login/, "要告诉用户去 pi 里用 /login");
  assert.equal(banner.querySelectorAll("button").length, 0, "只提示，不放按钮");
});

test("auth banner: an unknown provider points at /model instead of /login", async () => {
  // 用户环境实测：`model.provider` 字面量就是 "unknown"，pi 自己都认不出。
  // 这种情况让他去登录是徒劳的（`pi auth login unknown` 只会报 Unknown provider），
  // 正确的下一步是在 pi 里重选模型。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "models",
    models: [{ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1", provider: "x" }],
    currentId: "deepseek-v4.1-flash-1017",
  });
  send({ type: "authStatus", status: "not_ready", provider: "unknown", reason: "provider_unknown" });
  await tick();

  const text = doc().querySelector(".banner")?.textContent ?? "";
  assert.ok(!/unknown (has|does)/i.test(text), `不能把字面量 unknown 当 provider 名读出来：${text}`);
  assert.ok(!text.includes("undefined"), `不能渲染出 undefined：${text}`);
  assert.match(text, /can't tell which provider/, "要说清楚是 pi 认不出 provider");
  assert.match(text, /\/model/, "引导去 /model 而不是 /login");
});

test("auth banner: zero providers and expired credentials get their own wording", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });

  send({ type: "authStatus", status: "not_ready", reason: "no_providers" });
  await tick();
  assert.match(doc().querySelector(".banner")?.textContent ?? "", /No provider configured/, "零 provider 要有独立文案");

  send({ type: "authStatus", status: "invalid", provider: "github", reason: "invalid_state" });
  await tick();
  const text = doc().querySelector(".banner")?.textContent ?? "";
  assert.match(text, /no longer valid/, "凭证过期要说清楚");
  assert.match(text, /github/, "要写出是哪个 provider");
});

test("auth banner: ready or inconclusive probes never show anything", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });

  send({ type: "authStatus", status: "ready", provider: "qwen", authType: "api_key" });
  await tick();
  assert.equal(doc().querySelector(".banner"), null, "探测通过就不该有任何提示");

  // `unknown` = 探测自身失败（pi 不在 / 超时 / 输出不是 JSON）。
  // 用户没做错任何事，绝不能因为“探测不出来”去敲他一记。
  send({ type: "authStatus", status: "unknown", provider: "qwen" });
  await tick();
  assert.equal(doc().querySelector(".banner"), null, "探测失败要静默");
});

test("auth banner: connection failure outranks auth", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({ type: "authStatus", status: "not_ready", provider: "qwen" });
  await tick();
  assert.ok(doc().querySelector(".banner-warn"), "先只有认证 banner");

  send({ type: "state", state: "error", detail: "pi crashed" });
  await tick();
  const banner = doc().querySelector(".banner");
  assert.ok(banner?.classList.contains("banner-error"), "连接错误应该接管 banner");
  assert.match(banner?.textContent ?? "", /pi crashed/);
  const buttons = [...banner.querySelectorAll("button")].map((b) => b.textContent?.trim());
  assert.deepEqual(buttons, ["Restart"], "连接错误才需要动作按钮");
});

test("css: the auth banner keeps its text inside a narrow panel", () => {
  // 认证文案很长（带 provider 名和指令），窄面板下靠这两个属性才不会撑破或裁掉。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");
  const bannerAt = flat.lastIndexOf(".banner {");
  const bannerRule = flat.slice(bannerAt, flat.indexOf("\n}", bannerAt));
  assert.match(bannerRule, /min-width:\s*0/, ".banner 需要 min-width: 0（column flex 子项不被 min-content 顶开）");
  assert.match(flat, /\.banner-text\s*\{[^}]*min-width:\s*0/s, ".banner-text 需要 min-width: 0");
  assert.match(flat, /\.banner-text\s*\{[^}]*overflow-wrap:\s*anywhere/s, "长 provider 名必须允许断行");
  // 登录功能移除后，这些样式不该再留着
  assert.ok(!/\.banner-spinner/.test(flat), ".banner-spinner 应随 Recheck 一起删除");
  assert.ok(!/\.banner-btn-quiet/.test(flat), ".banner-btn-quiet 应随次要按钮一起删除");
});

test("banner: pi not found offers the piPath setting, not a folder picker", () => {
  // 遗留 bug：`conn === "missing"`（找不到 pi）时按钮是 “Open Folder…” —— 那是
  // “没打开工作区”时代的文案。pi 找不到跟文件夹毫无关系，点它只会弹文件夹选择框。
  // 用户实际遇到的疑问就是「没装 pi 到底提示什么」。
  const { send, doc } = mountVue();
  return (async () => {
    await tick();
    send({
      type: "init",
      config: {},
      state: "missing",
      detail: "pi executable not found. Install pi (https://pi.dev) or set radian.piPath, then restart.",
      hasWorkspace: true,
    });
    await tick();

    const banner = doc().querySelector(".banner");
    assert.ok(banner, "找不到 pi 必须显示 banner");
    const text = banner.textContent ?? "";
    assert.match(text, /pi executable not found/, "文案要说清楚是找不到 pi");
    assert.match(text, /pi\.dev/, "要给出安装地址");
    assert.match(text, /radian\.piPath/, "要告诉用户可以手动指定路径");

    const buttons = [...banner.querySelectorAll("button")].map((b) => b.textContent?.trim());
    assert.deepEqual(buttons, ["Open settings"], "按钮应该打开设置，而不是选文件夹");
  })();
});

test("banner: a crashed pi still offers Restart", async () => {
  // 对照组：进程崩了要的是重启，跟打开设置无关
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "error", detail: "pi exited with code 1", hasWorkspace: true });
  await tick();
  const banner = doc().querySelector(".banner");
  assert.match(banner?.textContent ?? "", /pi exited with code 1/);
  const buttons = [...(banner?.querySelectorAll("button") ?? [])].map((b) => b.textContent?.trim());
  assert.deepEqual(buttons, ["Restart"]);
});

// ------------------------------------------------- 历史分页（load earlier）----

test("history paging: reset only carries a window, the rest is announced via total", async () => {
  // 以前 host 会 `messages.slice(-500)` 后**丢掉**其余部分，于是
  // 「Show earlier messages」永远翻不到最早（用户实测反馈）。现在 host 留着全部，
  // reset 只发一批，靠 total 告诉前端“上面还有多少”。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  const window = Array.from({ length: 500 }, (_, i) => ({
    id: "m" + i,
    role: "user",
    blocks: [{ kind: "text", text: "msg " + i }],
    timestamp: i,
  }));
  send({ type: "reset", messages: window, total: 4821 });
  await tick();

  const btn = [...doc().querySelectorAll("button")].find((b) => /Load earlier/.test(b.textContent ?? ""));
  assert.ok(btn, "还有未加载的历史时必须给出入口");
  assert.match(btn.textContent ?? "", /4321 more/, "要如实写出还剩多少条");
});

test("history paging: clicking Load earlier asks the host for the batch before the oldest id", async () => {
  const { send, doc, posted } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "reset",
    messages: [
      { id: "m100", role: "user", blocks: [{ kind: "text", text: "oldest loaded" }], timestamp: 1 },
      { id: "m101", role: "user", blocks: [{ kind: "text", text: "newer" }], timestamp: 2 },
    ],
    total: 900,
  });
  await tick();

  const btn = [...doc().querySelectorAll("button")].find((b) => /Load earlier/.test(b.textContent ?? ""));
  assert.ok(btn, "缺少按钮");
  // jsdom 的 Event 构造器要从同一个 window 拿，不能用 doc() 二次调用
  const view = doc().defaultView;
  btn.dispatchEvent(new view.Event("click", { bubbles: true }));
  await tick();

  const req = posted.find((m) => m.type === "loadEarlier");
  assert.ok(req, "必须向宿主请求更早的消息");
  // 用 id 而不是 offset：两边计数容易漂，id 查找是幂等的
  assert.equal(req.before, "m100", "要报“我手里最早的那条”");
});

test("history paging: prependMessages puts older messages on top without losing the rest", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "reset",
    messages: [{ id: "m5", role: "user", blocks: [{ kind: "text", text: "current oldest" }], timestamp: 5 }],
    total: 20,
  });
  await tick();

  send({
    type: "prependMessages",
    messages: [
      { id: "m3", role: "user", blocks: [{ kind: "text", text: "older A" }], timestamp: 3 },
      { id: "m4", role: "user", blocks: [{ kind: "text", text: "older B" }], timestamp: 4 },
    ],
  });
  await tick();

  const texts = [...doc().querySelectorAll(".user-text")].map((e) => e.textContent?.trim());
  assert.ok(texts.some((t) => t?.includes("older A")), "更早的消息要出现在列表里");
  assert.ok(texts.some((t) => t?.includes("current oldest")), "原有消息不能丢");
});

test("history paging: no Load button once everything is loaded", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  // total === messages.length → 已经到底
  send({
    type: "reset",
    messages: [{ id: "m1", role: "user", blocks: [{ kind: "text", text: "only" }], timestamp: 1 }],
    total: 1,
  });
  await tick();
  const btn = [...doc().querySelectorAll("button")].find((b) => /Load earlier/.test(b.textContent ?? ""));
  assert.equal(btn, undefined, "全部加载完就不该再有这个按钮");
});

test("history paging: discarding history is announced instead of silently swallowed", async () => {
  // 超过 host 内存上限（50000）才会真的丢。丢了就必须说 ——
  // 否则用户会像之前那样对着一个点不动的按钮猜。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "reset",
    messages: [{ id: "m1", role: "user", blocks: [{ kind: "text", text: "x" }], timestamp: 1 }],
    total: 50001,
    truncated: 1,
  });
  await tick();
  const note = doc().querySelector(".truncated-note");
  assert.ok(note, "被丢弃时必须有个告知条");
  assert.match(note.textContent ?? "", /discarded/, "要说清楚是被丢弃了");
});

// ------------------------------------------- 回合窗口 + 只看对话（A + B）----

/**
 * 造一批「工具密集」的消息：每个回合 = 1 条 user + N 条只带 toolcall 的 assistant。
 *
 * 这正是用户遇到的形态（实测一个 305 entry 的会话：
 * 25 user + 135 assistant + 144 toolResult）——
 * 按**条数**切窗口时这些工具行会把提问挤出视野。
 */
function toolHeavySession(turns, toolsPerTurn = 6) {
  const msgs = [];
  let n = 0;
  for (let t = 0; t < turns; t++) {
    msgs.push({
      id: "u" + t,
      role: "user",
      blocks: [{ kind: "text", text: "question " + t }],
      timestamp: n++,
    });
    for (let k = 0; k < toolsPerTurn; k++) {
      msgs.push({
        id: `a${t}_${k}`,
        role: "assistant",
        blocks: [{ kind: "toolcall", toolCallId: `t${t}_${k}`, toolName: "bash" }],
        timestamp: n++,
      });
    }
    msgs.push({
      id: "ans" + t,
      role: "assistant",
      blocks: [{ kind: "text", text: "answer " + t }],
      timestamp: n++,
    });
  }
  return msgs;
}

test("turn window: the window is counted in turns, so early prompts stay visible", async () => {
  // 用户原话：「我能看到的最老对话只有工具调用」。
  // 根因是窗口按消息条数切，而一条回合里有 6+ 条工具消息。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  const msgs = toolHeavySession(20); // 20 回合 × 8 条 = 160 条
  send({ type: "reset", messages: msgs, total: msgs.length });
  await tick();

  const texts = [...doc().querySelectorAll(".user-text")].map((e) => e.textContent?.trim());
  // 12 回合窗口 → 应该看到最后 12 个提问（question 8 … question 19）
  assert.ok(texts.includes("question 19"), "最新一回合要在");
  assert.ok(texts.includes("question 8"), `12 回合窗口应从 question 8 开始，实际看到：${texts.slice(0, 3).join(" | ")}`);
  assert.ok(!texts.includes("question 7"), "超出 12 回合的更早内容应被折叠");
  // 关键：窗口不能再被工具消息填满 —— 每个可见回合都必须带着自己的提问
  assert.ok(texts.length >= 12, `窗口内应至少有 12 个提问，实际 ${texts.length}`);
});

test("turn window: the button counts turns, not messages", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  const msgs = toolHeavySession(20);
  send({ type: "reset", messages: msgs, total: msgs.length });
  await tick();

  const btn = [...doc().querySelectorAll("button")].find((b) => /earlier turn/.test(b.textContent ?? ""));
  assert.ok(btn, "应该有一个展开更早回合的入口");
  // 20 回合 - 12 回合窗口 = 8
  assert.match(btn.textContent ?? "", /\b8 earlier turns\b/, `按钮文案要按回合计数：${btn.textContent}`);
});

test("turn window: expanding shows the remaining turns and hides the button", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  const msgs = toolHeavySession(20);
  send({ type: "reset", messages: msgs, total: msgs.length });
  await tick();

  const btn = [...doc().querySelectorAll("button")].find((b) => /earlier turn/.test(b.textContent ?? ""));
  const view = doc().defaultView;
  btn.dispatchEvent(new view.Event("click", { bubbles: true }));
  await tick();

  const texts = [...doc().querySelectorAll(".user-text")].map((e) => e.textContent?.trim());
  assert.ok(texts.includes("question 0"), "展开后最早的提问也要出现");
  assert.equal(
    [...doc().querySelectorAll("button")].some((b) => /earlier turn/.test(b.textContent ?? "")),
    false,
    "全部展开后按钮应该消失",
  );
});

test("conversation-only toggle: hides assistant messages that only carry a tool call", async () => {
  // 等价于 pi TUI 的 `app.tree.filter.noTools`。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({ type: "reset", messages: toolHeavySession(3, 4), total: 18 });
  await tick();

  const toolCards = () => doc().querySelectorAll(".tool-card").length;
  assert.ok(toolCards() > 0, "默认应该显示工具调用");

  const toggle = [...doc().querySelectorAll(".icon-btn")].find((b) => /conversation only|tool calls/i.test(b.getAttribute("title") ?? ""));
  assert.ok(toggle, "工具栏应该有「只看对话」开关");
  const view = doc().defaultView;
  toggle.dispatchEvent(new view.Event("click", { bubbles: true }));
  await tick();

  assert.equal(toolCards(), 0, "开启后工具卡应全部隐藏");
  // 但对话本身不能少
  const texts = [...doc().querySelectorAll(".user-text")].map((e) => e.textContent?.trim());
  assert.ok(texts.includes("question 0"), "提问要保留");
});

test("conversation-only toggle: keeps messages that mix text and tool calls", async () => {
  // 判据是「**全部** block 都是 toolcall」才隐藏 ——
  // 带正文的消息即使夹着工具调用也必须保留，否则会把用户要读的内容一起藏掉。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "reset",
    messages: [
      { id: "u0", role: "user", blocks: [{ kind: "text", text: "do it" }], timestamp: 1 },
      {
        id: "a0",
        role: "assistant",
        blocks: [
          { kind: "text", text: "let me check" },
          { kind: "toolcall", toolCallId: "t0", toolName: "bash" },
        ],
        timestamp: 2,
      },
      { id: "a1", role: "assistant", blocks: [{ kind: "toolcall", toolCallId: "t1", toolName: "bash" }], timestamp: 3 },
      { id: "a2", role: "assistant", blocks: [{ kind: "text", text: "done" }], timestamp: 4 },
    ],
    total: 4,
  });
  await tick();

  const toggle = [...doc().querySelectorAll(".icon-btn")].find((b) => /conversation only|tool calls/i.test(b.getAttribute("title") ?? ""));
  const view = doc().defaultView;
  toggle.dispatchEvent(new view.Event("click", { bubbles: true }));
  await tick();

  const body = doc().querySelector(".messages-inner")?.textContent ?? "";
  assert.match(body, /let me check/, "带正文的混合消息必须保留");
  assert.match(body, /done/, "纯文本回复当然保留");
});

test("conversation-only toggle: marked active so the state is visible", async () => {
  // 光换图标颜色不够（深色主题下两个前景色差别很小），要有底色 + aria-pressed。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  await tick();
  const toggle = [...doc().querySelectorAll(".icon-btn")].find((b) => /conversation only|tool calls/i.test(b.getAttribute("title") ?? ""));
  assert.equal(toggle.getAttribute("aria-pressed"), "false", "默认关");
  assert.equal(toggle.classList.contains("icon-btn-active"), false);

  const view = doc().defaultView;
  toggle.dispatchEvent(new view.Event("click", { bubbles: true }));
  await tick();
  const after = [...doc().querySelectorAll(".icon-btn")].find((b) => /conversation only|tool calls/i.test(b.getAttribute("title") ?? ""));
  assert.equal(after.getAttribute("aria-pressed"), "true");
  assert.ok(after.classList.contains("icon-btn-active"), "开启时要有可见的激活态");
});

// ------------------------------------------------- working 三态与计时 ----

test("working: says what it is waiting for, and for how long", async () => {
  /**
   * 用户反馈「发消息后 pi is working 要转很久才出现思考，工具跑完也一样」。
   * 实测（[timing] 日志）：pi 的 preflight 是 0ms、我们的 RPC 往返 3ms，
   * 延迟全在模型首 token（1.5~6.5 秒）。
   *
   * 那段等待改不了，但可以说清楚 —— 这组断言锁住两件事：
   *   1. 空转时是 "waiting for the model…"，不是笼统的 "pi is working…"
   *   2. 工具在跑时换成 "running <tool>…"
   *
   * （曾经还显示上下文规模，撤掉了：footer 的 ctx-meter 已有同一信息，
   *   而这里拿到的 contextTokens 是上一轮结束时的快照，等待期间是滞后的。）
   */
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  await tick();

  // ① 发送后、还没有任何内容 → 在等模型
  send({ type: "runState", running: true });
  await tick();
  let working = doc().querySelector(".working");
  assert.ok(working, "运行中要有指示器");
  assert.match(working.textContent ?? "", /waiting for the model/, "要说明是在等模型");

  // ② 有工具在跑 → 换成工具名
  send({
    type: "toolStart",
    tool: { toolCallId: "t1", toolName: "bash", args: { command: "ls" }, status: "running", output: "" },
  });
  await tick();
  working = doc().querySelector(".working");
  assert.match(working?.textContent ?? "", /running bash/, "工具运行时要说清是哪个工具");

  // ③ 工具结束 → 回到「等模型」
  send({ type: "toolEnd", toolCallId: "t1", status: "done", output: "", canDiff: false });
  await tick();
  working = doc().querySelector(".working");
  assert.match(working?.textContent ?? "", /waiting for the model/, "工具完成后是等模型，不是继续 working");

  // ④ 结束运行后整个指示器消失
  send({ type: "runState", running: false });
  await tick();
  assert.equal(doc().querySelector(".working"), null);
});

test("working: the elapsed seconds actually count up", async () => {
  // 3 秒能忍、30 秒不能 —— 但前提是用户看得见数字在动。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  await tick();
  send({ type: "runState", running: true });
  await tick();

  assert.equal(doc().querySelector(".working-elapsed"), null, "刚开始不显示 0s");

  // 组件每 250ms 跳一次，等 1.3 秒应该看到 ≥1s
  await new Promise((r) => setTimeout(r, 1300));
  const el = doc().querySelector(".working-elapsed");
  assert.ok(el, "超过 1 秒后要显示计时");
  assert.match(el.textContent ?? "", /^[1-9]\d*s$/, `应显示秒数，实际：${el.textContent}`);

  send({ type: "runState", running: false });
  await tick();
});

test("working: switching phase resets the timer (tool → model is a new wait)", async () => {
  // 用户关心的是「这一段还要多久」，不是整个任务的总时长。
  // 一次 90 秒但分 15 段的任务，显示「3s」比「47s」有用得多。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "toolStart",
    tool: { toolCallId: "t1", toolName: "bash", args: {}, status: "running", output: "" },
  });
  send({ type: "runState", running: true });
  await tick();

  await new Promise((r) => setTimeout(r, 1300));
  assert.ok(doc().querySelector(".working-elapsed"), "工具阶段先跑出秒数");

  // 工具结束 → 进入「等模型」阶段，计时必须归零重来
  send({ type: "toolEnd", toolCallId: "t1", status: "done", output: "", canDiff: false });
  await tick();
  assert.equal(doc().querySelector(".working-elapsed"), null, `换阶段后计时要从头开始，实际：${doc().querySelector(".working-elapsed")?.textContent}`);

  send({ type: "runState", running: false });
  await tick();
});

test("css: the working row keeps the state text readable when the panel is narrow", () => {
  // 三块内容（文案 + 秒数 + 上下文）在窄面板里必然挤，规则是：
  // 文案可省略、秒数保住、上下文最窄时整块隐藏。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");
  assert.match(flat, /\.working-label\s*\{[^}]*min-width:\s*0/s, "文案要允许收缩省略");
  assert.match(flat, /\.working-elapsed\s*\{[^}]*flex-shrink:\s*0/s, "秒数不能被挤掉");
  assert.match(flat, /\.working-elapsed\s*\{[^}]*tabular-nums/s, "等宽数字，否则 1s→11s 会抖");
  // 上下文规模已撤掉：那行不该再残留任何相关样式
  assert.ok(!/\.working-ctx/.test(flat), ".working-ctx 应随上下文显示一起删除");
});

// ------------------------------------------------- 长用户消息折叠 ----

/** 造一条超长的用户消息（默认 40 行） */
const longUserMsg = (id, lines = 40) => ({
  id,
  role: "user",
  blocks: [{ kind: "text", text: Array.from({ length: lines }, (_, i) => `line ${i + 1} of a very long paste`).join("\n") }],
  timestamp: 1,
});

test("long user messages collapse by default, with a button that says how much is hidden", async () => {
  // 用户截图反馈：贴一段长日志/代码就把视口占满，要滚很久才看得到回复。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({ type: "reset", messages: [longUserMsg("u1", 40)], total: 1 });
  await tick();

  const pre = doc().querySelector(".user-text");
  assert.ok(pre, "用户文本要渲染");
  assert.ok(pre.classList.contains("clamped"), "长消息默认折叠");

  const btn = [...doc().querySelectorAll("button")].find((b) => /Show full message/.test(b.textContent ?? ""));
  assert.ok(btn, "要有展开按钮");
  // 40 行 - 12 行可见 = 28 行被折起
  assert.match(btn.textContent ?? "", /28 more lines/, `按钮要说明藏了多少：${btn.textContent}`);
  assert.equal(btn.getAttribute("aria-expanded"), "false");
});

test("short user messages are never collapsed and have no toggle", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "reset",
    messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text: "a short question" }], timestamp: 1 }],
    total: 1,
  });
  await tick();

  assert.equal(doc().querySelector(".user-text")?.classList.contains("clamped"), false);
  assert.equal(
    [...doc().querySelectorAll("button")].some((b) => /Show full message|Collapse/.test(b.textContent ?? "")),
    false,
    "短消息不该有折叠按钮",
  );
});

test("a long single-line paste also collapses (character threshold)", async () => {
  // 有些人贴的是不带换行的超长单行（压缩过的 JSON、base64）—— 行数阈值抓不到它。
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({
    type: "reset",
    messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text: "x".repeat(1200) }], timestamp: 1 }],
    total: 1,
  });
  await tick();
  assert.ok(doc().querySelector(".user-text")?.classList.contains("clamped"), "单行超长也要折叠");
});

test("expanding a long user message reveals it and swaps the button label", async () => {
  const { send, doc } = mountVue();
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  send({ type: "reset", messages: [longUserMsg("u1", 40)], total: 1 });
  await tick();

  const view = doc().defaultView;
  const open = [...doc().querySelectorAll("button")].find((b) => /Show full message/.test(b.textContent ?? ""));
  open.dispatchEvent(new view.Event("click", { bubbles: true }));
  await tick();

  assert.equal(doc().querySelector(".user-text")?.classList.contains("clamped"), false, "展开后不再裁剪");
  const collapse = [...doc().querySelectorAll("button")].find((b) => b.textContent?.trim() === "Collapse");
  assert.ok(collapse, "按钮要变成 Collapse");
  assert.equal(collapse.getAttribute("aria-expanded"), "true");

  // 再点回去
  collapse.dispatchEvent(new view.Event("click", { bubbles: true }));
  await tick();
  assert.ok(doc().querySelector(".user-text")?.classList.contains("clamped"), "可以再次折叠");
});

test("searching inside a long message forces it open, so highlights are visible", async () => {
  // 折叠状态 + 搜索命中 = 用户搜到了却看不见，等于搜不到。
  const mountVueRef = mountVue();
  const { send, doc } = mountVueRef;
  await tick();
  send({ type: "init", config: {}, state: "idle", hasWorkspace: true });
  const msg = longUserMsg("u1", 40);
  msg.blocks[0].text = msg.blocks[0].text + "\nNEEDLE in the haystack";
  send({ type: "reset", messages: [msg], total: 1 });
  await tick();
  assert.ok(doc().querySelector(".user-text")?.classList.contains("clamped"), "默认仍是折叠的");

  // 真正按 Ctrl+F 并输入查询（`highlight` 是前端的 searchOpen + searchQuery 派生的，
  // 不是宿主消息 —— 所以这里走真实交互路径）
  const { dom } = mountVueRef;
  dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
  await tick();
  const input = doc().querySelector(".search-bar .history-input");
  assert.ok(input, "搜索框要打开");
  input.value = "NEEDLE";
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  const pre = doc().querySelector(".user-text");
  assert.equal(pre?.classList.contains("clamped"), false, "有搜索命中时必须展开");
});

test("css: the collapsed user bubble fades out instead of cutting off hard", () => {
  // `mask-image` 是"还有内容"的视觉暗示；直接用 overflow: hidden 会像"被截断"。
  const css = fs.readFileSync(path.join(root, "src", "webview-vue", "styles.css"), "utf8");
  const flat = css.replace(/\r\n/g, "\n");
  const at = flat.lastIndexOf(".user-text.clamped {");
  assert.ok(at > 0, "缺少 .user-text.clamped 规则");
  const rule = flat.slice(at, flat.indexOf("\n}", at));
  assert.match(rule, /max-height:\s*\d+px/, "要用固定高度裁切");
  assert.match(rule, /overflow:\s*hidden/, "要隐藏溢出部分");
  assert.match(rule, /mask-image:\s*linear-gradient/, "底部要渐隐，暗示还有内容");
  // 文本本身不能被裁：复制/搜索依赖完整内容
  assert.ok(!/text-overflow:\s*ellipsis/.test(rule), "不要用 ellipsis —— 那会暗示内容被丢弃");
});
