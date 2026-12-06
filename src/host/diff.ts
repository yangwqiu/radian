/**
 * D1/D2: file-change snapshots and native diff viewing.
 * On tool_execution_start for write/edit we snapshot the pre-tool file content;
 * "View diff" opens vscode.diff against a pi-original: virtual document.
 *
 * 布局约定:所有 diff 打开都必须落在「代码列」(由宿主通过 onColumn 注入)。
 * onColumn 允许返回 Promise —— 代码列不存在时宿主会先新建一个空列,
 * 因此调用点必须先 await,不能直接把返回值塞进 options。
 */
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { resolvePathKey } from "./pathKey";

export const DIFF_SCHEME = "pi-original";
export const PROPOSED_SCHEME = "pi-proposed";
const MAX_SNAPSHOTS = 300;

export interface DiffLike {
  snapshot(toolCallId: string, rawPath: string): Promise<void>;
  originalFor(toolCallId: string): string | null | undefined;
  pathFor(toolCallId: string): string | undefined;
  setProposed(toolCallId: string, rawPath: string, content: string): void;
  dropProposed(toolCallId: string): void;
  hasProposed(toolCallId: string): boolean;
  hasSnapshot(toolCallId: string): boolean;
  restore(toolCallId: string): Promise<boolean>;
  versionsFor(): { path: string; versions: { toolCallId: string; label: string }[] }[];
  openReview(toolCallId: string): Promise<void>;
  closeReview(toolCallId: string): Promise<void>;
  addChanged(toolCallId: string, rawPath: string): void;
  resetRun(): void;
  changedRelPaths(): string[];
}

/** H6: byte-based caps — entry counts alone allow hundreds of MB of file bodies. */
const SNAPSHOT_BYTE_CAP = 64 * 1024 * 1024;
const PROPOSED_BYTE_CAP = 32 * 1024 * 1024;

export class DiffStore implements vscode.TextDocumentContentProvider, DiffLike {
  /**
   * where diffs should open — never the chat column.
   *
   * 返回值可以是 Promise:宿主在「当前没有非聊天列」时会先异步新建一个空列,
   * 所以下面所有使用点都写成 `await this.onColumn?.()`。
   */
  onColumn?: () => vscode.ViewColumn | undefined | Promise<vscode.ViewColumn | undefined>;
  private snapshots = new Map<string, { absPath: string; original: string | null }>();
  private proposed = new Map<string, { absPath: string; content: string }>();
  /**
   * 路径 → 首次改动它的 toolCallId。
   *
   * key 是 `keyOf(resolvePath(...))`（Windows 上小写化，保证同一文件只有一条）；
   * value 里再存一份**原始**绝对路径，这样列表显示时不会被小写化污染。
   */
  private firstByPath = new Map<string, { toolCallId: string; absPath: string }>();
  private fileVersions = new Map<string, { toolCallId: string; label: string }[]>();
  private order: string[] = [];
  private snapshotBytes = 0;
  private proposedBytes = 0;

  constructor(private cwd: string) {}

  /**
   * 把工具给的路径解析成绝对路径（分隔符已规范化）。
   *
   * 细节与踩过的坑见 `./pathKey.ts` —— 一句话：绝对路径**也必须**过 `path.resolve`，
   * 否则 `e:/…` 和 `E:\…` 会变成两个不同的 Map key，导致「有快照却打不开 diff」。
   */
  resolvePath(rawPath: string): string {
    return resolvePathKey(this.cwd, rawPath).absPath;
  }

  /**
   * Map 查找用的 key：在 `resolvePath` 的基础上再吃掉大小写差异（仅 Windows）。
   */
  private keyOf(absPath: string): string {
    return resolvePathKey(this.cwd, absPath).key;
  }

