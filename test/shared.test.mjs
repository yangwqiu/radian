/**
 * 共享层单元测试：reducer / 搜索 / 补全解析 / 滚动判定。
 *
 * 为什么这批测试很关键：
 *   这些逻辑原本埋在视图组件里，只能靠 jsdom 间接验证。抽到 `src/webview-shared`
 *   后变成纯函数，可以逐条断言 —— 改视觉碰不到它们，改逻辑也不用起浏览器。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const outfile = path.join(here, "build", "shared.cjs");

// 共享层是纯 TS（不依赖 vscode / 任何 UI 框架 / DOM），用 esbuild 打成一个 CJS 直接 require
fs.mkdirSync(path.dirname(outfile), { recursive: true });
esbuild.buildSync({
  entryPoints: [path.join(root, "src", "webview-shared", "state.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: path.join(here, "build", "shared-state.cjs"),
  logLevel: "silent",
});
for (const mod of ["search", "mentions", "scroll", "tools", "permissionChoice", "markdown"]) {
  esbuild.buildSync({
    entryPoints: [path.join(root, "src", "webview-shared", `${mod}.ts`)],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: path.join(here, "build", `shared-${mod}.cjs`),
    logLevel: "silent",
  });
}

const state = await import(pathToFileURL(path.join(here, "build", "shared-state.cjs")).href);
const search = await import(pathToFileURL(path.join(here, "build", "shared-search.cjs")).href);
const mentions = await import(pathToFileURL(path.join(here, "build", "shared-mentions.cjs")).href);
const scroll = await import(pathToFileURL(path.join(here, "build", "shared-scroll.cjs")).href);
const toolsMod = await import(pathToFileURL(path.join(here, "build", "shared-tools.cjs")).href);
const markdownMod = await import(pathToFileURL(path.join(here, "build", "shared-markdown.cjs")).href);

const { initialState, reducer, patchMessage } = state;
const { searchMessages, nextHitIndex } = search;
const { parseMentionToken, parseSlashToken, filterCommands, pickCompletion } = mentions;
const { decideScroll, distanceToBottom, isNearBottom, BOTTOM_THRESHOLD_PX, pickFloatIndex } = scroll;
const { toolCommand, mergeToolArgs, toolFilePath } = toolsMod;

// ---------------------------------------------------------------- reducer ----

test("shared reducer: message lifecycle (start → delta → end)", () => {
  let s = reducer(initialState, {
    type: "messageStart",
    message: { id: "a1", role: "assistant", blocks: [], streaming: true },
  });
  assert.equal(s.messages.length, 1);

  s = reducer(s, { type: "delta", messageId: "a1", blockIndex: 0, kind: "text", delta: "he" });
  s = reducer(s, { type: "delta", messageId: "a1", blockIndex: 0, kind: "text", delta: "llo" });
  assert.deepEqual(s.messages[0].blocks, [{ kind: "text", text: "hello" }]);

  s = reducer(s, {
    type: "messageEnd",
    message: { id: "a1", role: "assistant", blocks: [{ kind: "text", text: "hello" }], streaming: false },
  });
  assert.equal(s.messages[0].streaming, false);
});

test("shared reducer: delta creates a missing block (e.g. thinking first)", () => {
  let s = reducer(initialState, { type: "messageStart", message: { id: "a2", role: "assistant", blocks: [], streaming: true } });
  s = reducer(s, { type: "delta", messageId: "a2", blockIndex: 1, kind: "thinking", delta: "why" });
  assert.equal(s.messages[0].blocks.length, 2);
  assert.deepEqual(s.messages[0].blocks[1], { kind: "thinking", text: "why" });
});

test("shared reducer: tool lifecycle and toolEnd fields", () => {
  let s = reducer(initialState, {
    type: "toolStart",
    tool: { toolCallId: "t1", toolName: "bash", status: "running", args: { command: "ls" } },
  });
  s = reducer(s, { type: "toolUpdate", toolCallId: "t1", output: "a\nb" });
  assert.equal(s.tools.t1.output, "a\nb");
  s = reducer(s, { type: "toolEnd", toolCallId: "t1", status: "ok", output: "a\nb", durationMs: 12, exitCode: 0 });
  assert.equal(s.tools.t1.status, "ok");
  assert.equal(s.tools.t1.exitCode, 0);
});

test("shared reducer: message cap keeps tools of surviving messages only", () => {
  let s = initialState;
  for (let i = 0; i < 505; i++) {
    s = reducer(s, {
      type: "messageStart",
      message: {
        id: `m${i}`,
        role: "user",
        blocks: [{ kind: "toolcall", toolCallId: `t${i}`, toolName: "bash", args: {} }],
      },
    });
    s = reducer(s, { type: "toolStart", tool: { toolCallId: `t${i}`, toolName: "bash", status: "ok", args: {} } });
  }
  assert.equal(s.messages.length, 500, "transcript capped at 500");
  assert.ok(!s.tools.t0, "tool of a dropped message is pruned");
  assert.ok(s.tools.t504, "tool of a surviving message is kept");
});

test("shared reducer: permissionResolved removes the card immediately", () => {
  let s = reducer(initialState, { type: "permissionRequest", request: { id: "p1", title: "Allow bash?", message: "ls" } });
  s = reducer(s, { type: "permissionRequest", request: { id: "p2", title: "Allow write?", message: "x" } });
  assert.equal(s.permissions.length, 2);
  s = reducer(s, { type: "permissionResolved", id: "p1", outcome: "allowed" });
  assert.deepEqual(
    s.permissions.map((p) => p.id),
    ["p2"],
  );
});

test("shared reducer: reset bumps resetSeq so views can stick to bottom", () => {
  let s = reducer(initialState, { type: "reset", messages: [] });
  s = reducer(s, { type: "reset", messages: [] });
  assert.equal(s.resetSeq, 2);
});

test("shared reducer: unknown message returns the same state object", () => {
  const s = reducer(initialState, { type: "totally-unknown" });
  assert.equal(s, initialState);
});

test("patchMessage: missing id keeps the same array reference", () => {
  const messages = [{ id: "a", role: "user", blocks: [] }];
  assert.equal(patchMessage(messages, "nope", (m) => m), messages);
});

// ----------------------------------------------------------------- search ----

test("searchMessages: matches text blocks, thinking and tool output", () => {
  const messages = [
    { id: "u1", role: "user", blocks: [{ kind: "text", text: "hello world" }] },
    { id: "a1", role: "assistant", blocks: [{ kind: "toolcall", toolCallId: "t1", toolName: "bash", args: {} }] },
  ];
  const tools = { t1: { toolCallId: "t1", toolName: "bash", status: "ok", args: {}, output: "the WORLD says hi" } };

  const hits = searchMessages(messages, tools, "world");
  assert.equal(hits.length, 2, "one hit in message text, one in tool output");
  assert.deepEqual(
    hits.map((h) => h.messageId),
    ["u1", "a1"],
  );
  assert.match(hits[0].snippet, /hello world/);
});

test("searchMessages: case-insensitive, multiple hits per block, empty query", () => {
  const messages = [{ id: "m1", role: "assistant", blocks: [{ kind: "text", text: "ab ab ab" }] }];
  assert.equal(searchMessages(messages, {}, "AB").length, 3);
  assert.equal(searchMessages(messages, {}, "   ").length, 0);
  assert.equal(nextHitIndex(-1, 1, 0), -1);
  assert.equal(nextHitIndex(1, 1, 3), 2);
  assert.equal(nextHitIndex(2, 1, 3), 0, "wraps around");
});

// --------------------------------------------------------------- mentions ----

test("parseMentionToken: allows path-ish characters, ignores mid-word @", () => {
  assert.deepEqual(parseMentionToken("look at @src/host/co"), { query: "src/host/co" });
  assert.deepEqual(parseMentionToken("@a\\b-c.d"), { query: "a\\b-c.d" });
  // 注意：正则只要求 `@` 在光标前文本末尾，所以邮箱里刚打完 `@` 也会命中。
  // 这是重构前的既有行为，这里用测试把它钉住（不是为了“修复”，而是防止悄悄改变）。
  assert.deepEqual(parseMentionToken("mail me at foo@bar"), { query: "bar" });
  assert.deepEqual(parseMentionToken("prefix @"), { query: "" }, "bare @ at caret opens the picker");
  assert.equal(parseMentionToken("prefix @ x"), undefined, "@ followed by text and then more text is not a token");
});

test("parseSlashToken: only at line start or after whitespace", () => {
  assert.deepEqual(parseSlashToken("/comp"), { query: "comp" });
  assert.deepEqual(parseSlashToken("hi /skill:fo"), { query: "skill:fo" });
  assert.equal(parseSlashToken("src/web"), undefined, "path slash is not a command");
});

test("filterCommands + pickCompletion: mention wins over command, prefix is case-insensitive", () => {
  const commands = [
    { name: "compact", description: "c" },
    { name: "model", description: "m" },
  ];
  assert.deepEqual(
    filterCommands(commands, "CO").map((c) => c.name),
    ["compact"],
  );

  const mentionWin = pickCompletion({
    caretText: "@src",
    mentionState: { query: "src", files: ["src/a.ts"] },
    commands,
  });
  assert.equal(mentionWin.kind, "mention");

  // 候选 query 与当前输入不一致时不展示（避免闪旧结果）
  const stale = pickCompletion({ caretText: "@src", mentionState: { query: "sr", files: ["src/a.ts"] }, commands });
  assert.equal(stale.kind, "none");

  const cmd = pickCompletion({ caretText: "/mo", commands });
  assert.deepEqual(cmd, { kind: "command", matches: [{ name: "model", description: "m" }] });
});

// ----------------------------------------------------------------- scroll ----

test("scroll: distance / near-bottom helpers", () => {
  assert.equal(distanceToBottom({ top: 100, prevTop: 0, scrollHeight: 900, clientHeight: 300 }), 500);
  assert.ok(isNearBottom(BOTTOM_THRESHOLD_PX - 1));
  assert.ok(!isNearBottom(BOTTOM_THRESHOLD_PX));
});

test("scroll: user wheel-up stops following, content growth does not", () => {
  // 用户真的往上滚（400ms 内有 wheel 事件）
  const userUp = decideScroll(
    { top: 500, prevTop: 800, scrollHeight: 2000, clientHeight: 300 },
    { userScrollAt: 1_000, now: 1_100 },
  );
  assert.equal(userUp.decision, "stop");

  // 同样的位移，但没有真实滚动意图（内容变高把 scrollTop clamp）→ 忽略
  const clamp = decideScroll(
    { top: 500, prevTop: 800, scrollHeight: 2000, clientHeight: 300 },
    { userScrollAt: 0, now: 100_000 },
  );
  assert.equal(clamp.decision, "ignore");
});

test("scroll: scrolling back to the bottom resumes following", () => {
  const back = decideScroll(
    { top: 1700, prevTop: 1600, scrollHeight: 2000, clientHeight: 300 },
    { userScrollAt: 0, now: 5_000 },
  );
  assert.equal(back.decision, "resume");
  assert.ok(isNearBottom(back.distToBottom));
});

test("scroll: mid-content upward move without intent is ignored (not a stop)", () => {
  const mid = decideScroll(
    { top: 900, prevTop: 1200, scrollHeight: 3000, clientHeight: 300 },
    { userScrollAt: 0, now: 9_999 },
  );
  assert.equal(mid.decision, "ignore");
  assert.ok(mid.distToBottom > BOTTOM_THRESHOLD_PX, "far from bottom");
});
// ------------------------------------------------------------- tool cards ----
// 这一组对应一个真实 bug：历史回放的工具状态没有 args，导致卡片
// “头部没有摘要、展开只有 OUT、没有 IN”。

test("toolCommand: prefers args, falls back to the shell echo in the output", () => {
  assert.equal(toolCommand({ command: "npm test" }, ""), "npm test");
  assert.equal(toolCommand({}, "> tsc --noEmit -p tsconfig.json\nrest of output"), "tsc --noEmit -p tsconfig.json");
  assert.equal(toolCommand({}, "no echo here"), "", "no false positives from arbitrary output");
  assert.equal(toolCommand({ command: "   " }, "> real-cmd"), "real-cmd", "blank command is treated as missing");
});

test("mergeToolArgs: union of block args and tool args, tool wins", () => {
  assert.deepEqual(mergeToolArgs({ command: "from-block" }, undefined), { command: "from-block" });
  assert.deepEqual(mergeToolArgs({}, { command: "from-tool" }), { command: "from-tool" });
  assert.deepEqual(mergeToolArgs({ path: "a.ts", x: 1 }, { x: 2, y: 3 }), { path: "a.ts", x: 2, y: 3 });
  assert.deepEqual(mergeToolArgs(null, undefined), {});
  assert.deepEqual(mergeToolArgs("nonsense", { a: 1 }), { a: 1 });
});

test("toolFilePath: state path wins, then common arg names", () => {
  assert.equal(toolFilePath("src/a.ts", { path: "ignored" }), "src/a.ts");
  assert.equal(toolFilePath(undefined, { path: "src/b.ts" }), "src/b.ts");
  assert.equal(toolFilePath(undefined, { file_path: "src/c.ts" }), "src/c.ts");
  assert.equal(toolFilePath(undefined, {}), undefined);
});

test("mentions: completion keeps the @ / slash marker", () => {
  // 原实现会把 `@src/ho` 整体换成 `src/host/x.ts `，`@` 丢了 → pi 收不到文件引用
  assert.equal(mentions.replaceMentionToken("look at @src/ho", "src/host/x.ts"), "look at @src/host/x.ts ");
  assert.equal(mentions.replaceMentionToken("@a", "src/b.ts"), "@src/b.ts ");
  assert.equal(mentions.replaceSlashToken("/co", "compact"), "/compact ");
  assert.equal(mentions.replaceSlashToken("hi /co", "compact"), "hi /compact ");
});

// ------------------------------------------------------- permission choices ----
// 权限卡的键位语义必须两版一致：1/2/3 直接选，↑↓ 移动（不环绕），Enter 执行，
// Esc 永远等于拒绝；在输入框里打字时数字键不能被当成选项。

const perm = await import(pathToFileURL(path.join(here, "build", "shared-permissionChoice.cjs")).href);

test("permissionActions: allow / always / deny with review wording", () => {
  const plain = perm.permissionActions({ id: "p", title: "t", message: "m", toolName: "bash", bashPrefix: "npm test" });
  assert.deepEqual(
    plain.map((a) => a.kind),
    ["allow", "always", "deny"],
  );
  assert.equal(plain[0].label, "Yes — Allow");
  assert.equal(plain[1].label, 'Yes — Always "npm test …" (this session)');
  assert.equal(plain[2].label, "No — Deny");

  // 没有工具名 → 没有 always 项
  const noTool = perm.permissionActions({ id: "p", title: "t", message: "m" });
  assert.deepEqual(
    noTool.map((a) => a.kind),
    ["allow", "deny"],
  );

  // diff 审核用 Accept / Reject 文案
  const review = perm.permissionActions({ id: "p", title: "t", message: "m", reviewPath: "a.ts", toolName: "write" });
  assert.equal(review[0].label, "Yes — Accept");
  assert.equal(review[2].label, "No — Reject");

  // 已解决 → 没有选项
  assert.deepEqual(perm.permissionActions({ id: "p", title: "t", message: "m" }, "allowed"), []);
});

test("decidePermissionKey: digits, arrows (no wrap), enter, esc, typing", () => {
  const d = perm.decidePermissionKey;
  assert.deepEqual(d({ key: "1", sel: 0, count: 3, typing: false }), { kind: "run", index: 0 });
  assert.deepEqual(d({ key: "3", sel: 0, count: 3, typing: false }), { kind: "run", index: 2 });
  assert.deepEqual(d({ key: "4", sel: 0, count: 3, typing: false }), { kind: "none" }, "out of range digit ignored");
  assert.deepEqual(d({ key: "0", sel: 0, count: 3, typing: false }), { kind: "none" });

  assert.deepEqual(d({ key: "ArrowDown", sel: 2, count: 3, typing: false }), { kind: "select", index: 2 }, "stops at the end");
  assert.deepEqual(d({ key: "ArrowUp", sel: 0, count: 3, typing: false }), { kind: "select", index: 0 }, "stops at the top");
  assert.deepEqual(d({ key: "Enter", sel: 1, count: 3, typing: false }), { kind: "run", index: 1 });

  // Esc 即使焦点在输入框里也是取消
  assert.deepEqual(d({ key: "Escape", sel: 0, count: 3, typing: true }), { kind: "deny" });
  // 输入框里数字键必须放行（否则打不了字）
  assert.deepEqual(d({ key: "1", sel: 0, count: 3, typing: true }), { kind: "none" });
  assert.deepEqual(d({ key: "ArrowDown", sel: 0, count: 3, typing: true }), { kind: "none" });
});

test("selection helpers: clamp + text-input detection", () => {
  assert.equal(perm.clampSelection(5, 3), 2);
  assert.equal(perm.clampSelection(-1, 3), 0);
  assert.equal(perm.clampSelection(1, 0), 0, "no options → 0");
  assert.equal(perm.moveSelection(0, 1, 0), 0);
  assert.ok(perm.isTextInputTarget("INPUT", false));
  assert.ok(perm.isTextInputTarget("textarea", false));
  assert.ok(perm.isTextInputTarget("DIV", true), "contenteditable counts as typing");
  assert.ok(!perm.isTextInputTarget("DIV", false));
});

test("shared: pickFloatIndex shows a prompt only after it fully scrolls out", () => {
  // 吸顶卡该显示哪条用户提问。三条规则各对应一次踩坑：
  //  1) 必须**完全**滚出（bottom <= 0）—— 只滚出一小截就显示，会和屏幕上的真实卡片重复
  //     （用户截图里上下两张一模一样的蓝色卡片）；
  //  2) 取最后一条满足的；
  //  3) 下一条已进入视口就不显示。
  // 坐标是「相对滚动容器可视区顶部」的偏移。
  const viewport = 400;

  assert.equal(pickFloatIndex([], viewport), -1, "没有用户消息时不显示");

  // 第 1 条：top=10 / bottom=60，整条还在视口内
  assert.equal(pickFloatIndex([{ top: 10, bottom: 60 }], viewport), -1, "还在视口内 → 不显示");

  // 第 1 条只滚出一小截（top=-30 / bottom=20）：卡片大部分仍可见 → 不能显示，
  // 否则会和屏幕上那张真实卡片重复
  assert.equal(
    pickFloatIndex([{ top: -30, bottom: 20 }], viewport),
    -1,
    "只滚出一小截（bottom 仍 > 0）→ 不显示，避免与真实卡片重复",
  );

  // 第 1 条完全滚出，第 2 条还远在下方面
  assert.equal(
    pickFloatIndex(
      [
        { top: -200, bottom: -100 },
        { top: 900, bottom: 1000 },
      ],
      viewport,
    ),
    0,
    "完全滚出且下一条未进入 → 显示第一条",
  );

  // 第 1 条完全滚出，但第 2 条已经进入视口
  assert.equal(
    pickFloatIndex(
      [
        { top: -200, bottom: -100 },
        { top: 300, bottom: 400 },
      ],
      viewport,
    ),
    -1,
    "下一条已进入视口 → 不显示",
  );

  // 一次滚过多条：取最后一条完全滚出的
  assert.equal(
    pickFloatIndex(
      [
        { top: -600, bottom: -500 },
        { top: -300, bottom: -200 },
        { top: 500, bottom: 600 },
      ],
      viewport,
    ),
    1,
    "多条滚出 → 取最后一条（第 3 条尚未进入视口）",
  );

  // 缺锚点的消息记 Infinity，不参与候选
  assert.equal(
    pickFloatIndex([{ top: -200, bottom: -100 }, { top: Number.POSITIVE_INFINITY, bottom: Number.POSITIVE_INFINITY }], viewport),
    0,
    "跳过缺失的锚点",
  );
});

// ------------------------------------------------------- notices (系统提示) ----

test("reducer: a notice with the same key replaces the previous one", () => {
  // 用户反馈：压缩上下文的提示常驻不消失，面板底部一直挂着
  // 「Compacting context (manual)…」和「Context compacted: …」两条。
  //
  // 宿主给 compaction 的两条通知用同一个 key，这里验证 reducer 是**替换**不是追加。
  let s = reducer(initialState, { type: "system", kind: "info", key: "compaction", text: "Compacting context (manual)…" });
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0].text, "Compacting context (manual)…");

  s = reducer(s, {
    type: "system",
    kind: "info",
    key: "compaction",
    ttl: 8000,
    text: "Context compacted: 636441 → ~27094 tokens.",
  });
  assert.equal(s.notices.length, 1, "同 key 应替换而不是叠加");
  assert.equal(s.notices[0].text, "Context compacted: 636441 → ~27094 tokens.");
  assert.equal(s.notices[0].ttl, 8000, "ttl 要透传给视图，由它起定时器");
});

test("reducer: notices without a key still stack", () => {
  // 不相干的提示不能被上一条顶掉（没有 key 就是独立条目）
  let s = reducer(initialState, { type: "system", kind: "info", text: "first" });
  s = reducer(s, { type: "system", kind: "error", text: "second" });
  assert.deepEqual(s.notices.map((n) => n.text), ["first", "second"]);
});

test("reducer: dismissNotice removes exactly that one", () => {
  // × 按钮和 ttl 到期都走这个本地动作
  let s = reducer(initialState, { type: "system", kind: "info", text: "keep" });
  s = reducer(s, { type: "system", kind: "error", text: "remove" });
  const target = s.notices.find((n) => n.text === "remove");
  s = reducer(s, { type: "dismissNotice", id: target.id });
  assert.deepEqual(s.notices.map((n) => n.text), ["keep"]);
});

test("reducer: dismissing an unknown id is a no-op", () => {
  // ttl 定时器和「被同 key 顶掉」可能同时发生，dismiss 一个已经不在的 id 不能炸
  const s = reducer(initialState, { type: "system", kind: "info", text: "keep" });
  const after = reducer(s, { type: "dismissNotice", id: 99999 });
  assert.deepEqual(after.notices.map((n) => n.text), ["keep"]);
});

test("reducer: sessionOp is set on click and cleared by the host receipt", () => {
  // 应用一次本地动作 → 一次宿主回执，模拟真实的往返
  let s = reducer(initialState, { type: "sessionOpStart", entryId: "e1", kind: "edit" });
  assert.deepEqual(s.sessionOp, { entryId: "e1", kind: "edit" }, "点击后应立刻进入处理中");

  s = reducer(s, { type: "forkResult", entryId: "e1", kind: "edit", ok: true });
  assert.equal(s.sessionOp, undefined, "回执到达后应清空");
});

test("reducer: a receipt for another entry does not clear the current busy one", () => {
  // 用户手快点两下时，先回来的回执不能把后点的 spinner 提前关掉
  let s = reducer(initialState, { type: "sessionOpStart", entryId: "e2", kind: "rewind" });
  s = reducer(s, { type: "forkResult", entryId: "e1", kind: "edit", ok: true });
  assert.deepEqual(s.sessionOp, { entryId: "e2", kind: "rewind" }, "别的节点的回执不应清掉当前项");
});


// ---------------------------------------------------------------- markdown ----

test("markdown: code blocks keep leading whitespace verbatim", () => {
  // 用户截图问「这儿没对齐，是渲染的问题吗」—— 不是：那次是我在消息里给
  // 第一行多打了 4 个空格（想对齐两列），代码块如实保留了它。
  //
  // 这条测试锁住「代码块内空白原样保留」这个行为：一旦将来换成会 trim
  // 行首的渲染方式（或自己写渲染器），那些靠空格对齐的输出就会静默走样，
  // 而这种走样在截图里很难一眼看出来。
  const bt = "`".repeat(3);
  const html = markdownMod.renderMarkdown([bt, "    indented", "plain", bt].join("\n"));
  assert.match(html, /<pre><code[^>]*> {4}indented\nplain/, "前导空格必须原样保留");
});

test("markdown: raw HTML from the model is escaped, not executed", () => {
  // 渲染器把原始 HTML 转义掉（配合 CSP 的 defense in depth）
  const html = markdownMod.renderMarkdown('<img src=x onerror="alert(1)">');
  assert.ok(!/<img/i.test(html), "不应输出可执行的 img 标签");
  assert.match(html, /&lt;img/, "应转义成实体");
});
