/**
 * Vue 版 webview 的挂载入口。
 *
 *   Vue:    createApp(App).mount(el)
 *
 * 这个文件只在构建期被 Vite 读一次，产物是 `dist/webview.js`（IIFE）。
 * 面板 HTML 由宿主 `chatViewProvider.renderHtml()` 生成，里面只有
 * `<div id="root">` + 一个 `<script nonce=…>`，所以挂载点固定是 `#root`。
 */
import { createApp } from "vue";
import App from "./App.vue";

const host = document.getElementById("root");
if (host) {
  createApp(App).mount(host);
} else {
  // 理论上不会发生（宿主模板里必定有 #root）。
  // 保留兜底：万一 HTML 模板改坏了，至少控制台能看到原因，而不是静默白屏。
  console.error("[radian:vue] mount point #root not found in the webview document");
}