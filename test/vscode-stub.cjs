/**
 * `vscode` 模块的最小桩，供 `test/diff.test.mjs` 用 esbuild 的 `alias` 注入。
 *
 * 为什么要这个桩：`src/host/diff.ts` 顶部 `import * as vscode from "vscode"`，
 * 在 Node 里直接加载会失败。而那个文件里**真正需要 vscode 的只有「打开 diff」那几个
 * 方法**，核心逻辑（快照、恢复、变更列表、proposed 草稿）全是纯 fs / Map 操作 ——
 * 不应该因为一个 import 就整块没法测。
 *
 * 这里只桩到「加载不报错、调用不炸」的程度：不开窗口、不发命令，只记录调用。
 */
const calls = [];

/** 记录一次调用（测试里需要断言"确实尝试打开 diff"时可以查） */
function record(kind, args) {
  calls.push({ kind, args });
}

module.exports = {
  /** 测试里用来检查副作用 */
  __calls: calls,
  __reset: () => calls.splice(0, calls.length),

  Uri: {
    file: (p) => ({ scheme: "file", fsPath: p, toString: () => `file://${p}` }),
    from: (o) => ({ ...o, toString: () => `${o.scheme}:${o.path}` }),
  },

  ViewColumn: { Active: -1, One: 1, Two: 2, Three: 3 },

  commands: {
    executeCommand: async (...args) => {
      record("executeCommand", args);
    },
  },

  window: {
    showTextDocument: async (...args) => {
      record("showTextDocument", args);
      return {};
    },
    showInformationMessage: (...args) => {
      record("showInformationMessage", args);
      return undefined;
    },
    tabGroups: { all: [] },
  },
};