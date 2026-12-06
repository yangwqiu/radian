import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";

const watch = process.argv.includes("--watch");

/** @type {import('esbuild').BuildOptions} */
const hostConfig = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  outfile: "dist/extension.js",
  sourcemap: true,
  logLevel: "info",
};

/** @type {import('esbuild').BuildOptions} */
const testConfig = {
  entryPoints: ["test/entry.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  outfile: "test/build/rpc.cjs",
  logLevel: "silent",
};

function copyAssets() {
  fs.mkdirSync("dist/bridge", { recursive: true });
  // The bridge extension is loaded by pi via jiti — ship raw TypeScript, no bundling.
  fs.copyFileSync("src/bridge/pi-vscode-bridge.ts", "dist/bridge/pi-vscode-bridge.ts");
  // webview 样式（Vue 版专用；构件不写 <style>，全部复用这批 class）
  fs.copyFileSync("src/webview-vue/styles.css", "dist/webview.css");
}

if (watch) {
  const contexts = await Promise.all([esbuild.context(hostConfig)]);
  copyAssets();
  fs.watchFile("src/bridge/pi-vscode-bridge.ts", () => copyAssets());
  fs.watchFile("src/webview-vue/styles.css", () => copyAssets());
  await Promise.all(contexts.map((c) => c.watch()));
  console.log("watching...");
} else {
  await Promise.all([esbuild.build(hostConfig), esbuild.build(testConfig)]);
  copyAssets();
}