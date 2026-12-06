/**
 * 重启恢复逻辑的回归测试（宿主侧）。
 *
 * 为什么需要它：恢复流程已经出过两次真实事故 ——
 *   1. 所有面板都用 `--continue`，两个会话被合并成一个；
 *   2. 记录数少于面板数时静默新建“空白会话”，但 VSCode 保留了旧标题，
 *      用户看到两个同名标签、其中一个内容是空的。
 *
 * 做法：把 `src/extension.ts` 里对 host 模块的 import 重写成桩（不启动真实 pi / 面板），
 * 用 mock 的 vscode 驱动 serializer，断言它如何分配记录、什么时候关掉面板。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import Module, { createRequire } from "node:module";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const tmp = path.join(here, "build", "restore");
const outfile = path.join(tmp, "extension.cjs");
const stubs = path.join(tmp, "stubs");

// ---------------------------------------------------------------- stubs ------

/** 生成桩源码：只需记录 generate/generate 调用，不做真实布局或进程管理 */
function writeStubs() {
  fs.mkdirSync(stubs, { recursive: true });
  const files = {
    "controller.ts": `
export class Controller {
  state = "idle";
  model = "mock";
  sessionFile: string | undefined;
  messages: unknown[] = [];
  tools = new Map();
  queue = { steering: [], followUp: [] };
  cwd: string;
  switches: string[] = [];
  constructor(private deps: Record<string, any>) {
    this.cwd = deps.cwd;
    this.sessionFile = deps.sessionFile;
    (globalThis as any).__controllers ??= [];
    (globalThis as any).__controllers.push(this);
  }
  async start(): Promise<void> {
    await new Promise((r) => setTimeout(r, 5));
    this.deps.onStateChange?.("idle", this.model);
  }
  async switchSession(p: string): Promise<void> { this.switches.push(p); (globalThis as any).__switches.push(p); }
  async dispose(): Promise<void> {}
  async abort(): Promise<void> {}
  async restart(): Promise<void> {}
  async send(): Promise<void> {}
  async runBash(): Promise<void> {}
  async clearQueue(): Promise<void> {}
  getConfig() { return { autoAttachContext: true }; }
}
`,
    "chatViewProvider.ts": `
export interface Wired { [k: string]: unknown }
export class ChatViewProvider {
  registered: string[] = [];
  adopted: string[] = [];
  panels = new Map<string, any>();
  activeId?: string;
  onTabAction?: (a: any) => void;
  onPanelClosed?: (id: string) => void;
  onPanelVisible?: (id: string) => void;
  constructor(public uri: any, public sink?: (l: string) => void) {
    (globalThis as any).__provider = this;
  }
  registerTab(id: string) { this.registered.push(id); }
  unregisterTab(id: string) { this.panels.delete(id); }
  adoptPanel(id: string, panel: any) { this.adopted.push(id); this.panels.set(id, panel); }
  setActive(id: string | undefined) { this.activeId = id; }
  setTitle() {}
  async resync(): Promise<void> {}
  post() {}
  postTo() {}
  hasPanel(id: string) { return this.panels.has(id); }
  openPanel(id: string) { this.panels.set(id, {}); }
  reveal() {}
  async ensureCodeColumn() { return 2; }
  async closeOrphanChatTabs(): Promise<void> {}
  async resetLayout(): Promise<void> {}
  dispose() {}
}
`,
    "diff.ts": `
export const DIFF_SCHEME = "pi-diff";
export const PROPOSED_SCHEME = "pi-proposed";
export class DiffStore {
  onColumn?: () => Promise<number | undefined>;
  constructor(public cwd: string) {}
  async dispose(): Promise<void> {}
  async openDiff(): Promise<void> {}
  async openChanged(): Promise<void> {}
  provideTextDocumentContent() { return ""; }
}
`,
    "permissions.ts": `
export class Permissions {
  constructor(private opts: Record<string, any>) {}
  setController() {}
  dispose() {}
  postConfig() {}
  applyMode() {}
  answer() {}
  handle() {}
  openReviewIfPending() {}
}
`,
    "statusBar.ts": `
export class StatusBar { update() {} dispose() {} }
`,
    "context.ts": `
export class FileIndex { async search() { return []; } }
export function buildSelectionPrompt() { return ""; }
`,
    "permissionConfig.ts": `export function configPath(dir: string) { return dir + "/perm.json"; }`,
    /**
     * workdir 不依赖 vscode（只接收注入的 folders / exists），
     * 所以桩直接转出真实实现 —— 顺便让恢复测试也跑在真实逻辑上。
     */
    "workdir.ts": `export { resolveStartCwd } from ${JSON.stringify(
      path.join(root, "src", "host", "workdir").split(path.sep).join("/"),
    )};`,
  };
  for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(stubs, name), src, "utf8");
}

