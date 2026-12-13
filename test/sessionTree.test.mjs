/**
 * `src/host/sessionTree.ts` 的回归测试。
 *
 * 这个模块把 pi 的**扁平** entry 列表变成 webview 用的提问列表。
 *
 * 背景（两个连续踩到的坑）：
 *
 *   1. 最早直接用 `get_tree` 的嵌套树 + 递归遍历 —— 链式会话几千层就把
 *      JS 调用栈打爆，界面上显示「session tree 是空的」。
 *   2. 改成迭代后仍然崩，因为 `JSON.stringify` 本身是递归的（实测 3000 层
 *      RangeError）。pi 序列化响应时就炸了，用户看到
 *      「Maximum call stack size exceeded」。
 *
 * 现在改用 `get_entries` 的扁平数组（每个 entry 自带 parentId），
 * 数组深度恒为 3，序列化永不爆栈；建树在我们这边用循环完成。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const outfile = path.join(here, "build", "sessionTree.cjs");

esbuild.buildSync({
  entryPoints: [path.join(root, "src", "host", "sessionTree.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "silent",
});

const { buildSessionTreeFromEntries, turnEndOf } = await import(pathToFileURL(outfile).href);

// ------------------------------------------------------------------ 工具 ----

/** 造一条 user 提问 entry */
const userEntry = (id, parentId, text = "q") => ({
  id,
  parentId,
  type: "message",
  message: { role: "user", content: [{ type: "text", text }] },
});

/** 造一条 assistant 回复 entry */
const assistantEntry = (id, parentId, text = "a") => ({
  id,
  parentId,
  type: "message",
  message: { role: "assistant", content: [{ type: "text", text }] },
});

/** 造一条工具结果 entry */
const toolEntry = (id, parentId) => ({ id, parentId, type: "message", message: { role: "toolResult" } });

/** 造一条结构节点（不显示、不加深缩进） */
const structuralEntry = (id, parentId, type = "branch_summary") => ({ id, parentId, type });

/**
 * 造一条**线性**会话：每个回合一问一答。
 *
 * @param turns 回合数（entry 数 = turns * 2）
 * @returns `{ entries, leafId }`
 */
function linear(turns) {
  const entries = [];
  let parent = null;
  for (let i = 0; i < turns; i++) {
    const u = userEntry("u" + i, parent, "question " + i);
    entries.push(u);
    const a = assistantEntry("a" + i, "u" + i, "answer " + i);
    entries.push(a);
    parent = "a" + i;
  }
  return { entries, leafId: parent };
}

// ------------------------------------------------------------------ 基础 ----

test("sessionTree: only user prompts show up, assistant replies are skipped", () => {
  const { entries, leafId } = linear(3);
  const nodes = buildSessionTreeFromEntries(entries, leafId);
  assert.equal(nodes.length, 3, "三个回合一共有三次提问");
  assert.deepEqual(nodes.map((n) => n.id), ["u0", "u1", "u2"], "顺序要保持提问的先后");
  assert.equal(nodes[0].text, "question 0", "要带出提问原文");
  assert.ok(nodes.every((n) => n.role === "user"));
});

test("sessionTree: depth grows by one per prompt, not per entry", () => {
  // 每个回合还夹着一条 assistant，但缩进只按“第几次提问”递增 ——
  // 否则树会越往下越歪（用户截图反馈过缩进到半屏）。
  const { entries, leafId } = linear(3);
  const nodes = buildSessionTreeFromEntries(entries, leafId);
  assert.deepEqual(nodes.map((n) => n.depth), [0, 1, 2]);
});

test("sessionTree: structural nodes are invisible and do not deepen indentation", () => {
  const entries = [
    userEntry("u0", null, "first"),
    structuralEntry("b1", "u0"),
    userEntry("u1", "b1", "inside wrapper"),
  ];
  const nodes = buildSessionTreeFromEntries(entries, "u1");
  assert.deepEqual(nodes.map((n) => n.id), ["u0", "u1"], "结构节点不该出现在结果里");
  assert.deepEqual(nodes.map((n) => n.depth), [0, 1], "wrapper 是透明层，u1 仍然是第 1 层");
});

test("sessionTree: turnEndId points at the end of that turn, not the next prompt", () => {
  const { entries, leafId } = linear(3);
  const nodes = buildSessionTreeFromEntries(entries, leafId);
  assert.equal(nodes[0].turnEndId, "a0", "第一回合的终点是它自己的回答");
  assert.equal(nodes[1].turnEndId, "a1");
  assert.equal(nodes[2].turnEndId, "a2", "最后一回合走到链尾");
});

