/**
 * `focusTrap.ts` 的单元测试。
 *
 * 为什么单独测纯函数：Tab 圈禁是"模态是否真的模态"的关键，
 * 而它在真实界面里很难验证（要开面板、弹出权限卡、反复按 Tab）。
 * 这里用 jsdom 直接构造一个对话框 DOM，把边界情况逐个钉住：
 *   - Tab 在最后一个元素上 → 绕回第一个；
 *   - Shift+Tab 在第一个元素上 → 绕到最后一个；
 *   - 中间位置 → 交给浏览器（返回 false）；
 *   - 一个可聚焦元素都没有 → 焦点留在容器上，仍然拦住 Tab；
 *   - 焦点跑到容器外 → 拉回容器内。
 *
 * 用法：node --test test/focusTrap.test.mjs
 */

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

const { focusablesIn, trapTab } = await import(
  pathToFileURL(path.join(root, "src", "webview-shared", "focusTrap.ts")).href
).catch(async () => {
  // .ts 不能直接被 node 加载时，退回 esbuild 打包后再 import（与其它测试一致）
  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: [path.join(root, "src", "webview-shared", "focusTrap.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  });
  const code = result.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  return import(url);
});

/**
 * 造一个对话框：容器 + 若干按钮 + 一个输入框 + 一个禁用按钮。
 *
 * @returns {{ dom: JSDOM, root: HTMLElement, buttons: HTMLElement[], input: HTMLElement, disabled: HTMLElement }}
 */
function makeDialog() {
  const dom = new JSDOM(`<!DOCTYPE html><body>
    <button id="outside">outside</button>
    <div id="dialog" tabindex="-1">
      <button id="a">A</button>
      <input id="i" />
      <button id="b">B</button>
      <button id="dead" disabled>dead</button>
    </div>
  </body>`);
  const doc = dom.window.document;
  const root = doc.getElementById("dialog");
  return {
    dom,
    root,
    buttons: [doc.getElementById("a"), doc.getElementById("b")],
    input: doc.getElementById("i"),
    disabled: doc.getElementById("dead"),
    outside: doc.getElementById("outside"),
    doc,
  };
}

test("focusTrap: lists focusable children in DOM order, skipping disabled", () => {
  const { root, buttons, input, disabled } = makeDialog();
  const items = focusablesIn(root);

  assert.deepEqual(
    items.map((el) => el.id),
    ["a", "i", "b"],
    "应按 DOM 顺序列出，跳过 disabled",
  );
  assert.ok(items.includes(input), "输入框也算可聚焦");
  assert.ok(!items.includes(disabled), "disabled 按钮不算");
});

test("focusTrap: Tab on the last element wraps to the first", () => {
  const { root, buttons, doc } = makeDialog();
  const last = buttons[1];
  last.focus();
  assert.equal(doc.activeElement, last);

  const handled = trapTab(root, false);
  assert.equal(handled, true, "应已处理（调用方要 preventDefault）");
  assert.equal(doc.activeElement?.id, "a", "焦点应绕回第一个");
});

test("focusTrap: Shift+Tab on the first element wraps to the last", () => {
  const { root, buttons, doc } = makeDialog();
  const first = buttons[0];
  first.focus();

  const handled = trapTab(root, true);
  assert.equal(handled, true);
  assert.equal(doc.activeElement?.id, "b", "焦点应绕到最后一个");
});

test("focusTrap: Tab in the middle is left to the browser", () => {
  const { root, input } = makeDialog();
  // 焦点在中间的输入框上：既不是第一个也不是最后一个 → 正常前进
  input.focus();
  assert.equal(trapTab(root, false), false, "中间位置应返回 false，交给浏览器处理");
  assert.equal(trapTab(root, true), false, "反向同理");
});

test("focusTrap: Tab is blocked and focus pinned when there is nothing focusable", () => {
  const dom = new JSDOM(`<!DOCTYPE html><body><div id="d" tabindex="-1">plain text</div></body>`);
  const root = dom.window.document.getElementById("d");

  assert.deepEqual(focusablesIn(root), [], "纯文本对话框没有可聚焦元素");

  const handled = trapTab(root, false);
  assert.equal(handled, true, "仍应拦住 Tab");
  assert.equal(dom.window.document.activeElement, root, "焦点应留在对话框本身");
});

test("focusTrap: focus outside the dialog is pulled back in", () => {
  const { root, doc, outside } = makeDialog();
  outside.focus();
  assert.equal(doc.activeElement, outside);

  assert.equal(trapTab(root, false), true);
  assert.equal(doc.activeElement?.id, "a", "正向应拉回第一个");

  outside.focus();
  assert.equal(trapTab(root, true), true);
  assert.equal(doc.activeElement?.id, "b", "反向应拉回最后一个");
});