  async snapshot(toolCallId: string, rawPath: string): Promise<void> {
    const absPath = this.resolvePath(rawPath);
    let original: string | null = null;
    try {
      original = await fs.promises.readFile(absPath, "utf8");
    } catch {
      original = null; // new file
    }
    // N18: re-snapshot of same id must not double-count bytes.
    const prev = this.snapshots.get(toolCallId);
    if (prev) this.snapshotBytes -= prev.original?.length ?? 0;
    else this.order.push(toolCallId);
    this.snapshots.set(toolCallId, { absPath, original });
    this.snapshotBytes += original?.length ?? 0;
    // 与 firstByPath 同样用规范化 key：否则同一个文件从 `e:/` 和 `E:\` 进来
    // 会变成两条独立的版本链（Changes 面板里出现两个同名条目）
    const versionKey = this.keyOf(absPath);
    const chain = this.fileVersions.get(versionKey) ?? [];
    chain.push({ toolCallId, label: `v${chain.length + 1}` });
    this.fileVersions.set(versionKey, chain);
    while (this.order.length > MAX_SNAPSHOTS || this.snapshotBytes > SNAPSHOT_BYTE_CAP) {
      const evict = this.order.shift();
      if (evict === undefined) break;
      const old = this.snapshots.get(evict);
      this.snapshotBytes -= old?.original?.length ?? 0;
      this.snapshots.delete(evict);
    }
  }

  dropProposed(toolCallId: string): void {
    const old = this.proposed.get(toolCallId);
    if (old) this.proposedBytes -= old.content.length;
    this.proposed.delete(toolCallId);
  }

  addChanged(toolCallId: string, rawPath: string): void {
    const absPath = this.resolvePath(rawPath);
    const key = this.keyOf(absPath);
    if (!this.firstByPath.has(key)) this.firstByPath.set(key, { toolCallId, absPath });
  }

  resetRun(): void {
    this.firstByPath.clear();
    // H6: proposed drafts are meaningless once a run ends; snapshots stay for
    // historical diff buttons.
    this.proposed.clear();
    this.proposedBytes = 0;
  }

  changedRelPaths(): string[] {
    // 用 value 里的原始路径算相对路径 —— key 在 Windows 上被小写化了，
    // 直接拿 key 会让列表显示成 `e:\std\...`
    return [...this.firstByPath.values()].map(
      (v) => path.relative(this.cwd, v.absPath) || path.basename(v.absPath),
    );
  }

  originalFor(toolCallId: string): string | null | undefined {
    return this.snapshots.get(toolCallId)?.original;
  }

  pathFor(toolCallId: string): string | undefined {
    return this.snapshots.get(toolCallId)?.absPath;
  }

  setProposed(toolCallId: string, rawPath: string, content: string): void {
    this.dropProposed(toolCallId);
    this.proposed.set(toolCallId, { absPath: this.resolvePath(rawPath), content });
    this.proposedBytes += content.length;
    while (this.proposedBytes > PROPOSED_BYTE_CAP) {
      const oldest = this.proposed.keys().next().value;
      if (oldest === undefined) break;
      this.dropProposed(oldest);
    }
  }

  hasProposed(toolCallId: string): boolean {
    return this.proposed.has(toolCallId);
  }

  hasSnapshot(toolCallId: string): boolean {
    return this.snapshots.has(toolCallId);
  }

  /** Per-file snapshot version chain for the Changes panel. */
  versionsFor(): { path: string; versions: { toolCallId: string; label: string }[] }[] {
    return [...this.fileVersions.entries()]
      .filter(([p]) => this.snapshots.has([...this.fileVersions.get(p)!].pop()!.toolCallId))
      .map(([p, versions]) => ({ path: path.relative(this.cwd, p) || path.basename(p), versions }));
  }

  /** Safety net: write the pre-change content back (delete if pi created it). */
  async restore(toolCallId: string): Promise<boolean> {
    const snap = this.snapshots.get(toolCallId);
    if (!snap) return false;
    if (snap.original === null) {
      await fs.promises.unlink(snap.absPath);
    } else {
      await fs.promises.writeFile(snap.absPath, snap.original, "utf8");
    }
    return true;
  }