test("sessionTree: isLeaf marks the turn the leaf belongs to", () => {
  // 曾经的 bug：`isLeaf` 比较的是 user message 的 id 和 leafId，
  // 而 leafId 指向最后一条 entry（assistant / toolResult），两者永不相等 →
  // 「当前」标记从来没亮过。
  const { entries, leafId } = linear(2);
  const nodes = buildSessionTreeFromEntries(entries, leafId);
  assert.equal(nodes[1].isLeaf, true, "leafId 落在第 2 回合里，那条提问要标当前");
  assert.equal(nodes[0].isLeaf, false);
  assert.equal(nodes.every((n) => n.active), true, "线性会话里全部都在激活链上");
});

test("sessionTree: a fork produces two branches at the same depth", () => {
  // pi 的 fork：同一个提问下挂两个 assistant（两次不同的回答）
  const entries = [
    userEntry("u0", null, "the question"),
    assistantEntry("a1", "u0", "first answer"),
    userEntry("u1", "a1", "follow up"),
    assistantEntry("a2", "u0", "second answer"), // 从 u0 重新开始的分支
  ];
  const nodes = buildSessionTreeFromEntries(entries, "a2");
  assert.ok(
    nodes.map((n) => n.id).includes("u0") && nodes.map((n) => n.id).includes("u1"),
    "两条分支下的提问都要列出",
  );
  const u0 = nodes.find((n) => n.id === "u0");
  const u1 = nodes.find((n) => n.id === "u1");
  assert.equal(u0.depth, 0);
  assert.equal(u1.depth, 1);
  assert.equal(u0.active, true, "u0 在两条分支的交汇处，一定 active");
  assert.equal(u1.active, false, "另一条分支上的提问不该标成 active");
});

// -------------------------------------------------------------- 深会话（核心）----

test("sessionTree: a 5000-entry linear session parses without blowing the stack", () => {
  // 用户报的原始问题：「对话轮数太多，session tree 是空的」。
  // 递归实现在这里必崩（实测 5000 层）；现在必须是普通返回值。
  const turns = 2500; // → 5000 个 entry
  const { entries, leafId } = linear(turns);

  let nodes;
  assert.doesNotThrow(() => {
    nodes = buildSessionTreeFromEntries(entries, leafId);
  }, "5000 条 entry 的会话必须能解析");

  assert.equal(nodes.length, turns, "每个回合一条提问");
  assert.equal(nodes[0].depth, 0);
  assert.equal(nodes[turns - 1].depth, turns - 1, "最深那条的 depth 要正确");
  assert.equal(nodes[turns - 1].isLeaf, true);
});

test("sessionTree: the result is serializable at any depth (the get_tree bug)", () => {
  // 这就是换掉 get_tree 的直接原因：嵌套结构在 3000 层时 JSON.stringify 抛
  // RangeError（实测），而 get_entries 的扁平数组深度恒为 3。
  const turns = 3000;
  const { entries, leafId } = linear(turns);
  // 1) 输入本身能被序列化（pi → 我们这条链路）
  assert.doesNotThrow(() => JSON.stringify(entries), "扁平 entries 必须能序列化");
  // 2) 输出也要能（我们 → webview 的 postMessage）
  const nodes = buildSessionTreeFromEntries(entries, leafId);
  assert.doesNotThrow(() => JSON.stringify(nodes), "树节点列表必须能序列化");
  assert.equal(nodes.length, turns);
});

test("sessionTree: a very deep turn (thousands of tool calls) also survives", () => {
  // 另一种深法：单个回合里塞几千个工具调用 —— 考验 turnEndOf 的循环
  const N = 4000;
  const entries = [userEntry("u0", null, "one question")];
  let parent = "u0";
  for (let i = 0; i < N; i++) {
    const id = "t" + i;
    entries.push(toolEntry(id, parent));
    parent = id;
  }
  const nodes = buildSessionTreeFromEntries(entries, parent);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].turnEndId, "t" + (N - 1), "回合终点要是最深那条");
});

// ---------------------------------------------------------------- 健壮性 ----

test("sessionTree: empty or malformed input returns an empty list instead of throwing", () => {
  assert.deepEqual(buildSessionTreeFromEntries([]), []);
  assert.deepEqual(buildSessionTreeFromEntries(undefined), []);
  assert.doesNotThrow(() => buildSessionTreeFromEntries([{}]));
});

test("sessionTree: a cyclic parent chain does not hang", () => {
  // 损坏的会话文件（自指 / 成环）不能让遍历死循环
  const entries = [
    { id: "a", parentId: "b", type: "message", message: { role: "user", content: "x" } },
    { id: "b", parentId: "a", type: "message", message: { role: "user", content: "y" } },
  ];
  assert.doesNotThrow(() => buildSessionTreeFromEntries(entries, "b"), "有环也不能卡死");
});

