/**
 * 打包脚本：产出 `radian-<version>.vsix`。
 *
 * 历史：这里曾经是「变体打包」脚本 —— 同时维护两套 webview 实现时，
 * 需要生成两个能区分开的 vsix（文件名 / displayName / 默认 UI 配置都不同），
 * 因此要临时改写 package.json 再 finally 还原。
 *
 * 只剩一套 UI 之后，这些机制全部不需要了：
 *   - 不再改写 package.json（也就不需要备份 / 还原 / 校验）；
 *   - vsix 名字固定为 `radian-<version>.vsix`，扩展列表里就叫 "Radian"；
 *   - 唯一保留的便利：`--out <路径>` 可以自定义输出位置（CI 里偶尔要）。
 *
 * 用法：
 *   node scripts/package.mjs
 *   node scripts/package.mjs --out dist/radian.vsix
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

/** 解析 `--out <path>`（可选）；缺省产出仓库根目录下的 `radian-<version>.vsix` */
function parseOut() {
  const idx = process.argv.indexOf("--out");
  const value = idx >= 0 ? process.argv[idx + 1] : undefined;
  if (value === "") {
    console.error("usage: node scripts/package.mjs [--out <file.vsix>]");
    process.exit(1);
  }
  return value ?? `radian-${pkg.version}.vsix`;
}

const vsixName = parseOut();
const out = path.isAbsolute(vsixName) ? vsixName : path.join(root, vsixName);

console.log(`packaging ${pkg.name}@${pkg.version} → ${vsixName}`);
// `--no-dependencies`：依赖已由 esbuild / vite 打进 dist，不需要把 node_modules 塞进包；
// `shell: true` 让 Windows 上能找到 vsce.cmd。
execSync(`npx vsce package --no-dependencies --out "${vsixName}"`, { cwd: root, stdio: "inherit", shell: true });
console.log(`\nDONE  ${out}`);