  /** H3: open the pending diff (pre-tool snapshot vs proposed content). */
  async openReview(toolCallId: string): Promise<void> {
    const snap = this.snapshots.get(toolCallId);
    const prop = this.proposed.get(toolCallId);
    if (!snap || !prop) return;
    const originalUri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: "/" + encodeURIComponent(toolCallId) });
    const proposedUri = vscode.Uri.from({ scheme: PROPOSED_SCHEME, path: "/" + encodeURIComponent(toolCallId) });
    // 先 await 拿列号:绝不能让 diff 掉进聊天列（否则聊天标签会被顶掉）
    const column = await this.onColumn?.();
    await vscode.commands.executeCommand(
      "vscode.diff",
      originalUri,
      proposedUri,
      `Review: ${path.basename(prop.absPath)} (pi pending)`,
      { preview: true, viewColumn: column },
    );
  }

  /** Close the pending review tab once the call is resolved. */
  async closeReview(toolCallId: string): Promise<void> {
    const target = "/" + encodeURIComponent(toolCallId);
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        if (
          input instanceof vscode.TabInputTextDiff &&
          input.modified.scheme === PROPOSED_SCHEME &&
          input.modified.path === target
        ) {
          await vscode.window.tabGroups.close(tab);
        }
      }
    }
    this.dropProposed(toolCallId);
  }

  /** N3: close stale diff/review tabs when the folder (and store) goes away. */
  async dispose(): Promise<void> {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        const uris =
          input instanceof vscode.TabInputTextDiff
            ? [input.original, input.modified]
            : input instanceof vscode.TabInputText
              ? [input.uri]
              : [];
        if (uris.some((u) => u.scheme === DIFF_SCHEME || u.scheme === PROPOSED_SCHEME)) {
          await vscode.window.tabGroups.close(tab);
        }
      }
    }
    this.snapshots.clear();
    this.proposed.clear();
    this.firstByPath.clear();
    this.snapshotBytes = 0;
    this.proposedBytes = 0;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    // N18: malformed uri must not throw inside the provider.
    let id: string;
    try {
      id = decodeURIComponent(uri.path.replace(/^\//, ""));
    } catch {
      return "";
    }
    if (uri.scheme === PROPOSED_SCHEME) return this.proposed.get(id)?.content ?? "";
    return this.snapshots.get(id)?.original ?? "";
  }

  async openDiff(toolCallId: string): Promise<void> {
    const snap = this.snapshots.get(toolCallId);
    if (!snap) {
      void vscode.window.showInformationMessage("Radian: no snapshot for this change (restored session or evicted).");
      return;
    }
    const originalUri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: "/" + encodeURIComponent(toolCallId) });
    const modifiedUri = vscode.Uri.file(snap.absPath);
    const title = `${path.basename(snap.absPath)} ↔ pi change`;
    // 同样先 await 解析列号,再打开 diff
    const column = await this.onColumn?.();
    await vscode.commands.executeCommand("vscode.diff", originalUri, modifiedUri, title, {
      preview: true,
      viewColumn: column,
    });
  }

  /**
   * 打开「本次运行改过的文件」。
   *
   * @param rawPath 相对路径（可以是 cwd 相对的，也接受绝对路径）
   * @param mode    `diff`（默认）打开快照 vs 当前的差异；`file` 直接打开文件本身。
   *                `diff` 模式下如果这个文件没有快照（历史会话、或改动来自别处），
   *                自动退回打开文件 —— 与其给一个空 diff，不如让用户看到内容。
   */
  async openChanged(rawPath: string, mode: "diff" | "file" = "diff"): Promise<void> {
    const absPath = this.resolvePath(rawPath);
    const toolCallId = mode === "diff" ? this.firstByPath.get(this.keyOf(absPath))?.toolCallId : undefined;
    if (!toolCallId) {
      // 没有快照（或用户明确要看文件）:直接开文件,同样用代码列
      const column = await this.onColumn?.();
      void vscode.window.showTextDocument(vscode.Uri.file(absPath), { viewColumn: column });
      return;
    }
    await this.openDiff(toolCallId);
  }
}