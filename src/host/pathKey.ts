/**
 * 「同一个文件」的规范化路径标识。
 *
 * 单独抽成模块是因为它藏着一个很难发现的 bug（用户实测：点「本次改动的文件」
 * 打开的是文件、不是 diff）：
 *
 *   pi 的工具参数经常是 `e:/std/proj/src/a.ts` —— **小写盘符 + 正斜杠**；
 *   而工作区路径是 `E:\std\proj`。
 *
 *   旧实现 `path.isAbsolute(raw) ? raw : path.resolve(cwd, raw)` 对绝对路径
 *   原样返回，于是：
 *     - 记录时 Map 的 key = `e:/std/proj/src/a.ts`（正斜杠、小写）
 *     - 点击时传回来的是相对路径 `src\a.ts`，解析成 `E:\std\proj\src\a.ts`（反斜杠、大写）
 *     - 两个字符串不相等 → 查不到 → 退回「直接打开文件」
 *
 *   明明有快照却打不开 diff，根因就是**字符串形态**不一致，和快照本身没关系。
 *
 * 修法：绝对路径也统一过 `path.resolve`（规范分隔符），Windows 上再小写化做 key。
 */
import path from "node:path";

/**
 * 把工具给的路径解析成绝对路径 + 一个用于比较的 key。
 *
 * @param cwd     工作目录（相对路径的基准）
 * @param raw     工具参数里的原始路径，可能是相对路径、`E:/…`、`e:\\…` 等各种写法
 * @param platform 目标平台（默认当前平台；注入是为了让测试能覆盖 Windows 分支）
 * @returns `absPath` 供打开文件/uri 使用；`key` 供 Map 比较使用
 *
 * @example
 *   // cwd = E:\proj, raw = e:/proj/src/a.ts
 *   // absPath = E:\proj\src\a.ts   （分隔符已统一）
 *   // key     = e:\proj\src\a.ts   （win32 小写化）
 */
export function resolvePathKey(
  cwd: string,
  raw: string,
  platform: NodeJS.Platform = process.platform,
): { absPath: string; key: string } {
  // path.resolve 对绝对路径会直接采用它，但**会规范化分隔符**并吃掉 `.` / `..`
  // —— 这一步是整个修复的关键，不能因为「已经是绝对路径」就跳过。
  const absPath = path.resolve(cwd, raw);
  return {
    absPath,
    // Windows 文件系统不区分大小写，但 Map 的 key 区分：同一个文件用 E: 和 e:
    // 记录会变成两条。POSIX 区分大小写，保持原样。
    key: platform === "win32" ? absPath.toLowerCase() : absPath,
  };
}