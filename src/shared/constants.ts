/**
 * pi 的受支持版本区间（L16）。
 *
 * **实测通过**的版本：`1.5.2`、`1.10.0`。
 *
 * 为什么区间给得这么宽而不是钉死到小版本：pi 的 RPC 接口和会话文件格式在
 * 1.5 → 1.10 之间**零变化**（逐项核对过）：
 *
 *   · `rpc-types.d.ts` 的 command 列表：新增 0、移除 0
 *   · `SessionEntryBase` 字段（`id` / `parentId` / `type` / `message`）：完全一致
 *   · `get_state` 仍返回 `sessionFile`、`get_entries` 仍返回 `{entries, leafId}`
 *   · `pi auth check --provider X --json` 仍返回 `{status, provider, ...}`
 *   · 我们注入的 bridge 扩展（`-e`）在 1.10.0 下加载正常，`vscode-nav` 注册成功
 *
 * 更重要的是**代码不按版本号分支**，而是按能力降级：
 * 会话文件 → `get_entries` RPC → 分类报错（见 `Controller.tree()`）。
 * 所以即使将来某个接口消失，也不会整块崩掉，只是退到下一级。
 *
 * ⚠️ 升级 pi 之后要重新验的四条路径：
 *   1. `pi auth check --provider <p> --json` 的 `status` 字段
 *   2. `get_entries` 的 `{ entries, leafId }`
 *   3. 会话文件里每行的 `id` / `parentId`
 *   4. `pi --mode rpc -e <bridge>` 能否加载、`/vscode-nav` 是否注册
 */
export const TESTED_PI_RANGE = { min: [1, 5, 0], maxExclusive: [2, 0, 0] };

/**
 * 每次下发给 webview 的消息条数（首次 `reset` 与后续 `prependMessages` 各一批）。
 *
 * 它以前叫 `HOST_MESSAGE_CAP`，语义是「**最多**保留这么多，多出来的直接丢掉」——
 * 结果是长会话里最早的历史**永久丢失**：用户点「Show earlier messages」时
 * host 手里已经没有那些消息了，按钮点破也看不到（用户实测反馈）。
 *
 * 现在语义变了：host 保留全部（上限见 `MAX_HOST_MESSAGES`），
 * 这个常量只控制**一次传多少**，避免一次性把几 MB 的 JSON 塞过 postMessage。
 */
export const MESSAGE_WINDOW = 500;

/**
 * host 内存里保留的消息条数上限。
 *
 * 这是**最后一道保险**，不是正常工作的限制：
 *   - 真实会话按实测约 2 KB / 条，50000 条约 100 MB，已经远超正常使用；
 *   - 真有这么大的会话，说明要么是长跑机器人，要么是异常；
 *   - 设置成硬上限可以避免扩展宿主被一个畸形会话撑爆。
 *
 * 注意：**只有超过这个值才会丢历史**，而丢的时候界面会明确提示
 * （`reset.truncated`），不会再出现「以为能翻到最早但翻不到」。
 */
export const MAX_HOST_MESSAGES = 50000;