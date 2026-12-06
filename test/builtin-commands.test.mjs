/**
 * 内置斜杠命令的**执行路径**测试（宿主侧）。
 *
 * 要锁住的核心行为：`/compact` 这类命令必须由宿主自己执行，
 * **绝不能**当成普通消息发给 pi（pi 的 TUI 内置命令不经 prompt 执行，发了只会污染对话）。
 *
 * 做法：用假的 controller（鸭子类型）记录被调用的方法，直接驱动真实的 `ChatViewProvider.route()`，
 * 因此不需要 spawn pi、也不需要真实的 webview 面板。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import Module from "node:module";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const outfile = path.join(here, "build", "provider.cjs");

// 只打包 ChatViewProvider（宿主的 vscode 与 node 内置模块保持 external）
esbuild.buildSync({
  entryPoints: [path.join(root, "src", "host", "chatViewProvider.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  external: ["vscode", "node:*"],
  logLevel: "silent",
});

/** 极简 vscode mock：只要满足 ChatViewProvider 构造与 route 的需要 */
function installVscodeMock() {
  const state = { posted: [] };
  class Uri {
    constructor(scheme, p) {
      this.scheme = scheme;
      this.path = p;
    }
    static file(p) {
      return new Uri("file", p);
    }
    static joinPath(b, ...s) {
      return new Uri(b.scheme, [b.path, ...s].join("/"));
    }
    get fsPath() {
      return this.path;
    }
    toString() {
      return this.path;
    }
  }
  const mock = {
    Uri,
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    ColorThemeKind: { Light: 1, Dark: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    window: {
      activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme: () => ({ dispose() {} }),
      tabGroups: {
        all: [{ viewColumn: 1, tabs: [] }],
        activeTabGroup: { viewColumn: 1, tabs: [] },
        onDidChangeTabs: () => ({ dispose() {} }),
        onDidChangeTabGroups: () => ({ dispose() {} }),
        async close() {
          return false;
        },
      },
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showSaveDialog: async () => undefined,
      async showTextDocument() {
        return {};
      },
    },
    workspace: {
      workspaceFolders: [{ uri: Uri.file("/ws") }],
      getConfiguration: () => ({ get: (_k, d) => d, update: async () => {} }),
      registerTextDocumentContentProvider: () => ({ dispose() {} }),
      fs: { readFile: async () => new Uint8Array() },
      async openTextDocument() {
        return { uri: Uri.file("/ws/x") };
      },
    },
    commands: {
      async executeCommand() {
        return undefined;
      },
      registerCommand: () => ({ dispose() {} }),
    },
    env: { clipboard: { writeText: async () => true } },
    languages: { getDiagnostics: () => [] },
    extensions: { getExtension: () => undefined },
  };

  const orig = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "vscode") return mock;
    return orig.call(this, request, ...rest);
  };
  return { mock, state, restore: () => (Module._load = orig) };
}

/**
 * 造一个 provider + 一个假的会话控制器。
 *
 * @returns 断言用的小工具：`calls` 记录 controller 被调用的方法名，`posted` 记录发往 webview 的消息
 */
