/**
 * `src/host/sessionFile.ts` 的回归测试。
 *
 * 这个模块替代了原来的 RPC 数据源（`get_tree` / `get_entries`），原因是两条都踩过坑：
 *
 *   1. `get_tree` 返回嵌套树，`JSON.stringify` 在 3000 层时 RangeError
 *      （pi 侧序列化就崩，用户看到 "Maximum call stack size exceeded"）；
 *   2. `get_entries` 依赖 pi 进程活着，用户遇到过
 *      "Couldn't read the session tree: pi stdin pipe closed"。
 *
 * 会话文件**在磁盘上**，pi 崩了照样可读。但文件本身也会坏（用户的一个会话
 * 313 行里有 3 行是截断的），所以这里的重点是容错：
 *   - 半行（pi 正在 append）不能算坏行；
 *   - 真坏行要跳过并计数；
 *   - 超大文件只读尾部且要与行边界对齐。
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
const outfile = path.join(here, "build", "sessionFile.cjs");

// 这个模块只依赖 node:fs，直接 bundle 就能在 Node 里跑
esbuild.buildSync({
  entryPoints: [path.join(root, "src", "host", "sessionFile.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "silent",
});

const { readSessionEntries, inferLeafId, resolveLeafId, fileTailId } = await import(pathToFileURL(outfile).href);

// ------------------------------------------------------------------ 工具 ----

/** 造一个临时会话文件，返回路径；测试结束自动清理 */
function tmpSession(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "radian-session-"));
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, lines, "utf8");
  return file;
}

/** 造一行合法的 entry JSON */
const entry = (id, parentId, role = "user", text = "hi") =>
  JSON.stringify({ type: "message", id, parentId, message: { role, content: [{ type: "text", text }] } });

// ------------------------------------------------------------------ 正常 ----

test("sessionFile: reads entries in file order with parentId intact", () => {
  const file = tmpSession([entry("a", null), entry("b", "a", "assistant"), entry("c", "b")].join("\n") + "\n");
  const res = readSessionEntries(file);
  assert.equal(res.skipped, 0);
  assert.equal(res.truncated, false);
  assert.deepEqual(
    res.entries.map((e) => e.id),
    ["a", "b", "c"],
    "顺序必须与文件一致（建树依赖它）",
  );
  assert.equal(res.entries[1].parentId, "a", "parentId 要保留");
  assert.equal(res.entries[1].message.role, "assistant");
});

test("sessionFile: a session header without id is ignored, not counted as corruption", () => {
  // pi 的会话文件第一行是 {"type":"session",...}，没有 id —— 它不是坏行
  const file = tmpSession([JSON.stringify({ type: "session", version: 1 }), entry("a", null)].join("\n") + "\n");
  const res = readSessionEntries(file);
  assert.equal(res.entries.length, 1);
  assert.equal(res.skipped, 0, "没有 id 的行不算坏行");
});

// -------------------------------------------------------------- 容错（核心）----

test("sessionFile: a trailing half-written line is dropped, not reported as corruption", () => {
  // pi 是 append 写入的，读的瞬间最后一行可能还没写完（没有换行符）。
  // 若把它算成坏行，用户会看到一个每次都不同的“坏行数”，非常困惑。
  const file = tmpSession([entry("a", null), entry("b", "a")].join("\n") + "\n" + '{"type":"message","id":"c","parent');
  const res = readSessionEntries(file);
  assert.equal(res.entries.length, 2, "完整的两条要读到");
  assert.equal(res.skipped, 0, "半行不是坏行");
});

test("sessionFile: genuinely corrupted lines are skipped and counted", () => {
  // 用户实际的文件：某次写入被截断，留下半截 JSON + 一行孤立的文本
  const lines = [
    entry("a", null),
    '{"type":"message","id":"broke","parentId":"a","message":{"role":"toolRe',
    "world",
    entry("c", "a"),
  ].join("\n") + "\n";
  const file = tmpSession(lines);
  const res = readSessionEntries(file);
  assert.deepEqual(
    res.entries.map((e) => e.id),
    ["a", "c"],
    "好的行要继续读",
  );
  assert.equal(res.skipped, 2, "两行坏数据要计数并上报");
});

test("sessionFile: an empty file yields an empty result without throwing", () => {
  const file = tmpSession("");
  assert.deepEqual(readSessionEntries(file), { entries: [], skipped: 0, truncated: false });
});

test("sessionFile: a missing file yields an empty result (caller falls back to RPC)", () => {
  const missing = path.join(os.tmpdir(), "radian-does-not-exist-" + Date.now() + ".jsonl");
  const res = readSessionEntries(missing);
  assert.deepEqual(res, { entries: [], skipped: 0, truncated: false });
});

// -------------------------------------------------------------- 超大文件 ----

test("sessionFile: an oversized file is read from the tail, aligned to a line boundary", () => {
  // 只读尾部时，切点很可能落在某一行中间 —— 必须用换行符对齐，
  // 否则会把半截 JSON 计成坏行。
  const rows = [];
  for (let i = 0; i < 400; i++) rows.push(entry("id" + i, i ? "id" + (i - 1) : null, "user", "x".repeat(200)));
  const file = tmpSession(rows.join("\n") + "\n");

  // 只给 32KB 预算，肯定读不全 400 条（约 90KB）
  const res = readSessionEntries(file, 32 * 1024);
  assert.equal(res.truncated, true, "要标记被截断");
  assert.ok(res.entries.length > 0, "尾部内容要能读出来");
  assert.ok(res.entries.length < 400, "确实没读全");
  assert.equal(res.skipped, 0, "切点已对齐行边界，不该产生假坏行");
  // 读到的应当是**最后**若干条
  assert.equal(res.entries[res.entries.length - 1].id, "id399");
});