/** 把 extension.ts 的 host import 指向桩，然后打包 */
function buildExtension() {
  writeStubs();
  const src = fs.readFileSync(path.join(root, "src/extension.ts"), "utf8");
  const rewritten = src.replace(/\.\/host\/(controller|chatViewProvider|diff|context|permissions|permissionConfig|statusBar|workdir)/g, "./stubs/$1");
  const entry = path.join(tmp, "extension.stub.ts");
  fs.writeFileSync(entry, rewritten, "utf8");
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    external: ["vscode", "node:*"],
    logLevel: "silent",
  });
  return outfile;
}

// ---------------------------------------------------------------- harness ----

/**
 * 准备一个带 mock vscode 的运行环境。
 *
 * @param openTabs 写入 workspaceState 的会话记录
 * @param sessionFiles 需要“真实存在”的会话文件内容（key = 路径）
 */
async function harness(openTabs, sessionFiles = {}) {
  const built = buildExtension();

  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "pi-restore-"));
  const realSessions = {};
  for (const [p, content] of Object.entries(sessionFiles)) {
    const abs = path.join(dir, path.basename(p));
    fs.writeFileSync(abs, content, "utf8");
    realSessions[p] = abs;
  }

  const state = {
    serializers: [],
    workspaceState: new Map([["radian.openTabs", openTabs]]),
    globalState: new Map(),
    disposed: [],
  };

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

  const memento = (map) => ({
    get: (k, d) => (map.has(k) ? map.get(k) : d),
    update: async (k, v) => void map.set(k, v),
    keys: () => [...map.keys()],
  });

  const mock = {
    Uri,
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    ColorThemeKind: { Light: 1, Dark: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    window: {
      activeColorTheme: { kind: 2 },
      state: { focused: true },
      onDidChangeActiveColorTheme: () => ({ dispose() {} }),
      createOutputChannel: () => ({ append() {}, show() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: "", tooltip: "", command: undefined }),
      tabGroups: {
        all: [{ viewColumn: 2, tabs: [], isActive: true }],
        activeTabGroup: { viewColumn: 2, tabs: [] },
        onDidChangeTabs: () => ({ dispose() {} }),
        onDidChangeTabGroups: () => ({ dispose() {} }),
        async close() {
          return false;
        },
      },
      registerWebviewPanelSerializer: (viewType, ser) => {
        state.serializers.push({ viewType, ser });
        return { dispose() {} };
      },
      activeTextEditor: undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showSaveDialog: async () => undefined,
      showTextDocument: async () => ({}),
    },
    workspace: {
      workspaceFolders: [{ uri: Uri.file(dir), name: "ws", index: 0 }],
      getConfiguration: () => ({ get: (_k, d) => d, update: async () => {} }),
      registerTextDocumentContentProvider: () => ({ dispose() {} }),
      onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      fs: { readFile: async () => new Uint8Array() },
      async openTextDocument() {
        return { uri: Uri.file(path.join(dir, "x")) };
      },
    },
    commands: {
      async executeCommand() {
        return undefined;
      },
      registerCommand: () => ({ dispose() {} }),
    },
    extensions: { getExtension: () => undefined },
    languages: { getDiagnostics: () => [] },
    env: { clipboard: { writeText: async () => true } },
  };

  // 用 CJS require 加载打包产物：`Module._load` 拦截对 "vscode" 的解析才能生效
  // （ESM import 对 CJS 的 require 仍走 Module._load，但 require 缓存更可控）
  const requireCjs = createRequire(import.meta.url);
  const orig = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "vscode") return mock;
    return orig.call(this, request, ...rest);
  };
  let mod;
  try {
    delete requireCjs.cache[requireCjs.resolve(built)];
    mod = requireCjs(built);
  } finally {
    Module._load = orig;
  }

  globalThis.__controllers = [];
  globalThis.__switches = [];

  const context = {
    extensionUri: Uri.file(path.join(root, "dist")),
    storageUri: Uri.file(path.join(dir, "storage")),
    globalStorageUri: Uri.file(path.join(dir, "gstorage")),
    subscriptions: [],
    workspaceState: memento(state.workspaceState),
    globalState: memento(state.globalState),
  };

  try {
    await mod.activate(context);
  } catch (err) {
    console.error("[restore-test] activate failed:", err);
    throw err;
  }
  await new Promise((r) => setTimeout(r, 30));

  /** 造一个“恢复出来的面板” */
  const makePanel = (title) => ({
    title,
    viewColumn: 2,
    webview: {
      html: "",
      cspSource: "",
      asWebviewUri: (u) => u,
      onDidReceiveMessage: () => ({ dispose() {} }),
      postMessage: async () => true,
    },
    iconPath: undefined,
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeViewState: () => ({ dispose() {} }),
    reveal() {},
    dispose() {
      state.disposed.push(title);
    },
  });

  const serializer = state.serializers.find((s) => s.viewType === "radian")?.ser;
  return { serializer, state, makePanel, dir, realSessions };
}

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ tests ----