test("sessionTree: entries whose parent was pruned are treated as roots", () => {
  // 会话被裁剪过（老 entry 没了）时，orphan 必须还能显示出来，
  // 否则用户会看到一棵空树。
  const entries = [userEntry("u5", "gone-from-the-file", "orphan prompt")];
  const nodes = buildSessionTreeFromEntries(entries, "u5");
  assert.equal(nodes.length, 1, "孤儿节点必须是根，不能丢");
  assert.equal(nodes[0].depth, 0);
});

test("sessionTree: content given as a plain string is still extracted", () => {
  const entries = [{ id: "u0", parentId: null, type: "message", message: { role: "user", content: "plain text" } }];
  const nodes = buildSessionTreeFromEntries(entries, "u0");
  assert.equal(nodes[0].text, "plain text");
});

test("sessionTree: long prompts are flattened and capped for the tree row", () => {
  const long = "a".repeat(500);
  const entries = [
    {
      id: "u0",
      parentId: null,
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "  multi\n\nline   " + long }] },
    },
  ];
  const nodes = buildSessionTreeFromEntries(entries, "u0");
  assert.equal(nodes[0].text.length, 90, "树里一行放不下，截到 90 字符");
  assert.ok(!nodes[0].text.includes("\n"), "换行要压成空格");
  assert.ok(nodes[0].text.startsWith("multi line"), "前导空白要去掉");
});

// ------------------------------------------------- turnEndOf 的语义 ----

test("turnEndOf: rewinding to a prompt lands on the end of its turn", () => {
  // 用户反馈：「rewind 点 4，我希望的是看到 4 和他的回复」。
  const entries = [userEntry("u4", null), assistantEntry("a4", "u4"), toolEntry("t4", "a4"), userEntry("u5", "t4")];
  const childrenOf = buildChildren(entries);
  assert.equal(turnEndOf(entries[0], childrenOf, new Set()), "t4", "要走到下一条提问之前");
  // 没有回复时回到提问自己
  assert.equal(turnEndOf(userEntry("u9", null), childrenOf, new Set()), "u9");
});

test("turnEndOf: at a fork it follows the active branch", () => {
  const entries = [userEntry("u1", null), assistantEntry("old", "u1"), assistantEntry("new", "u1")];
  const childrenOf = buildChildren(entries);
  assert.equal(turnEndOf(entries[0], childrenOf, new Set(["new"])), "new", "应走 active 链上的那条");
  // activeChain 里一条都没有时退回最后一个（最近尝试的那条）
  assert.equal(turnEndOf(entries[0], childrenOf, new Set()), "new");
});

/** 测试辅助：从 entries 建 parent → children（与实现里同样的规则） */
function buildChildren(entries) {
  const map = new Map();
  for (const e of entries) {
    if (!e.parentId) continue;
    const bucket = map.get(e.parentId);
    if (bucket) bucket.push(e);
    else map.set(e.parentId, [e]);
  }
  return map;
}
test("turnEndOf: a branch_summary node never becomes the end of a turn", () => {
  // 开启「回退时总结被离开的分支」后，pi 会 append 一个 `branch_summary`，
  // 而且它常常是共同祖先的**最后一个** child。
  //
  // 旧代码在分叉点无条件取 `kids[kids.length - 1]` —— 于是这一回合的 turnEndId
  // 变成摘要节点，`isLeaf`（turnEndId === leafId）永远为 false，树里 current 徽标消失。
  const entries = [
    { id: "u1", parentId: null, type: "message", message: { role: "user" } },
    { id: "a1", parentId: "u1", type: "message", message: { role: "assistant" } },
    { id: "u2", parentId: "a1", type: "message", message: { role: "user" } },
    { id: "bs", parentId: "a1", type: "branch_summary" },
  ];
  const childrenOf = new Map();
  for (const e of entries) {
    if (!e.parentId) continue;
    const bucket = childrenOf.get(e.parentId) ?? [];
    bucket.push(e);
    childrenOf.set(e.parentId, bucket);
  }
  const byId = new Map(entries.map((e) => [e.id, e]));
  const activeChain = new Set(["a1", "u1"]); // 用户把 leaf 移到了 a1（并开了摘要）

  assert.equal(turnEndOf(byId.get("u1"), childrenOf, activeChain), "a1", "回合结束在 a1，不是摘要节点");

  // 没有 activeChain 信息时（例如读被放弃的旁支）：同样不能落到结构节点上
  assert.equal(turnEndOf(byId.get("u1"), childrenOf, new Set()), "a1");
});
