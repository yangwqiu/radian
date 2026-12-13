/**
 * `src/host/authCheck.ts` 的回归测试。
 *
 * 这个文件管两件事：
 *   1. 探测当前 provider 到底能不能用（spawn `pi auth check --provider X --json`）；
 *   2. 把 pi / 上层抛出的错误文本清洗成给人看的一句话。
 *
 * 为什么要单测：两条都很容易被“看起来能跑”骗过去 ——
 * 解析器遇到 pi 换输出格式时会静默返回 `unknown`（= UI 什么都不显示），
 * 清洗正则写错则会把用户看得懂的前半句一起删掉。两者都不会报错。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const outfile = path.join(here, "build", "authCheck.cjs");

// 立即打包：这个模块**刻意**不 import vscode（只依赖 child_process），
// 所以不需要 alias 桩，直接 bundle 就能在 Node 里跑。
esbuild.buildSync({
  entryPoints: [path.join(root, "src", "host", "authCheck.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "silent",
});

const { parseAuthCheck, buildAuthCheckArgs, cleanPromptError, checkProviderAuth } = await import(
  pathToFileURL(outfile).href
);

// ------------------------------------------------------------------ 解析 ----

test("auth check: parses the three statuses pi can return", () => {
  // 三种状态都要能认出来。ready 带 authType，另外两个带 reason ——
  // 这些字段会被 webview 的 banner 直接用来拼文案，漏读就会显示成通用句子。
  assert.deepEqual(parseAuthCheck('{"status":"ready","provider":"p","authType":"api_key"}', "p"), {
    status: "ready",
    provider: "p",
    reason: undefined,
    authType: "api_key",
  });
  assert.deepEqual(
    parseAuthCheck('{"status":"not_ready","provider":"p","reason":"credentials_not_configured"}', "p"),
    { status: "not_ready", provider: "p", reason: "credentials_not_configured", authType: undefined },
  );
  assert.deepEqual(parseAuthCheck('{"status":"invalid","provider":"p","reason":"invalid_state"}', "p"), {
    status: "invalid",
    provider: "p",
    reason: "invalid_state",
    authType: undefined,
  });
});

test("auth check: anything it cannot understand degrades to unknown (silent)", () => {
  // `unknown` 在 UI 上是**完全静默**的（用户明确要求探测失败不要打扰）。
  // 所以这里的重点是“绝不抛异常、绝不瞎猜成 not_ready”—— 后者会误报一个红条。
  assert.equal(parseAuthCheck("").status, "unknown");
  assert.equal(parseAuthCheck("not json at all").status, "unknown");
  assert.equal(parseAuthCheck('{"noStatus":1}').status, "unknown");
  // pi 将来加了新状态：也走 unknown，宁可不说也不要展示没设计过的文案
  assert.equal(parseAuthCheck('{"status":"half_ready"}').status, "unknown");
  // provider 要能带回，方便日志里定位是哪次探测失败
  assert.equal(parseAuthCheck("garbage", "qwen").provider, "qwen");
});

test("auth check: a leading warning line does not break parsing", () => {
  // 实测在 CI 环境下 pi 会先打一行提示再输出 JSON。直接 JSON.parse 整个 stdout 会炸。
  const stdout = ['warning: something benign', '{"status":"ready","provider":"p","authType":"oauth"}', ""].join("\n");
  assert.equal(parseAuthCheck(stdout).status, "ready");
  assert.equal(parseAuthCheck(stdout).authType, "oauth");
});

test("auth check: the CLI arguments are in the order pi expects", () => {
  // 写成 `auth --provider X check` 会被 pi 当成别的子命令，报错信息很不直观。
  assert.deepEqual(buildAuthCheckArgs("qwen-token-plan-individual-cn"), [
    "auth",
    "check",
    "--provider",
    "qwen-token-plan-individual-cn",
    "--json",
  ]);
});

// ---------------------------------------------------------------- spawn ----

test("auth check: a pi that does not exist resolves to unknown instead of throwing", async () => {
  // 宿主侧调用点没有 try/catch（探测失败要静默），所以这里必须证明它不会抛。
  const res = await checkProviderAuth({ command: "__radian_no_such_pi__", prefixArgs: [] }, process.cwd(), "p", 3000);
  assert.equal(res.status, "unknown");
  assert.equal(res.provider, "p");
});

test("auth check: a hanging command times out and resolves to unknown", async () => {
  // 真实场景：pi 在检查时可能去刷新 OAuth token，网络卡住就永远不返回。
  // 超时必须能自己收尾（并 kill 子进程），不能让面板一直等。
  const started = Date.now();
  // `node -e "setInterval(...)"` 会一直运行，直到被 kill
  const res = await checkProviderAuth(
    { command: process.execPath, prefixArgs: ["-e", "setInterval(() => {}, 1000)"] },
    process.cwd(),
    "p",
    700,
  );
  assert.equal(res.status, "unknown");
  assert.ok(Date.now() - started < 5000, "超时应该在上限附近返回，而不是等到子进程退出");
});

// ------------------------------------------------------- 错误文本清洗 ----

test("cleanPromptError: the absolute docs path is dropped, the useful sentence stays", () => {
  // 用户实际截图里的原文（Windows）。路径带用户名和内部包版本号，
  // 在通知里会撑出一整行，把真正有用的前半句挤走。
  const raw =
    "No API key found for the selected model. Use /login to log into a provider via OAuth or API key. " +
    "See: C:\\Users\\yangw\\.pi\\agent\\install\\releases\\1.5.2\\node_modules\\@earendil-works\\pi-coding-agent\\docs\\providers.md";
  const out = cleanPromptError(raw);
  assert.ok(out.startsWith("No API key found for the selected model."), `前半句要保留，实际：${out}`);
  assert.ok(!out.includes("C:\\Users"), "不能残留带用户名的绝对路径");
  assert.ok(!out.includes("node_modules"), "不能残留内部包路径");
  assert.ok(!out.includes("See:"), "整段 See: 都要去掉");
});

test("cleanPromptError: POSIX and file:// forms are cleaned too", () => {
  const posix = "No API key found. See: /home/u/.pi/docs/providers.md";
  assert.ok(!cleanPromptError(posix).includes("/home/u"), "POSIX 绝对路径也要清");
  const file = "No API key found. See: file:///home/u/.pi/docs/models.md";
  assert.ok(!cleanPromptError(file).includes("file:///"), "file:// 形式也要清");
});

test("cleanPromptError: a bare node_modules path is removed even without the See: prefix", () => {
  // 兜底：pi 有些错误不是 `See: ...` 的形状，直接甩一个负载路径。
  const raw = "prompt failed: Cannot find module C:\\x\\node_modules\\@earendil-works\\pi\\dist\\main.js";
  const out = cleanPromptError(raw);
  assert.ok(!out.includes("node_modules"), `裸路径也要清，实际：${out}`);
});

test("cleanPromptError: unrelated text is left alone", () => {
  // 不能把正常错误也改坏 —— 这个函数在 prompt 失败路径上无条件执行。
  const plain = "prompt failed: network unreachable";
  assert.equal(cleanPromptError(plain), plain);
});

