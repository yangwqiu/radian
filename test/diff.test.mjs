/**
 * `src/host/diff.ts` 的回归测试 —— 这个文件之前没有覆盖。
 *
 * 它管的是「写入前快照 → 事前 diff 审查 → 一键撤销」这条链路，
 * 是这个扩展最实在的功能之一，却一直靠手测。核心逻辑（快照、恢复、
 * 变更列表、proposed 草稿）完全不碰 vscode，只是顶部有一个
 * `import * as vscode` 把整块拖成了「没法在 Node 里加载」。
 *
 * 这里用 esbuild 的 `alias` 把 `vscode` 指到 `test/vscode-stub.cjs`，
 * 只桩到「加载不报错」的程度 —— 打开 diff 的那几个方法不在本测试范围内。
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
const outfile = path.join(here, "build", "diff.cjs");

// 每次跑测试重新打包（diff.ts 改动后不会用到旧的产物）
esbuild.buildSync({
  entryPoints: [path.join(root, "src", "host", "diff.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "silent",
  alias: { vscode: path.join(here, "vscode-stub.cjs") },
});

const { DiffStore } = await import(pathToFileURL(outfile).href);

/**
 * 建一个临时工作目录，用完自动删。
 *
 * @param files 初始文件（相对路径 → 内容）
 */
function sandbox(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "radian-diff-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

test("diff: snapshot records the pre-tool content, or null for a new file", async () => {
  const cwd = sandbox({ "a.txt": "before" });
  const store = new DiffStore(cwd);

  // 已存在的文件：记住改动前的内容
  await store.snapshot("t1", "a.txt");
  assert.equal(store.originalFor("t1"), "before");
  assert.equal(store.pathFor("t1"), path.join(cwd, "a.txt"));
  assert.equal(store.hasSnapshot("t1"), true);

  // 新文件：original 是 null（撤销时要删掉，而不是写空字符串）
  await store.snapshot("t2", "new.txt");
  assert.equal(store.originalFor("t2"), null, "新建文件要记成 null，恢复时才会去 unlink");

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: re-snapshotting the same toolCallId does not double count bytes", async () => {
  // N18：同一个 id 被重复快照（pi 可能对一次 edit 触发多次）不能把字节数累加，
  // 否则字节上限会被提前触发，历史快照被无谓驱逐
  const cwd = sandbox({ "a.txt": "12345" });
  const store = new DiffStore(cwd);
  await store.snapshot("t1", "a.txt");
  await store.snapshot("t1", "a.txt");
  assert.equal(store.originalFor("t1"), "12345");
  assert.equal(store.versionsFor().length, 1, "同一 toolCallId 不应产生两条版本");

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: changedRelPaths returns paths relative to cwd, in first-change order", async () => {
  const cwd = sandbox({ "src/a.ts": "x", "b.ts": "y" });
  const store = new DiffStore(cwd);
  store.addChanged("t1", "src/a.ts");
  store.addChanged("t2", "b.ts");
  // 同一个路径第二次改：列表里只出现一次（保留首次的 toolCallId）
  store.addChanged("t3", "src/a.ts");

  const rels = store.changedRelPaths();
  assert.equal(rels.length, 2, "同一文件只出现一次");
  assert.deepEqual(rels, [path.join("src", "a.ts"), "b.ts"]);

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: absolute paths with slashes still match their relative form", async () => {
  // 用户实测过的 bug：pi 的工具参数是 `e:/proj/src/a.ts`（小写盘符 + 正斜杠），
  // 而点击时传回来的是相对路径。compare 靠 resolvePathKey 规范化，否则查不到快照。
  const cwd = sandbox({ "src/a.ts": "x" });
  const store = new DiffStore(cwd);

  const absoluteSlash = path.join(cwd, "src", "a.ts").split(path.sep).join("/");
  store.addChanged("t1", absoluteSlash);

  assert.equal(store.changedRelPaths().length, 1);
  assert.equal(store.changedRelPaths()[0], path.join("src", "a.ts"), "应能还原成 cwd 相对路径");

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: resetRun clears the change list but keeps snapshots for historical diff", () => {
  const cwd = sandbox({ "a.txt": "before" });
  const store = new DiffStore(cwd);
  store.addChanged("t1", "a.txt");
  store.setProposed("t1", "a.txt", "after");

  store.resetRun();

  assert.deepEqual(store.changedRelPaths(), [], "本次运行的变更列表要清空");
  assert.equal(store.hasProposed("t1"), false, "proposed 草稿在新一轮开始时失效");
  assert.equal(store.originalFor("t1"), undefined, "快照本身仍保留，供历史 diff 按钮使用");

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: restore writes the original back, or deletes a file pi created", async () => {
  const cwd = sandbox({ "a.txt": "before" });
  const store = new DiffStore(cwd);

  // ① 已存在的文件被改写 → 恢复成原文
  await store.snapshot("t1", "a.txt");
  fs.writeFileSync(path.join(cwd, "a.txt"), "after", "utf8");
  assert.equal(await store.restore("t1"), true);
  assert.equal(fs.readFileSync(path.join(cwd, "a.txt"), "utf8"), "before");

  // ② pi 新建的文件 → 恢复等于删除
  await store.snapshot("t2", "created.txt");
  fs.writeFileSync(path.join(cwd, "created.txt"), "hello", "utf8");
  assert.equal(await store.restore("t2"), true);
  assert.equal(fs.existsSync(path.join(cwd, "created.txt")), false, "新建的文件应被删除");

  // ③ 没有快照的 id → false（不抛）
  assert.equal(await store.restore("nope"), false);

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: proposed drafts are served to the diff view and dropped on demand", () => {
  const cwd = sandbox({ "a.txt": "before" });
  const store = new DiffStore(cwd);
  store.setProposed("t1", "a.txt", "after");
  assert.equal(store.hasProposed("t1"), true);

  // 虚拟文档：`pi-proposed:<toolCallId>` 返回待写入内容
  assert.equal(store.provideTextDocumentContent({ path: "/t1", scheme: "pi-proposed" }), "after");

  store.dropProposed("t1");
  assert.equal(store.hasProposed("t1"), false);
  assert.equal(store.provideTextDocumentContent({ path: "/t1", scheme: "pi-proposed" }), "");

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: the original virtual document serves the snapshot", async () => {
  const cwd = sandbox({ "a.txt": "before" });
  const store = new DiffStore(cwd);
  await store.snapshot("t1", "a.txt");
  assert.equal(store.provideTextDocumentContent({ path: "/t1", scheme: "pi-original" }), "before");
  // 新文件：原文是空（diff 里表现为「整份都是新增」）
  await store.snapshot("t2", "new.txt");
  assert.equal(store.provideTextDocumentContent({ path: "/t2", scheme: "pi-original" }), "");

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("diff: versionsFor groups snapshots per file, newest last", async () => {
  const cwd = sandbox({ "a.txt": "v0" });
  const store = new DiffStore(cwd);
  await store.snapshot("t1", "a.txt");
  await store.snapshot("t2", "a.txt");

  const versions = store.versionsFor();
  assert.equal(versions.length, 1, "同一文件只有一条版本链");
  assert.equal(versions[0].path, "a.txt");
  assert.deepEqual(
    versions[0].versions.map((v) => v.label),
    ["v1", "v2"],
    "版本号按快照顺序递增",
  );

  fs.rmSync(cwd, { recursive: true, force: true });
});