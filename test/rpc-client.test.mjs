import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { locatePi, queueItemText, RpcClient } from "./build/rpc.cjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const mockPi = path.join(here, "mock-pi.mjs");

function mockLaunch(scenario = "normal") {
  return { command: process.execPath, prefixArgs: [mockPi, scenario], display: "mock" };
}

function collect(client) {
  const events = [];
  const ui = [];
  client.on("event", (e) => events.push(e));
  client.on("uiRequest", (r) => ui.push(r));
  return { events, ui };
}

test("framing: CRLF records and U+2028/U+2029 inside strings", async () => {
  const client = new RpcClient(mockLaunch(), os.tmpdir(), []);
  const { events } = collect(client);
  await client.start();
  await client.request("prompt", { message: "hi" });
  await waitFor(() => events.some((e) => e.type === "agent_settled"));
  const delta = events.find((e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta");
  assert.equal(delta.assistantMessageEvent.delta, "Hello world !");
  const end = events.find((e) => e.type === "message_end" && e.message?.role === "assistant");
  assert.equal(end.message.content[0].text, "Hello world !");
  await client.shutdown();
});

test("correlation: out-of-order responses resolve by id", async () => {
  const client = new RpcClient(mockLaunch(), os.tmpdir(), []);
  await client.start();
  const [stats, state] = await Promise.all([client.request("get_session_stats"), client.request("get_state")]);
  assert.equal(stats.tokens.total, 100);
  assert.equal(state.model.id, "test-model");
  await client.shutdown();
});

test("error response rejects with the error message", async () => {
  const client = new RpcClient(mockLaunch(), os.tmpdir(), []);
  await client.start();
  await assert.rejects(() => client.request("bad_command"), /nope/);
  await client.shutdown();
});

test("event sequence: prompt → tool events → agent_settled", async () => {
  const client = new RpcClient(mockLaunch(), os.tmpdir(), []);
  const { events } = collect(client);
  await client.start();
  await client.request("prompt", { message: "hi" });
  await waitFor(() => events.some((e) => e.type === "agent_settled"));
  const types = events.map((e) => e.type);
  for (const expected of [
    "agent_start",
    "message_start",
    "message_update",
    "message_end",
    "tool_execution_start",
    "tool_execution_update",
    "tool_execution_end",
    "agent_settled",
  ]) {
    assert.ok(types.includes(expected), `missing ${expected}`);
  }
  const toolEnd = events.find((e) => e.type === "tool_execution_end");
  assert.equal(toolEnd.isError, false);
  assert.equal(toolEnd.result.details.exit_code, 0);
  await client.shutdown();
});

test("extension UI subprotocol: confirm request/response", async () => {
  const client = new RpcClient(mockLaunch("ui"), os.tmpdir(), []);
  const { events, ui } = collect(client);
  await client.start();
  await client.request("prompt", { message: "hi" });
  await waitFor(() => ui.length > 0);
  assert.equal(ui[0].method, "confirm");
  assert.equal(ui[0].title, "Allow bash?");
  client.respondUi(ui[0].id, { confirmed: false });
  await waitFor(() => events.some((e) => e.type === "agent_settled"));
  const toolEnd = events.find((e) => e.type === "tool_execution_end");
  assert.equal(toolEnd.isError, true);
  await client.shutdown();
});

test("shutdown: stdin EOF → expected exit", async () => {
  const client = new RpcClient(mockLaunch(), os.tmpdir(), []);
  await client.start();
  let exitInfo;
  client.on("exit", (info) => (exitInfo = info));
  await client.shutdown();
  assert.ok(exitInfo, "exit event fired");
  assert.equal(exitInfo.expected, true);
  assert.equal(client.alive, false);
});

test("unexpected exit rejects pending requests", async () => {
  const client = new RpcClient(mockLaunch("exit-early"), os.tmpdir(), []);
  let exitInfo;
  client.on("exit", (info) => (exitInfo = info));
  await client.start();
  // mock exits at +30ms; slow_command would answer at +500ms → in-flight rejection
  await assert.rejects(() => client.request("slow_command", {}, 5000), /exited/);
  assert.equal(exitInfo.expected, false);
  assert.equal(exitInfo.code, 3);
  // requests after exit reject immediately
  await assert.rejects(() => client.request("get_state"), /not running/);
});

test("locator: Windows managed install prefers node + launcher (no shell)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loc-"));
  fs.writeFileSync(path.join(dir, "pi.cmd"), "@node \"%~dp0pi-launcher.js\" %*\n");
  fs.writeFileSync(path.join(dir, "pi-launcher.js"), "// launcher\n");
  const launch = locatePi(path.join(dir, "pi.cmd"), "win32", { PATH: "" }, dir);
  assert.equal(launch.command, "node");
  assert.deepEqual(launch.prefixArgs, [path.join(dir, "pi-launcher.js")]);
  assert.ok(!launch.shell);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("locator: npm-style .cmd without launcher falls back to shell", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loc-"));
  fs.writeFileSync(path.join(dir, "pi.cmd"), "@node cli.js %*\n");
  const launch = locatePi(path.join(dir, "pi.cmd"), "win32", { PATH: "" }, dir);
  assert.equal(launch.shell, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("locator: POSIX pi script spawns directly; PATH scan works", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loc-"));
  const pi = path.join(dir, "pi");
  fs.writeFileSync(pi, "#!/bin/sh\nexec node launcher.js \"$@\"\n");
  const launch = locatePi(undefined, "linux", { PATH: dir }, os.homedir());
  assert.equal(launch.command, pi);
  assert.deepEqual(launch.prefixArgs, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("locator: missing configured path returns undefined (no silent fallback)", () => {
  const launch = locatePi("/nonexistent/pi", "linux", { PATH: "" }, "/nonexistent-home");
  assert.equal(launch, undefined);
});

function waitFor(cond, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("waitFor timeout"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("locator: probeVersion shares one spawn across concurrent callers", async () => {
  // 多标签重启恢复时，每个 tab 的 controller.start() 都会 probe 一次版本。
  // 没有缓存时 N 个 tab 会同时 spawn N 次 `pi --version`（每次最多 10s），
  // Windows 上 spawn 排长队 → 主进程起不来 → 「切到另一个会话偶尔恢复失败」。
  // 缓存 Promise 之后并发调用共享同一次探测。
  const { probeVersion, clearVersionCache } = await import("./build/rpc.cjs");

  clearVersionCache();
  const launch = { command: process.execPath, prefixArgs: ["-e", "console.log('9.9.9')"], shell: false };

  const a = probeVersion(launch);
  const b = probeVersion(launch);
  assert.equal(a, b, "同一 launch 的并发调用应复用同一个 Promise（只 spawn 一次）");

  // 不校验具体字符串：probeVersion 会在 prefixArgs 后面追加 `--version`，
  // 这里只关心"并发调用共享同一次 spawn、且能拿到结果"。
  const v = await a;
  assert.ok(typeof v === "string" && v.length > 0, "应拿到版本号");

  // 完成后仍然复用（不再 spawn）
  const c = probeVersion(launch);
  assert.ok(await c, "后续调用应直接命中缓存");

  // 不同 launch（不同参数）不共享
  clearVersionCache();
  const other = { command: process.execPath, prefixArgs: ["-e", "console.log('8.8.8')"], shell: false };
  assert.notEqual(probeVersion(launch), probeVersion(other), "不同 launch 不能共享缓存");
});

test("queueItemText: an image-only queued message never leaks base64", () => {
  // 用户实测反馈：往队列里粘一张图，那条 chip 变成一屏乱码「看不了」。
  //
  // 根因是旧实现在认不出形状时用 `JSON.stringify(item)` 兜底 ——
  // 图片是 base64，整串打出来就是几十万字符。现在只允许「文本 + [image] 计数」，
  // 认不出的形状退回一句占位。
  const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  // 1) 只有图片
  assert.equal(queueItemText({ content: [{ type: "image", data: b64, mimeType: "image/png" }] }), "[image]");
  // 2) 文字 + 两张图：文字在前，图只计数
  assert.equal(
    queueItemText({ content: [{ type: "text", text: "看下这个" }, { type: "image", data: b64 }, { type: "image", data: b64 }] }),
    "看下这个 [2 images]",
  );
  // 3) 纯字符串（pi 的 `_steeringMessages` 存的就是这种）
  assert.equal(queueItemText("直接是字符串"), "直接是字符串");
  // 4) 认不出的形状：给占位，不给载荷
  const weird = queueItemText({ kind: "unknown", payload: b64 });
  assert.equal(weird, "(queued message)");
  assert.ok(!weird.includes("iVBOR"), "不能把 base64 打出来");
  assert.ok(!weird.includes("payload"), "不能把原始对象打出来");
});
