/**
 * 「这个 provider 到底能不能用」的探测。
 *
 * 为什么需要它：pi 有一个「当前选中的模型」，但它不代表能发请求。
 * 用户能选中一个 provider 却没有任何凭证（`auth.json` 里没条目、环境变量也没设），
 * 这时只有等 prompt 发出去才会收到 `No API key found for the selected model` ——
 * 既晚（用户已经写完问题了）又难看（后面跟着一长串带用户名的绝对路径）。
 *
 * pi 自带一个非交互的探测命令，实测输出：
 *
 *   $ pi auth check --provider deepseek --json
 *   {"status":"not_ready","provider":"deepseek","reason":"credentials_not_configured"}
 *
 *   $ pi auth check --provider qwen-token-plan-individual-cn --json
 *   {"status":"ready","provider":"qwen-token-plan-individual-cn","authType":"api_key"}
 *
 * 三种 status：`ready` / `not_ready` / `invalid`（后者是凭证存在但失效，例如
 * OAuth token 过期）。退出码 0/1/2 与之一一对应，但我们不依赖它 —— 只解析 JSON。
 *
 * ⚠️ 不要用 `get_available_models` 判断能不能用。那个列表的来源是
 * `all.filter(m => configuredProviders.has(m.provider))` —— 只看「有没有条目」，
 * 不验证凭证有效性。实测同一台机器上 available 返回 12 个模型，但凭证是 invalid。
 * 它只适合做零成本粗判：**空数组 = 一个 provider 都没配**。
 *
 * 本模块刻意不 import `vscode`（只依赖 child_process），这样能直接单测。
 */
import { spawn } from "node:child_process";

/** 只取 locator 里我们需要的字段，避免把整个 vscode 依赖链拖进来 */
export interface AuthCheckLaunch {
  command: string;
  prefixArgs: string[];
  shell?: boolean;
}

/**
 * 探测结果。
 *
 * `unknown` 是**我们自己**引入的状态，pi 不会返回它：代表探测本身失败了
 * （pi 不存在、超时、输出不是合法 JSON）。这种情况按用户要求**静默**处理 ——
 * 只在输出频道记一行日志，绝不因为「探测不出结果」去打扰用户。
 */
export type AuthStatusKind = "ready" | "not_ready" | "invalid" | "unknown";

export interface AuthCheckResult {
  status: AuthStatusKind;
  /** 探测的 provider（失败时也会带上，方便日志定位） */
  provider?: string;
  /** pi 给的原因码，例如 `credentials_not_configured` / `invalid_state` */
  reason?: string;
  /** `ready` 时的凭证类型，例如 `api_key` / `oauth` */
  authType?: string;
}

/**
 * 组装 `pi auth check` 的参数。
 *
 * 单独抽出来是为了让测试能锁住参数顺序 —— 这个命令一旦写成
 * `auth --provider X check` 就会被 pi 当成别的子命令，错误信息很难懂。
 *
 * @param provider pi 的 provider id（不是显示名，例如 `qwen-token-plan-individual-cn`）
 * @returns 传给 pi 的参数数组（不含 command / prefixArgs）
 */
export function buildAuthCheckArgs(provider: string): string[] {
  return ["auth", "check", "--provider", provider, "--json"];
}

/**
 * 解析 `pi auth check --json` 的标准输出。
 *
 * 容错点（都踩过或能预见）：
 *   - stdout 里混了别的行（pi 偶尔会先打一行警告）→ 只认第一个能解析且带 `status` 的 JSON；
 *   - `status` 是 pi 未来新增的值 → 一律当 `unknown`，静默处理，不猜；
 *   - 空输出 → `unknown`。
 *
 * @param stdout 子进程完整标准输出
 * @param provider 探测的 provider，回填进结果方便调用方区分并发请求
 * @returns 归一化后的结果；永远不抛异常
 */
export function parseAuthCheck(stdout: string, provider?: string): AuthCheckResult {
  // 逐行找第一个合法 JSON —— 不能直接 JSON.parse 整个 stdout，
  // pi 在某些环境下会先输出一行提示（实测在 CI 里出现过）。
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const obj = parsed as Record<string, unknown>;
    const status = obj.status;
    if (typeof status !== "string") continue;
    // 只认三种已知状态；新增状态走 unknown（静默），避免 UI 上出现没设计的文案
    if (status !== "ready" && status !== "not_ready" && status !== "invalid") {
      return { status: "unknown", provider };
    }
    return {
      status,
      provider: typeof obj.provider === "string" ? obj.provider : provider,
      reason: typeof obj.reason === "string" ? obj.reason : undefined,
      authType: typeof obj.authType === "string" ? obj.authType : undefined,
    };
  }
  return { status: "unknown", provider };
}

