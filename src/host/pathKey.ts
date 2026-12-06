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
 *
 * 【另一个坑：platform 参数必须是「按参数选实现」，不能靠全局 path】
 * 最初这里写的是全局 `path.resolve(cwd, raw)`。函数签名上它接受 `platform`
 * 参数（测试靠它覆盖两个分支），但实现只看「**当前运行**平台」的语义：
 *   - 在 Linux/macOS 上，`path.resolve` 不认 `E:\` 这种盘符写法，
 *     会把 win32 绝对路径当成**相对路径**拼到 cwd 后面；
 *   - 于是注入 `platform="win32"` 的用例在 CI 的 Linux runner 上必然失败：
 *       actual   /home/runner/work/radian/radian/E:\std\proj/e:/std/proj/src/a.ts
 *       expected E:\std\proj\src\a.ts
 * 这既是测试跨平台失败的根因，也是**接口契约缺陷**：参数说"按 win32 处理"，
 * 实际行为却随运行环境漂移，这类不一致以后非常难查。
 * 修法：显式选 `path.win32` / `path.posix`。这两个实现都是纯字符串运算，
 * 与运行平台无关，所以本地（Windows）也能覆盖 CI（Linux）的分支。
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
  // 按**参数**选 path 实现，而不是用全局 `path`（后者只看当前运行平台）。
  // 为什么不能图省事直接写 `path.resolve(cwd, raw)`：
  //   POSIX 的 resolve 不认识 `E:\` 盘符，会把绝对路径当相对路径拼到 cwd 后面，
  //   导致 win32 语义的测试在 Linux runner 上失败，也让函数行为与参数承诺不一致。
  // `path.win32` / `path.posix` 都是纯字符串运算，跨平台结果一致。
  const impl = platform === "win32" ? path.win32 : path.posix;
  // resolve 对绝对路径会直接采用它，但**会规范化分隔符**并吃掉 `.` / `..`
  // —— 这一步是整个修复的关键，不能因为「已经是绝对路径」就跳过。
  const absPath = impl.resolve(cwd, raw);
  return {
    absPath,
    // Windows 文件系统不区分大小写，但 Map 的 key 区分：同一个文件用 E: 和 e:
    // 记录会变成两条。POSIX 区分大小写，保持原样。
    key: platform === "win32" ? absPath.toLowerCase() : absPath,
  };
}