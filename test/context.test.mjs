/**
 * `pickActiveEditor` 的回归测试。
 *
 * 背景（用户实测报告）：聊天面板里勾选了 `@ context`，问「这个文件是干啥的」，
 * pi 却回答"没有指定文件"。根因是焦点在 webview 里时 VSCode 会把
 * `window.activeTextEditor` 置为 undefined —— 而自动附带上下文恰好发生在这个时刻。
 *
 * 这里用最小 vscode mock 覆盖三条回退路径：
 *   1. activeTextEditor 可用 → 直接用它；
 *   2. activeTextEditor 为 undefined + 活动标签页有文件 → 用活动标签页那个；
 *   3. activeTextEditor 为 undefined + 没有活动标签页 → 用最后一个可见编辑器；
 *   4. 一个文件都没开 → undefined（调用方据此跳过，不拼空上下文）。
 *
 * 用法：node --test test/context.test.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

/**
 * 打包 `src/host/context.ts`（vscode 保持 external），返回可在 vm 里执行的代码。
 *
 * @returns {Promise<string>} bundler 输出的 CJS 源码
 */
async function bundleContext() {
  const result = await build({
    entryPoints: [path.join(root, "src", "host", "context.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    external: ["vscode"],
  });
  return result.outputFiles[0].text;
}

/**
 * 造一个假编辑器。
 *
 * @param {string} relPath 相对路径（仅用于断言输出文本）
 * @param {{start:number,end:number}|null} selection 选区（null = 空选区）
 */
function makeEditor(relPath, selection = null) {
  const uri = { scheme: "file", fsPath: `/ws/${relPath}`, toString: () => `file:///ws/${relPath}` };
  return {
    document: {
      uri,
      languageId: "typescript",
      getText: () => "line1\nline2",
    },
    selection: selection
      ? { isEmpty: false, start: { line: selection.start }, end: { line: selection.end } }
      : { isEmpty: true, start: { line: 0 }, end: { line: 0 } },
  };
}

/**
 * 用给定的 vscode mock 执行 context.ts，拿到它的导出。
 *
 * @param {object} windowMock `vscode.window` 的替身
 */
async function loadContext(windowMock) {
  const code = await bundleContext();
  const moduleBox = { exports: {} };
  const vscodeMock = {
    window: windowMock,
    workspace: {
      asRelativePath: (uri) => String(uri.fsPath).replace(/^\/ws\//, ""),
      getConfiguration: () => ({ get: (_k, d) => d }),
    },
  };
  const context = vm.createContext({
    module: moduleBox,
    exports: moduleBox.exports,
    require: (id) => (id === "vscode" ? vscodeMock : require(id)),
    console,
  });
  vm.runInContext(code, context);
  return moduleBox.exports;
}

/** 一个「有活动标签页」的 tabGroups mock */
function tabGroupsWith(editor) {
  return {
    activeTabGroup: { activeTab: { input: { uri: editor.document.uri } } },
    all: [],
  };
}

test("context: uses activeTextEditor when it is available", async () => {
  const ed = makeEditor("src/a.ts");
  const mod = await loadContext({
    activeTextEditor: ed,
    visibleTextEditors: [ed],
    tabGroups: tabGroupsWith(ed),
  });

  assert.equal(mod.pickActiveEditor(), ed);
  assert.match(mod.buildEditorContext(), /Active file: src\/a\.ts/);
});

test("context: falls back to the active tab when the webview has focus", async () => {
  // 这是用户报的那个场景：焦点在聊天面板 → activeTextEditor 为 undefined，
  // 但用户刚看的 src/extension.ts 还开着。
  const other = makeEditor("src/other.ts");
  const target = makeEditor("src/extension.ts");
  const mod = await loadContext({
    activeTextEditor: undefined,
    visibleTextEditors: [other, target],
    tabGroups: tabGroupsWith(target),
  });

  assert.equal(mod.pickActiveEditor(), target, "应选中活动标签页对应的编辑器");
  const ctx = mod.buildEditorContext();
  assert.ok(ctx, "必须返回上下文（之前这里是 undefined，导致开关形同虚设）");
  assert.match(ctx, /Active file: src\/extension\.ts/);
});

test("context: falls back to the last visible editor when there is no active tab", async () => {
  const a = makeEditor("src/a.ts");
  const b = makeEditor("src/b.ts");
  const mod = await loadContext({
    activeTextEditor: undefined,
    visibleTextEditors: [a, b],
    tabGroups: { activeTabGroup: undefined, all: [] },
  });

  assert.equal(mod.pickActiveEditor(), b);
});

test("context: returns undefined when nothing is open", async () => {
  const mod = await loadContext({
    activeTextEditor: undefined,
    visibleTextEditors: [],
    tabGroups: { activeTabGroup: undefined, all: [] },
  });

  assert.equal(mod.pickActiveEditor(), undefined);
  assert.equal(mod.buildEditorContext(), undefined, "没有编辑器时不要拼空上下文");
});

test("context: includes the selection with its line range", async () => {
  const ed = makeEditor("src/a.ts", { start: 4, end: 9 });
  const mod = await loadContext({
    activeTextEditor: ed,
    visibleTextEditors: [ed],
    tabGroups: tabGroupsWith(ed),
  });

  const ctx = mod.buildEditorContext();
  assert.match(ctx, /File: src\/a\.ts \(lines 5-10\)/);
  assert.match(ctx, /```typescript/);
});

test("context: picks up an editor whose scheme is not file only via fallback", async () => {
  // untitled / diff 之类的非 file scheme 不能被当成"当前文件"
  const virtual = makeEditor("untitled:Untitled-1");
  virtual.document.uri.scheme = "untitled";
  const real = makeEditor("src/real.ts");
  const mod = await loadContext({
    activeTextEditor: virtual,
    visibleTextEditors: [virtual, real],
    tabGroups: { activeTabGroup: undefined, all: [] },
  });

  assert.equal(mod.pickActiveEditor(), real, "应跳过非 file scheme 的编辑器");
});

// 仅用于让 lint 知道 pathToFileURL / fs 被用到（避免未使用告警）
void fs;
void pathToFileURL;