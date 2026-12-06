/**
 * C1/C2/C3: editor context assembly and @file mention search.
 * P0 strategy: the plugin composes context into the prompt text (no live bridge).
 */
import * as vscode from "vscode";

/**
 * 取「用户正在看的那个编辑器」。
 *
 * 为什么不能只用 `window.activeTextEditor`：
 * 焦点落在聊天面板（webview）里时，VSCode 会把 `activeTextEditor` 置为 `undefined`。
 * 而「每次发送自动带上当前文件」这个开关，恰恰是在用户刚在 webview 里打完字、
 * 按下发送的那一刻生效 —— 那时 activeTextEditor 必然是 undefined，
 * 于是上下文悄悄没带上（用户反馈「@context 按钮没起作用」）。
 *
 * 回退顺序：
 *   1. `activeTextEditor`（焦点在编辑器里时的正常情况）；
 *   2. 活动标签页对应的可见编辑器（用户最后点开的那个文件）；
 *   3. 最后一个可见编辑器（兜底）。
 *
 * @returns 可用的编辑器；一个文件都没开时返回 undefined
 */
export function pickActiveEditor(): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active && active.document.uri.scheme === "file") return active;

  const visible = vscode.window.visibleTextEditors.filter((e) => e.document.uri.scheme === "file");
  if (!visible.length) return undefined;

  // 2) 活动标签页：`tabGroups.activeTabGroup.activeTab` 指向用户最后点开的那个 tab。
  //    注意 tab 的 input 可能是 diff / notebook 等，只有 TextInput 才有 uri。
  const tabUri = (vscode.window.tabGroups.activeTabGroup?.activeTab?.input as vscode.TabInputText | undefined)?.uri;
  if (tabUri) {
    const key = tabUri.toString();
    const match = visible.find((e) => e.document.uri.toString() === key);
    if (match) return match;
  }

  // 3) 兜底：可见编辑器列表里取最后一个
  return visible[visible.length - 1];
}

export function buildEditorContext(includeOpenEditors = false): string | undefined {
  const parts: string[] = [];
  const ed = pickActiveEditor();
  if (ed && ed.document.uri.scheme === "file") {
    const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
    const sel = ed.selection;
    if (sel.isEmpty) parts.push(`[Editor] Active file: ${rel}`);
    else {
      // M10: cap selection payload — a 2 MB log must not blow the prompt/RPC frame.
      const raw = ed.document.getText(sel);
      const text = raw.length > 32768 ? raw.slice(0, 32768) + "\n… [selection truncated]" : raw;
      parts.push(
        `[Editor] File: ${rel} (lines ${sel.start.line + 1}-${sel.end.line + 1})\n\`\`\`${ed.document.languageId}\n${text}\n\`\`\``,
      );
    }
  }
  if (includeOpenEditors) {
    const open = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .map((t) => (t.input instanceof vscode.TabInputText ? t.input.uri : undefined))
      .filter((u): u is vscode.Uri => !!u && u.scheme === "file")
      .map((u) => vscode.workspace.asRelativePath(u, false));
    const unique = [...new Set(open)].slice(0, 10);
    if (unique.length) parts.push(`[Open editors] ${unique.join(", ")}`);
  }
  return parts.length ? parts.join("\n") : undefined;
}

export function buildSelectionPrompt(): string | undefined {
  // 与 buildEditorContext 用同一套回退：焦点在 webview 里时 activeTextEditor 是 undefined
  const ed = pickActiveEditor();
  if (!ed || ed.selection.isEmpty || ed.document.uri.scheme !== "file") return undefined;
  const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
  const raw = ed.document.getText(ed.selection);
  const text = raw.length > 32768 ? raw.slice(0, 32768) + "\n… [selection truncated]" : raw;
  return `${rel}:${ed.selection.start.line + 1}-${ed.selection.end.line + 1}\n\`\`\`${ed.document.languageId}\n${text}\n\`\`\`\n\n`;
}

const EXCLUDE = "**/{node_modules,.git,dist,out,build,target,.venv,__pycache__,.next,coverage}/**";
const CACHE_TTL_MS = 30000;
const MAX_FILES = 5000;
const MAX_RESULTS = 20;

export class FileIndex {
  private cache?: { files: string[]; folders: string[]; at: number };

  async search(query: string): Promise<string[]> {
    const now = Date.now();
    if (!this.cache || now - this.cache.at > CACHE_TTL_MS) {
      const uris = await vscode.workspace.findFiles("**/*", EXCLUDE, MAX_FILES);
      const files = uris.map((u) => vscode.workspace.asRelativePath(u, false)).sort();
      // I2: folders derived from file paths (trailing slash marks a folder mention).
      const folderSet = new Set<string>();
      for (const f of files) {
        let dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
        while (dir) {
          folderSet.add(dir + "/");
          dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
        }
      }
      this.cache = { files, folders: [...folderSet].sort(), at: now };
    }
    const entries = [...this.cache.files, ...this.cache.folders];
    const q = query.toLowerCase();
    if (!q) return entries.slice(0, MAX_RESULTS);
    const scored: { file: string; score: number }[] = [];
    for (const file of entries) {
      const score = fuzzyScore(q, file.toLowerCase());
      if (score > 0) scored.push({ file, score });
    }
    scored.sort((a, b) => b.score - a.score || a.file.length - b.file.length);
    return scored.slice(0, MAX_RESULTS).map((s) => s.file);
  }
}

/** Subsequence fuzzy match; basename hits and contiguous runs score higher. */
function fuzzyScore(query: string, candidate: string): number {
  let qi = 0;
  let score = 0;
  let run = 0;
  const baseStart = candidate.lastIndexOf("/") + 1;
  for (let ci = 0; ci < candidate.length && qi < query.length; ci++) {
    if (candidate[ci] === query[qi]) {
      qi++;
      run++;
      score += 1 + run;
      if (ci >= baseStart) score += 2;
    } else {
      run = 0;
    }
  }
  return qi === query.length ? score : 0;
}