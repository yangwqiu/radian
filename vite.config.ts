/**
 * Vite 配置 —— **只负责构建 webview**，不接管宿主（Node 侧）。
 *
 * 为什么要单独引入 Vite：
 *   - esbuild **不认识 .vue 单文件组件**（SFC 需要模板编译器），
 *     所以 webview 改由 Vite 构建（它内置 @vitejs/plugin-vue）。
 *   - 宿主（src/extension.ts、src/host/**）仍然走 esbuild.mjs，完全不受影响。
 *
 * 产物：dist/webview.js（IIFE，直接 <script> 加载）
 *      + dist/webview.css（由 esbuild.mjs 从 src/webview-vue/styles.css 复制而来，
 *        SFC 里不写 <style>，全部沿用这一份 class）
 */
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vue()],

  resolve: {
    alias: {
      /**
       * 强制使用 **runtime-only** 的 Vue 构建。
       *
       * 关键原因：VSCode webview 的 CSP 是 `script-src 'nonce-…'`，
       * 而带模板编译器的完整版 Vue 会在运行时用 `new Function` 编译模板 → 被 CSP 直接拦死，
       * 面板一片空白且控制台报 EvalError。SFC 在构建期已经把模板编译成 render 函数，
       * 所以运行时只需要 runtime-only 版本，不需要任何 eval。
       */
      vue: "vue/dist/vue.runtime.esm-bundler.js",
    },
  },

  define: {
    // esm-bundler 版 Vue 需要这几个人工 flag，否则打包会报 "not defined"
    __VUE_OPTIONS_API__: "true", // 保留 Options API（教程/示例里常见，方便学习）
    __VUE_PROD_DEVTOOLS__: "false", // 生产包不挂 devtools
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false", // 非 SSR，无需 hydration 详情
    "process.env.NODE_ENV": '"production"',
  },

  build: {
    outDir: "dist",
    /**
     * **必须 false**：dist 里还有宿主产物 extension.js / bridge/ 等，
     * 让 Vite 清空输出目录会把它们一起删掉（构建顺序无关，删了就是不存在的文件）。
     */
    emptyOutDir: false,
    target: "es2020",
    // IIFE 格式：webview 里是以普通 <script src> 加载的，没有模块系统
    lib: {
      entry: "src/webview-vue/index.ts",
      formats: ["iife"],
      name: "PiChat", // IIFE 的全局名（挂到 window，仅用于避免打包告警）
      fileName: () => "webview.js",
    },
    minify: "esbuild",
    sourcemap: true,
    cssCodeSplit: false,
  },
});