/**
 * 跑一次 pi 并收集输出。所有命令共用的底层。
 *
 * ⚠️ **stdout 和 stderr 都要收**，不能只收 stdout：
 *   - `auth check --json` 的 JSON 在 **stdout**；
 *   - `auth login <不存在的 provider>` 的 provider 列表在 **stderr**（实测）。
 * 早期版本只收 stdout，导致列表永远是空的 → QuickPick 从不弹出 →
 * 降级成“把半截命令发到终端”，而用户不知道要输什么。
 *
 * @param args 传给 pi 的参数（不含 command / prefixArgs）
 * @param timeoutMs 超时上限，超时会 kill 子进程
 * @returns `{ stdout, stderr }`（失败/超时全是空串）；**永远不抛异常**
 */
function runPi(
  launch: AuthCheckLaunch,
  cwd: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";

    /** 只允许结算一次：超时和 close 可能先后到达 */
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr });
    };

    let child;
    try {
      child = spawn(launch.command, [...launch.prefixArgs, ...args], {
        // 空字符串在 Windows 上会让 spawn 报 ENOENT，兜底到宿主进程的 cwd
        cwd: cwd || process.cwd(),
        shell: launch.shell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // pi 不存在 / 权限不足：静默
      finish();
      return;
    }

    const timer = setTimeout(() => {
      // 超时先杀掉子进程再结算，避免留下僵尸 node 进程
      try {
        child.kill();
      } catch {
        /* 已经退了就不用管 */
      }
      finish();
    }, timeoutMs);
    // 不要让这个定时器把宿主进程吊着（VS Code 退出时不该被它阻塞）
    timer.unref?.();

    // 只留前 64KB：正常输出不到 2KB，防止异常情况下把内存吃满
    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < 65536) stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 65536) stderr += d.toString("utf8");
    });

    child.on("error", () => {
      clearTimeout(timer);
      finish();
    });
    child.on("close", () => {
      clearTimeout(timer);
      finish();
    });
  });
}

/**
 * 真正去跑一次探测。
 *
 * @param launch pi 的启动信息（来自 `locatePi`），复用它的 command / prefixArgs / shell，
 *               这样 Windows 上的 .cmd 包装、以及用户自定义的 piPath 都能正确工作
 * @param cwd 工作目录（`pi auth check` 会读这个目录下的 `.pi` 局部配置）
 * @param provider provider id
 * @param timeoutMs 超时上限。默认 8s：正常一次 check 约 0.5~1s，
 *                  8s 还没结果说明 pi 卡住了（例如在等网络刷新 OAuth），
 *                  此时宁可静默也不要把面板卡住
 * @returns 探测结果；任何失败都归一化成 `{ status: "unknown" }`，**不抛异常**
 */
export async function checkProviderAuth(
  launch: AuthCheckLaunch,
  cwd: string,
  provider: string,
  timeoutMs = 8000,
): Promise<AuthCheckResult> {
  // JSON 在 stdout。但拼上 stderr 也不亏 —— parseAuthCheck 只认带 status 的 JSON 行，
  // 万一 pi 以后把结果换到 stderr，这里不用再改。
  const { stdout, stderr } = await runPi(launch, cwd, buildAuthCheckArgs(provider), timeoutMs);
  return parseAuthCheck(`${stdout}\n${stderr}`, provider);
}

/**
 * 把 pi / 上层抛出的错误文本清成给人看的一句话。
 *
 * 原始文本长这样（用户实际截图）：
 *
 *   No API key found for the selected model. Use /login to log into a provider
 *   via OAuth or API key. See: C:\Users\yangw\.pi\agent\install\releases\1.5.2\
 *   node_modules\@earendil-works\pi-coding-agent\docs\providers.md
 *
 * 问题：路径里带**用户名**和**内部包版本号**，对用户零价值，还会在通知里
 * 撑出一整行、把真正有用的前半句挤走。
 *
 * 处理：
 *   - 删掉 `See: <绝对路径>` 片段（Windows / POSIX / file:// 三种写法都覆盖）；
 *   - 折叠多余空白，去掉首尾空白；
 *   - 空串时返回调用方给的兜底文案。
 *
 * @param text 原始错误文本
 * @param fallbackCwd 兜底文案（全被清空时用）
 * @returns 可直接展示的一句话
 */
export function cleanPromptError(text: string): string {
  let out = text;
  // `See: C:\...\x.md` —— 从 See 起到行尾/句号止
  out = out.replace(/\s*See:\s*[A-Za-z]:\\[^\n]*?(?=\.\s*$|$)/gi, "");
  // `See: /home/u/.../x.md`
  out = out.replace(/\s*See:\s*\/(?!\/)[^\n]*?(?=\.\s*$|$)/gi, "");
  // `See: file:///...`
  out = out.replace(/\s*See:\s*file:\/\/[^\n]*?(?=\.\s*$|$)/gi, "");
  // 万一路径没被上面吃掉（例如只剩裸路径），把带 …/node_modules/ 的句子整段砍掉
  out = out.replace(/\s*\S*[\\/]node_modules[\\/][^\s]*/gi, "");
  out = out.replace(/\s{2,}/g, " ").replace(/[\s.]+$/, (m) => (m.includes(".") ? "." : ""));
  return out.trim();
}