// ---------------------------------------------------------------- leaf ----

test("inferLeafId: the last entry is the current leaf (append-only file)", () => {
  const entries = [{ id: "a", parentId: null, type: "message" }, { id: "b", parentId: "a", type: "message" }];
  assert.equal(inferLeafId(entries), "b");
});

test("inferLeafId: an empty list has no leaf", () => {
  assert.equal(inferLeafId([]), undefined);
});

// ------------------------------------------------- leaf pin (go here) ----

/**
 * 用户实测 bug：树里点「go here」回退到第一轮，再打开 session tree，
 * 显示的却是**最新一轮**是 current。
 *
 * 根因：pi 的 `navigateTree`（= `sessionManager.branch(id)`）只移动内存里的
 * leaf 指针，**不写任何 entry**；而会话文件是 append-only 的，末尾仍然是
 * 被放弃分支的末端。所以「只看文件末尾」推出来的 leaf 永远是旧分支。
 *
 * 修法：navigate 之后把目标叶子「钉住」（LeafPin），并带上当时文件末尾的 id
 * 作为自动失效开关。
 */
test("resolveLeafId: a pinned leaf wins while the file has not grown", () => {
  // u1 → a1 是回退点；u2 → a2 是被放弃的分支（文件末尾仍在 a2）
  const entries = [
    { id: "u1", parentId: null, type: "message" },
    { id: "a1", parentId: "u1", type: "message" },
    { id: "u2", parentId: "a1", type: "message" },
    { id: "a2", parentId: "u2", type: "message" },
  ];
  const pin = { leafId: "a1", fileLastEntryId: "a2" };

  const res = resolveLeafId(entries, pin);
  assert.equal(res.leafId, "a1", "钉住生效：回退点是当前叶子，而不是文件末尾 a2");
  assert.equal(res.pinValid, true, "文件没长大 → 钉住值继续有效");

  // 没有钉住值时退回旧行为
  assert.equal(resolveLeafId(entries).leafId, "a2");
  assert.equal(resolveLeafId(entries).pinValid, false);
});

test("resolveLeafId: the pin expires as soon as the session grows", () => {
  // 用户从回退点继续对话 → pi append 了新条目 → 真实叶子 = 文件末尾
  const entries = [
    { id: "u1", parentId: null, type: "message" },
    { id: "a1", parentId: "u1", type: "message" },
    { id: "u3", parentId: "a1", type: "message" },
    { id: "a3", parentId: "u3", type: "message" },
  ];
  const stale = { leafId: "a1", fileLastEntryId: "a2" }; // 末尾已变（a2 → a3）
  const res = resolveLeafId(entries, stale);
  assert.equal(res.leafId, "a3", "文件长过了 → 回到「最后一条就是叶子」");
  assert.equal(res.pinValid, false, "过期要能被调用方看出来（好清掉脏状态）");
});

test("resolveLeafId: a pin pointing outside the file is ignored", () => {
  // 切换会话等异常情况：钉住的 id 不在这份文件里就不能用，
  // 否则 active 链会是空的，整棵树都会变成 offbranch。
  const entries = [
    { id: "x1", parentId: null, type: "message" },
    { id: "x2", parentId: "x1", type: "message" },
  ];
  const res = resolveLeafId(entries, { leafId: "gone", fileLastEntryId: "x2" });
  assert.equal(res.leafId, "x2");
  assert.equal(res.pinValid, false);
});

test("fileTailId: returns the last entry id, undefined for a missing file", () => {
  const file = tmpSession([entry("t1", null, "user", "q"), entry("t2", "t1", "assistant", "a")].join("\n") + "\n");
  assert.equal(fileTailId(file), "t2");
  assert.equal(fileTailId(path.join(os.tmpdir(), "pi-nope-" + Date.now() + ".jsonl")), undefined);
});

test("sessionFile: end-to-end — a corrupted session still produces a usable tree input", () => {
  // 组合验证：坏行 + 半行 + 正常行混在一起，喂给 buildSessionTreeFromEntries 之前
  // 的数据必须是干净的、可建树的。
  const lines = [
    JSON.stringify({ type: "session", version: 1 }),
    entry("u0", null, "user", "first question"),
    '{"truncated garbage',
    entry("a0", "u0", "assistant", "answer"),
    entry("u1", "a0", "user", "second question"),
    entry("a1", "u1", "assistant", "answer 2"),
  ].join("\n") + "\n" + '{"type":"message","id":"half';

  const file = tmpSession(lines);
  const res = readSessionEntries(file);
  assert.equal(res.skipped, 1, "只有那一行是真坏");
  // u0 / a0 / u1 / a1 四条：session header 无 id 被忽略，坏行跳过，半行丢弃
  assert.equal(res.entries.length, 4);
  assert.equal(inferLeafId(res.entries), "a1");
  // parentId 链完整，可以建树
  const byId = new Map(res.entries.map((e) => [e.id, e]));
  assert.equal(byId.get("a1").parentId, "u1");
  assert.equal(byId.get("u1").parentId, "a0");
});