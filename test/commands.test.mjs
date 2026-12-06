/**
 * 内置斜杠命令的解析 / 决策 / 分组（纯函数）。
 *
 * 独立成文件的原因：这些函数在 `src/shared/commands.ts`（宿主与视图层共用），
 * 不属于 webview-shared 的纯界面逻辑，单独打包测试更直接。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const outfile = path.join(here, "build", "commands.cjs");
fs.mkdirSync(path.dirname(outfile), { recursive: true });
esbuild.buildSync({
  entryPoints: [path.join(root, "src", "shared", "commands.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "silent",
});

const cmdMod = await import(pathToFileURL(outfile).href);

test("mentions: commands are grouped by source, order preserved", () => {
  const { groupCommands, commandKindOf } = cmdMod;
  assert.equal(commandKindOf("builtin"), "builtin");
  assert.equal(commandKindOf("skill"), "skill");
  assert.equal(commandKindOf(undefined), "other");
  assert.equal(commandKindOf("weird"), "other");

  const groups = groupCommands([
    { name: "compact", source: "builtin" },
    { name: "deploy", source: "extension" },
    { name: "new", source: "builtin" },
    { name: "skill:a", source: "skill" },
    { name: "mystery" },
  ]);
  assert.deepEqual(
    groups.map((g) => g.kind),
    ["builtin", "extension", "skill", "other"],
    "fixed order, empty groups dropped",
  );
  assert.deepEqual(
    groups[0].items.map((i) => i.name),
    ["compact", "new"],
    "original order kept inside a group",
  );
  assert.deepEqual(groupCommands([]), []);
});

// ------------------------------------------------------ built-in commands ----
// pi 的 get_commands 不含 TUI 内置命令，也不能通过 prompt 执行；
// 因此由宿主实现一小套，界面只是把命令名填进输入框。


test("builtin commands: every entry has a plan, and parsing is conservative", () => {
  for (const c of cmdMod.BUILTIN_COMMANDS) {
    assert.ok(cmdMod.planBuiltinCommand(c.name, ""), `plan exists for /${c.name}`);
  }

  // 命中：整条消息就是一个命令
  assert.deepEqual(cmdMod.parseBuiltinCommand("/compact"), { name: "compact", args: "" });
  assert.deepEqual(cmdMod.parseBuiltinCommand("  /model deepseek  "), { name: "model", args: "deepseek" });
  assert.deepEqual(cmdMod.parseBuiltinCommand("/COMPACT"), { name: "compact", args: "" }, "case-insensitive");

  // 不命中：多行 / 行内出现 / 未知命令 / 非扩展命令
  assert.equal(cmdMod.parseBuiltinCommand("/compact\nplease"), undefined, "multi-line is a normal message");
  assert.equal(cmdMod.parseBuiltinCommand("run /compact please"), undefined, "not at the start");
  assert.equal(cmdMod.parseBuiltinCommand("/unknown"), undefined, "unknown command");
  assert.equal(cmdMod.parseBuiltinCommand("/skill:find-skills"), undefined, "skills stay prompts");
  assert.equal(cmdMod.parseBuiltinCommand("/llama"), undefined, "extension commands stay prompts");
});

test("builtin commands: plans are pure intentions", () => {
  const p = cmdMod.planBuiltinCommand;
  assert.deepEqual(p("compact", ""), { kind: "call", method: "compact" });
  assert.deepEqual(p("new", ""), { kind: "call", method: "newSession" });
  assert.deepEqual(p("stop", ""), { kind: "call", method: "abort" });
  assert.deepEqual(p("model", "deepseek"), { kind: "setModel", query: "deepseek" });
  assert.equal(p("model", "").kind, "notice", "no args → usage hint");
  assert.deepEqual(p("thinking", "high"), { kind: "setThinking", level: "high" });
  assert.equal(p("thinking", "").kind, "notice");
  assert.deepEqual(p("export", ""), { kind: "export", format: "html" });
  assert.deepEqual(p("export", "md"), { kind: "export", format: "markdown" });
  assert.equal(p("help", "").kind, "notice");
  assert.equal(p("nope", ""), undefined);
});