async function setup() {
  const env = installVscodeMock();
  const { ChatViewProvider } = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  env.restore();

  const provider = new ChatViewProvider(env.mock.Uri.file(root));

  const calls = [];
  const posted = [];
  const controller = {
    cwd: "/ws",
    models: [
      { id: "m1", name: "DeepSeek V4", provider: "test" },
      { id: "m2", name: "Other Model", provider: "test" },
    ],
    async compact() {
      calls.push("compact");
    },
    async newSession() {
      calls.push("newSession");
    },
    async retryLast() {
      calls.push("retryLast");
    },
    async abort() {
      calls.push("abort");
    },
    async restart() {
      calls.push("restart");
    },
    async setModel(providerName, id) {
      calls.push(`setModel:${providerName}/${id}`);
    },
    async setThinking(level) {
      calls.push(`setThinking:${level}`);
    },
    // 普通消息路径会调用它 —— 用来证明内置命令没有走发送流程
    async send(text) {
      calls.push(`send:${text}`);
    },
    async dispose() {},
  };

  provider.registerTab("tab-1", {
    controller,
    diff: {},
    permissions: {},
    fileIndex: {},
    cwd: "/ws",
    getConfig: () => ({ autoAttachContext: false }),
  });

  // 假面板：捕获 postTo 发出去的消息（回执 / 错误提示）
  provider.panels.set("tab-1", {
    webview: {
      postMessage: async (m) => posted.push(m),
      asWebviewUri: (u) => u,
      onDidReceiveMessage: () => ({ dispose() {} }),
    },
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeViewState: () => ({ dispose() {} }),
    dispose() {},
  });

  /**
   * 模拟 webview 发一条消息（route 是 private，但运行时可直接调用）。
   *
   * @param msg WebviewMessage
   */
  const route = (msg) => provider.route(msg, "tab-1");

  // 注意：不要在这里 dispose —— 它会清空 panels，导致 postTo 发不出回执
  return { calls, posted, route, provider };
}

test("builtin /compact runs in the host and never reaches pi as a prompt", async () => {
  const { calls, route } = await setup();
  await route({ type: "send", text: "/compact", images: [], attachContext: false });

  assert.deepEqual(calls, ["compact"], "controller.compact() called, controller.send() not called");
});

test("builtin /model <query> switches the model, /model alone only advises", async () => {
  const { calls, posted, route } = await setup();
  await route({ type: "send", text: "/model DeepSeek V4", images: [], attachContext: false });
  assert.deepEqual(calls, ["setModel:test/m1"]);

  await route({ type: "send", text: "/model", images: [], attachContext: false });
  assert.deepEqual(calls, ["setModel:test/m1"], "no extra call without args");
  assert.ok(
    posted.some((m) => m.type === "system" && m.kind === "info" && m.text.includes("/model")),
    "usage hint posted",
  );
});

test("builtin /model with an unknown name reports the available models", async () => {
  const { calls, posted, route } = await setup();
  await route({ type: "send", text: "/model nope", images: [], attachContext: false });
  assert.deepEqual(calls, [], "nothing switched");
  const err = posted.find((m) => m.type === "system" && m.kind === "error");
  assert.ok(err, "error posted");
  assert.match(err.text, /No model matches "nope"/);
  assert.match(err.text, /DeepSeek V4/, "lists candidates");
});

test("builtin /thinking, /stop, /retry, /new, /restart map to controller methods", async () => {
  const { calls, route } = await setup();
  await route({ type: "send", text: "/thinking high", images: [], attachContext: false });
  await route({ type: "send", text: "/stop", images: [], attachContext: false });
  await route({ type: "send", text: "/retry", images: [], attachContext: false });
  await route({ type: "send", text: "/new", images: [], attachContext: false });
  await route({ type: "send", text: "/restart", images: [], attachContext: false });
  assert.deepEqual(calls, ["setThinking:high", "abort", "retryLast", "newSession", "restart"]);
});

test("non-builtin slash text (skills / extension commands) still goes to pi as a prompt", async () => {
  const { calls, route } = await setup();
  await route({ type: "send", text: "/skill:find-skills", images: [], attachContext: false });
  await route({ type: "send", text: "/llama status", images: [], attachContext: false });
  // 多行消息虽然以 /compact 开头，也必须当普通消息发出去
  await route({ type: "send", text: "/compact\nand then explain", images: [], attachContext: false });

  assert.deepEqual(calls, [
    "send:/skill:find-skills",
    "send:/llama status",
    "send:/compact\nand then explain",
  ]);
});

test("plain chat text is untouched", async () => {
  const { calls, route } = await setup();
  await route({ type: "send", text: "how do I run /compact?", images: [], attachContext: false });
  assert.deepEqual(calls, ["send:how do I run /compact?"]);
});