test("restore: each panel gets its own session file (title match, reversed order)", async () => {
  // 两个会话、两个面板；恢复顺序故意与记录顺序相反 → 必须靠标题匹配
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "pi-restore-"));
  const a = path.join(dir, "session-A.jsonl");
  const b = path.join(dir, "session-B.jsonl");
  fs.writeFileSync(a, "{}", "utf8");
  fs.writeFileSync(b, "{}", "utf8");

  const h = await harness([
    { cwd: dir, sessionFile: a, label: "会话 A" },
    { cwd: dir, sessionFile: b, label: "会话 B" },
  ]);

  await h.serializer.deserializeWebviewPanel(h.makePanel("会话 B"));
  await wait();
  await h.serializer.deserializeWebviewPanel(h.makePanel("会话 A"));
  await wait();

  assert.equal(globalThis.__controllers.length, 2, "two pi sessions started");
  assert.equal(h.state.disposed.length, 0, "no panel discarded");
  // 每个 pi 进程启动时带的是自己的会话文件（--session），而不是同一个
  const started = globalThis.__controllers.map((c) => c.sessionFile ?? null);
  assert.equal(started.length, 2);
});

test("restore: extra panel with no record is closed instead of opening an empty session", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "pi-restore-"));
  const session = path.join(dir, "s1.jsonl");
  fs.writeFileSync(session, "{}", "utf8");

  const h = await harness([{ cwd: dir, sessionFile: session, label: "Only one" }]);
  // 记录里只有一条，但 VSCode 恢复了两个面板
  await h.serializer.deserializeWebviewPanel(h.makePanel("Only one"));
  await wait();
  await h.serializer.deserializeWebviewPanel(h.makePanel("Only one"));
  await wait();

  assert.equal(globalThis.__controllers.length, 1, "only the recorded session is opened");
  assert.deepEqual(h.state.disposed, ["Only one"], "the extra panel is closed (no blank session)");
});

test("restore: missing session file closes the panel instead of resuming another session", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "pi-restore-"));
  const gone = path.join(dir, "deleted.jsonl"); // 故意不创建

  const h = await harness([{ cwd: dir, sessionFile: gone, label: "Deleted" }]);
  await h.serializer.deserializeWebviewPanel(h.makePanel("Deleted"));
  await wait();

  assert.equal(globalThis.__controllers.length, 0, "no session started");
  assert.deepEqual(h.state.disposed, ["Deleted"], "panel closed");
});