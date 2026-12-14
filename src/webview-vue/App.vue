/**
 * Vue 版聊天面板根组件 —— **阶段 4**。
 *
 * 结构从上到下：
 *   header（工具条 + 内嵌面板互斥切换）→ banner → 消息区（含吸顶用户卡 / 跳到底部）
 *   → 搜索条 → 变更条 / 通知 / 权限卡 / 确认框 / 队列 → 输入框 → footer（统计）
 *
 * 关键交互：
 *  - 内嵌面板（tree / tools / changes / flags）**同时只允许一个**，点空白 / Esc / 切会话都会收起；
 *  - `Ctrl+F` 搜索会话，命中匹配逻辑在共享层；
 *  - 切会话（resetSeq）时贴底并收起面板；
 *  - 滚动跟随规则来自 `webview-shared/scroll.ts`。
 */
<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { HostMessage, UIMessage } from "../shared/protocol";
import { firstKind, groupTurns, imageChipLabel, rowTime } from "../webview-shared/rows";
import { decideScroll, isNearBottom, pickFloatIndex, userMessages } from "../webview-shared/scroll";
import { nextHitIndex, searchMessages } from "../webview-shared/search";
import { postSafe } from "../webview-shared/vscode";
import ChangedFilesBar from "./components/ChangedFilesBar.vue";
import ChangesPanel from "./components/ChangesPanel.vue";
import ConfirmCard from "./components/ConfirmCard.vue";
import InputBox from "./components/InputBox.vue";
import MessageRow from "./components/MessageRow.vue";
import Notices from "./components/Notices.vue";
import PermissionCard from "./components/PermissionCard.vue";
import QueueBar from "./components/QueueBar.vue";
import SearchBar from "./components/SearchBar.vue";
import SelectPill from "./components/SelectPill.vue";
import SessionHistory from "./components/SessionHistory.vue";
import Icon from "./components/Icon.vue";
import SessionTree from "./components/SessionTree.vue";
import { dispatch, useChat } from "./store";

const { state } = useChat();

/** 队列里的第一张权限卡（一次只展示一张，答完自动顶上来） */
const permHead = computed(() => state.value.permissions[0]);

// ---------------------------------------------------------------- 内嵌面板 ----

/** 工具条弹出的内嵌面板（同一时刻只允许一个） */
type PanelKind = "tree" | "flags" | "status" | "changes";
const panel = ref<PanelKind | null>(null);

/**
 * 打开/切换/关闭面板：点同一个按钮 = 收起，点别的按钮 = 换一个。
 *
 * @param kind 目标面板
 * @param onOpen 首次打开时要发的请求（拉 tree / status / changes）
 */
function togglePanel(kind: PanelKind, onOpen?: () => void): void {
  if (panel.value === kind) {
    panel.value = null;
    return;
  }
  panel.value = kind;
  onOpen?.();
}

// -------------------------------------------------------------------- 搜索 ----

const searchOpen = ref(false);
const searchQuery = ref("");
const searchIdx = ref(0);

/** 命中列表（匹配逻辑在共享层） */
const matches = computed(() =>
  searchOpen.value ? searchMessages(state.value.messages, state.value.tools, searchQuery.value) : [],
);

/**
 * 跳到下一个/上一个命中。
 *
 * @param delta +1 / -1
 */
function searchGo(delta: number): void {
  if (!matches.value.length) return;
  searchIdx.value = nextHitIndex(searchIdx.value, delta, matches.value.length);
  jumpTo(matches.value[searchIdx.value].messageId);
}

/** 搜索高亮词（渲染时传给 MessageRow） */
const highlight = computed(() => (searchOpen.value && searchQuery.value.trim() ? searchQuery.value.trim() : undefined));

// -------------------------------------------------------------------- 滚动 ----

const scrollRef = ref<HTMLDivElement | null>(null);
const contentRef = ref<HTMLDivElement | null>(null);
/** 是否粘底（只影响滚动行为，不参与渲染） */
const stickToBottom = ref(true);
let lastScrollTop = 0;
/** 最近一次真实滚动意图的时间戳 */
let userScrollAt = 0;
/** 是否显示「跳到最新」 */
const showJump = ref(false);

/**
 * 补全菜单（`@` / `/`）是否打开。
 *
 * 菜单从输入框向上弹出，和「跳到最新」FAB 抢同一块空间；
 * 菜单打开时把 FAB 藏掉（用户截图反馈两者叠在一起）。
 */
const inputMenuOpen = ref(false);
/** 锚点表：消息 id → 元素 */
const anchorEls = new Map<string, HTMLElement>();
/** 是否展开全部历史 */
const showAllMessages = ref(false);
/** 吸顶的用户消息卡 */
const floatUser = ref<UIMessage | null>(null);

/**
 * "刚发出"的那条用户消息 id（用于播一次进场动画）。
 *
 * 为什么不在 CSS 里给所有 `.user-card` 加 animation：打开历史会话时整屏消息会同时重建，
 * 全屏一起淡入像界面在闪。这里只在**发送后**标记新消息，播完（400ms）就撤掉标记，
 * 后续任何重渲染都不会重播。
 */
const enterId = ref<string | null>(null);

/**
 * 刚出现的「卡片」—— 工具卡与思考块（key: `tool:<toolCallId>` / `think:<messageId>`）。
 *
 * 为什么要单独追踪，而不是给 `.tool-card` / `.thought` 直接挂 CSS animation：
 * 那两处都有 `content-visibility: auto`，但更关键的是**历史回放**——
 * 打开一个长会话时所有卡片会同时首次渲染，全屏一起淡入像界面在闪。
 * （用户消息的 `.msg-enter` 当初就是为同一个理由加的门控。）
 */
const enterCards = ref<Set<string>>(new Set());
/** 已经见过的卡片 key；只有不在集合里的才算"新出现" */
const seenCards = new Set<string>();
/** 这个时间点之前不播卡片进场动画（历史回放 / 会话切换的静默窗口） */
let cardQuietUntil = 0;

/**
 * 每次状态变化后对比一次"可见卡片集合"，找出新出现的那些。
 *
 * getter 每次返回新的 Set，所以只要 state 有任何变化就会进回调；
 * 依赖具体是 tools 表（新增工具调用）与 messages 里出现 thinking 块（思考块）。
 */
watch(
  /**
   * **轻量**触发器：只看「工具数 / 消息数 / 最后一条的 block 数」。
   *
   * 不能直接把整个 key 集合当 getter —— 流式期间每来一个 `delta` 都会让
   * `state.messages` 换引用，getter 就会遍历 500 条消息的所有 block。
   * 这三个数字只在"真的多了一张卡"时才变，回调频率从每帧一次降到每次新增一次。
   */
  () => [
    Object.keys(state.value.tools).length,
    state.value.messages.length,
    state.value.messages[state.value.messages.length - 1]?.blocks.length ?? 0,
  ],
  () => {
    // 触发频率已经很低，这里扫全集是安全的
    const now = new Set<string>();
    for (const id of Object.keys(state.value.tools)) now.add(`tool:${id}`);
    for (const m of state.value.messages) {
      if (m.blocks.some((b) => b.kind === "thinking")) now.add(`think:${m.id}`);
    }
    const fresh: string[] = [];
    for (const k of now) {
      if (!seenCards.has(k)) {
        seenCards.add(k);
        fresh.push(k);
      }
    }
    if (!fresh.length) return;
    // 历史回放：第一次看到大量卡片，全部记为已见但不播动画
    if (Date.now() < cardQuietUntil) return;
    const next = new Set(enterCards.value);
    for (const k of fresh) next.add(k);
    enterCards.value = next;
    // 动画 200ms；留 200ms 余量再撤标记，避免计时器比动画先到导致中断
    window.setTimeout(() => {
      const cur = new Set(enterCards.value);
      for (const k of fresh) cur.delete(k);
      enterCards.value = cur;
    }, 400);
  },
);

/** 会话切换 / 历史回放：opening a transcript 会一次性灌入所有卡片，不播动画 */
watch(
  () => state.value.resetSeq,
  () => {
    cardQuietUntil = Date.now() + 400;
  },
);

/**
 * 往前插了一批更早的消息 → **补偿滚动位置**。
 *
 * 不做补偿的后果：用户在顶部点「Load earlier」，500 条插到上面，
 * `scrollHeight` 一下子变大，而 `scrollTop` 不变 —— 视野里瞬间换成另一段内容，
 * 用户会以为"跳走了"。
 *
 * 补偿公式：插入后新增的高度 = 新 scrollHeight - 旧 scrollHeight，
 * 把它加到 scrollTop 上，视觉上就停在原位。
 *
 * 用 `prependSeq` 而不是 watch `messages[0].id` 来判断是否“往前插” ——
 * 切会话（reset）时第一条 id 也会变，那种情况应该贴底而不是补偿，
 * 而 reset 会把 prependSeq 归零，两者天然区分。
 */
watch(
  () => state.value.prependSeq,
  async (seq, prev) => {
    if (!seq || seq === prev) return;
    const el = scrollRef.value;
    if (!el) return;
    const before = el.scrollHeight;
    // 等 DOM 完成插入后再量新高度
    await nextTick();
    el.scrollTop += el.scrollHeight - before;
    lastScrollTop = el.scrollTop;
  },
);

/**
 * 已展开的思考块（按 messageId 索引）。
 *
 * 为什么放在页面级而不是 MessageRow 内部：**任何一次组件重建都会丢掉局部状态**。
 * 实际踩到过两次：
 *   - 工具卡行的 key 含 blocks 下标 → `messageEnd` 整体替换后重建（已修）；
 *   - turn 的 key 含数组下标 → `slice(-150)` 的窗口滑动后重建（已修）。
 * 但只要还有任何一条路径会导致重建（改渲染结构、切 showAllMessages…），
 * 局部状态就会再丢一次。把状态提到页面级是唯一能"一次修干净"的做法 ——
 * 组件只是 `props.thoughtOpen` 的投影。
 */
const expandedThoughts = ref<Set<string>>(new Set());

/**
 * 已展开的长用户消息（按 messageId）。
 *
 * 和 `expandedThoughts` / `expandedTools` 同样的理由放在页面级：
 * 组件内的局部状态会在任何一次重建里丢失，而长消息一旦自动折回去，
 * 用户就得反复点开。
 */
const expandedUser = ref<Set<string>>(new Set());

/**
 * 切换某条用户消息的展开状态。
 *
 * @param id 消息 id
 */
function toggleUserExpand(id: string): void {
  const next = new Set(expandedUser.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedUser.value = next;
}

/**
 * 已展开的工具卡（按 toolCallId 索引）。
 *
 * 与 `expandedThoughts` 同一套理由：组件内的局部状态会在任何一次重建中丢失
 * （用户看到的就是"正在看的卡片自己合上了"）。状态放在页面级，组件只做投影。
 */
const expandedTools = ref<Set<string>>(new Set());

/**
 * 切换某张工具卡的展开状态。
 *
 * @param id toolCallId
 */
function toggleToolOf(id: string): void {
  if (!id) return;
  const next = new Set(expandedTools.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedTools.value = next;
}

/**
 * 收起某张工具卡（运行结束时由卡片自己请求）。
 *
 * @param id toolCallId
 */
function closeToolOf(id: string): void {
  if (!id || !expandedTools.value.has(id)) return;
  const next = new Set(expandedTools.value);
  next.delete(id);
  expandedTools.value = next;
}

/**
 * 切换某条消息的思考块展开状态。
 *
 * 用「复制 Set 再改」而不是就地改：`ref` 只比较引用，就地改不会触发重渲染。
 *
 * @param id 消息 id
 */
function toggleThoughtOf(id: string): void {
  const next = new Set(expandedThoughts.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedThoughts.value = next;
}

/** 每来一条新消息：若是用户自己发的，就标记它进场 */
watch(
  () => state.value.messages[state.value.messages.length - 1],
  (last, prev) => {
    if (!last || last.role !== "user" || last.id === prev?.id) return;
    enterId.value = last.id;
    // 动画 200ms；留 200ms 余量再撤标记，避免计时器比动画先到导致中断
    window.setTimeout(() => {
      if (enterId.value === last.id) enterId.value = null;
    }, 400);
  },
);
/** 跳转动画期间抑制吸顶卡 */
/** 跳转抑制中（平滑滚动期间不重算吸顶卡，避免中途闪出别的消息） */
let jumpSuppress = false;

/**
 * 跳转序号：每次 `jumpTo` 自增。
 *
 * 用来作废上一次跳转的"释放抑制"计时器 —— 否则连续点两次（或点完吸顶卡再点搜索结果）时，
 * 第一次的超时会把第二次的抑制提前解除，吸顶卡在滚动途中乱跳。
 */
let jumpSeq = 0;

/** 跳转后目标顶部留白：与 `.messages` 的 padding-top 一致，别贴死容器顶边 */
const JUMP_TOP_PAD = 12;

/**
 * 抑制窗口上限（`scrollend` 没来时的兜底）。
 *
 * 为什么不是 900ms：平滑滚动到很远的消息可能超过 1 秒，
 * 提前解除抑制会让吸顶卡在滚动途中重新计算、来回闪。
 */
const JUMP_SUPPRESS_MS = 3000;

/** 注册锚点元素 */
function registerAnchor(id: string, el: HTMLElement | null): void {
  if (el) anchorEls.set(id, el);
  else anchorEls.delete(id);
}

/**
 * 计算吸顶用户卡：滚出视口顶部的最后一条用户消息。
 *
 * 保持一致：如果下一条用户消息的锚点已经进入视口，说明当前这轮提问就在屏幕上，
 * 不需要吸顶卡（也可能刚跳转过）。
 */
function computeFloat(): void {
  const el = scrollRef.value;
  if (!el || jumpSuppress) {
    floatUser.value = null;
    return;
  }

  // 位置一律用 getBoundingClientRect 相对**可视区顶部**来算：
  // offsetTop 相对 offsetParent，链一变所有坐标就坍缩到 0 附近（吸顶卡会永远停在最新一条）。
  const wrapRect = el.getBoundingClientRect();
  const users = userMessages(state.value.messages);
  const rows = users.map((m) => {
    const a = anchorEls.get(m.id);
    if (!a) return { top: Number.POSITIVE_INFINITY, bottom: Number.POSITIVE_INFINITY };
    const r = a.getBoundingClientRect();
    return { top: r.top - wrapRect.top, bottom: r.bottom - wrapRect.top };
  });

  const idx = pickFloatIndex(rows, el.clientHeight);
  floatUser.value = idx >= 0 ? users[idx] : null;
}

/**
 * 吸顶卡重算的 rAF 句柄（null = 本帧没有排队）。
 *
 * 为什么需要：scroll 事件在触控板上可以一帧触发多次，而 `computeFloat()` 内部要读
 * 每条用户消息的 `offsetTop` —— 那是**强制同步布局**（reflow）。在滚动回调里每读一次，
 * 浏览器就要在滚动帧中插入一次完整布局，长会话里表现为掉帧。
 * 用 rAF 合并后每帧最多算一次。
 */
let floatFrame: number | null = null;

/**
 * 把吸顶卡重算排到下一帧（同一帧只排一次）。
 *
 * 被谁调用：`onScroll`（滚动时）、以及任何"锚点位置可能变了"的异步回调。
 * 不直接调用 `computeFloat()` 的地方（nextTick / watch）保持同步即可 ——
 * 那是"一帧一次"的低频路径。
 */
function scheduleFloat(): void {
  if (floatFrame !== null) return;
  floatFrame = requestAnimationFrame(() => {
    floatFrame = null;
    computeFloat();
  });
}

/** 吸顶卡展示的文本 */
const floatUserText = computed(() =>
  (floatUser.value?.blocks ?? [])
    .map((b) => (b.kind === "text" ? b.text : ""))
    .join("")
    .trim(),
);

/**
 * 立即贴底（发送 / 切会话）。
 *
 * 等 `nextTick` 再滚：Vue 刚提交 DOM 时 markdown / 工具卡 / 图片可能还没算完高度。
 */
async function forceBottom(): Promise<void> {
  stickToBottom.value = true;
  showJump.value = false;
  await nextTick();
  const el = scrollRef.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
  lastScrollTop = el.scrollTop;
  requestAnimationFrame(() => {
    const again = scrollRef.value;
    if (!again || !stickToBottom.value) return;
    again.scrollTop = again.scrollHeight;
    lastScrollTop = again.scrollTop;
  });
}

/**
 * 用户主动展开折叠内容（思考块 / 工具卡）时调用：退出自动跟随。
 *
 * 为什么：展开是「我要读这段」的明确意图。若继续贴底，
 * 下一个流式 delta 会把视图拽回最底部，刚展开的内容只剩尾部可见。
 * 退出跟随与"向上滚动"的语义一致，也会顺带把「跳到最新」按钮显示出来。
 */
function stopFollowForExpand(): void {
  stickToBottom.value = false;
  // 展开会让内容变高、离底部更远 —— 即时把「跳到最新」亮出来，
  // 否则用户要等下一次滚动才知道有这个入口。
  const el = scrollRef.value;
  if (el) showJump.value = !isNearBottom(el.scrollHeight - el.scrollTop - el.clientHeight);
}

/** 「跳到最新」按钮 */
async function jumpToBottom(): Promise<void> {
  stickToBottom.value = true;
  showJump.value = false;
  const el = scrollRef.value;
  if (!el) return;

  /**
   * 跳到底部也要开抑制窗口，并且立刻把吸顶卡收起来。
   *
   * 踩坑（用户反馈「点 jump to latest 后，再点吸顶卡跳转失败」）：
   * 平滑滚动要几百毫秒，这期间吸顶卡还挂着**滚动开始前**算出来的 id。
   * 用户在滚动途中点它，`jumpTo` 会用**正在变化的 scrollTop** 算目标，
   * 算出来的位置已经是过期的；滚动结束后贴底逻辑再一盖，看起来就是"没反应"。
   * 抑制期间 `.float-user` 直接隐藏，滚动停稳后由 `computeFloat` 重新决定要不要显示。
   */
  suppressFloat(el, true);

  /**
   * 用**浏览器原生**的平滑滚动。
   *
   * 这里曾经被换成自己驱动（rAF 逐帧写 `scrollTop`）+ 自定义曲线，
   * 想解决"动画僵硬"—— 结果连改三版都不如原生（用户："还是效果不好"）。
   * 原生 smooth 在 Chromium 里是按距离自适应、并且跑了很久的实现，
   * 自己用一条贝塞尔曲线复现不出来。手感问题另寻别路（见下面 suppressFloat 的注释）。
   */
  if (el.scrollTo) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  else el.scrollTop = el.scrollHeight;
  lastScrollTop = el.scrollTop;
}

/**
 * 打开「吸顶卡抑制窗口」：期间 `computeFloat` 不会重算（卡片隐藏），
 * 直到 `scrollend` 或超时，谁先到谁生效；用 `jumpSeq` 作废旧窗口。
 *
 * 为什么抽成函数：跳转（`jumpTo`）和跳到底部（`jumpToBottom`）是同一个语义 ——
 * "接下来这段平滑滚动里，吸顶卡的位置信息不可信"。
 *
 * @param el 承载滚动的 `.messages`
 */
function suppressFloat(el: HTMLElement, followAfter: boolean): () => void {
  jumpSuppress = true;
  floatUser.value = null;
  const seq = ++jumpSeq;
  let released = false;
  const release = (): void => {
    if (released || seq !== jumpSeq) return;
    released = true;
    jumpSuppress = false;
    /**
     * 明确指定"跳转结束后是否继续跟随"，而不是让 `onScroll` 去猜。
     *
     * 滚动停止时最后几帧的 `top` 与上一帧相同（`scrolledUp=false`），
     * 只要离底 < 80px 就会被 `decideScroll` 判成 `resume` ——
     * 跳到上方内容后又被"恢复跟随"，下一条消息一到就弹回底部。
     * 跳到底部则该保持跟随（那本来就是意图）。
     *
     * @param followAfter true = 跳到底部后继续跟随；false = 停在历史位置
     */
    stickToBottom.value = followAfter;
    computeFloat();
    // 动画期间 `onScroll` 只记位置，按钮显隐在这里补一次
    const box = scrollRef.value;
    if (box) showJump.value = !isNearBottom(box.scrollHeight - box.scrollTop - box.clientHeight);
  };
  /**
   * `scrollend` 是主路径：原生平滑滚动结束时**只触发一次**，正是要的时机。
   * （曾经因为自己驱动 rAF 滚动时它逐帧触发而把它去掉；
   *  回到原生 smooth 之后它又变成可靠的信号了。）
   * 超时只作兜底：滚动被中途打断、或浏览器不支持 scrollend 的情况。
   */
  el.addEventListener("scrollend", release);
  window.setTimeout(release, JUMP_SUPPRESS_MS);
  // 返回 release：调用方可以在需要时提前释放
  return release;
}


/**
 * 滚动到某条消息（吸顶卡点击 / 搜索结果跳转）。
 *
 * 为什么不用 `scrollIntoView({ block: "start" })`：
 *  1. 它会滚动**所有可滚动祖先**（包括 webview 文档本身），在 VSCode 里可能出现整页抖动；
 *  2. `block: "start"` 忽略容器的 padding，目标会贴死在顶边；
 *  3. 长距离平滑滚动的时长不可控，不好维护"抑制窗口"。
 * 改成手动算目标位置 + 只滚动 `.messages`。
 *
 * @param id 消息 id（用户消息与助手消息都注册了锚点）
 */
function jumpTo(id: string): void {
  const el = scrollRef.value;
  /**
   * 锚点优先查注册表，但要确认它**还在文档里**。
   *
   * 注册表存的是 `:ref` 回调给的节点；Vue 在某些重建路径下（key 变化、v-if 切换）
   * 会让旧节点脱离文档而不一定补一次 `null`，这时表里留着的是 stale 引用 ——
   * `getBoundingClientRect()` 对脱离文档的元素返回全 0，
   * 算出来的目标位置就变成一个错误值（表现为"点了跳不动"或"跳到莫名其妙的地方"）。
   * 所以：不在文档里就退回 DOM 查询。
   */
  let a = anchorEls.get(id);
  if (!a || !a.isConnected) {
    const dom = document.getElementById(`anchor-${id}`);
    if (dom) a = dom;
  }
  if (!a || !el) {
    // 点击吸顶卡没反应是最难查的一类问题：加一条日志，让它至少留下痕迹
    console.warn("[radian:ui] jumpTo: anchor not found", id);
    return;
  }

  // 跳转到历史消息：明确退出粘底，否则后续新内容会把视图拽回去
  stickToBottom.value = false;
  // 平滑滚动期间吸顶卡的位置不可信（scrollTop 在变），先收起来
  suppressFloat(el, false);

  const rect = el.getBoundingClientRect();
  const target = a.getBoundingClientRect().top - rect.top + el.scrollTop - JUMP_TOP_PAD;
  // clamp 到可滚动范围：超出会被浏览器丢弃，越界值还会让"看起来没动"
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  const top = Math.min(Math.max(0, target), max);
  if (el.scrollTo) el.scrollTo({ top, behavior: "smooth" });
  else el.scrollTop = top;

  a.classList.add("flash");
  window.setTimeout(() => a.classList.remove("flash"), 1200);
}

/** 滚动事件：尺寸 → 共享判定 → 应用结果 */
function onScroll(): void {
  const el = scrollRef.value;
  if (!el) return;

  const result = decideScroll(
    { top: el.scrollTop, prevTop: lastScrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
    { userScrollAt, now: Date.now() },
  );
  lastScrollTop = el.scrollTop;

  /**
   * 跳转抑制期间**不要**用程序滚动去改跟随状态。
   *
   * 踩坑（用户反馈「点了吸顶卡往上滚了一点，又向下弹回去」）：
   * `decideScroll` 里有一条"只要不是向上滚、且离底 < 80px 就 resume"的规则
   * （原意是让程序化贴底自己恢复跟随）。跳到**靠近底部**的那条提问时，
   * 平滑滚动的采样里会混进"非向上"的帧（浏览器 clamp、插值），于是被判定 resume
   * → `stickToBottom` 变回 true → 下一条消息/工具更新立刻把视图拉回底部，
   * 看起来就是"弹回去"。
   *
   * 所以：抑制窗口内的 scroll 只用来刷新吸顶卡，不参与跟随状态判定；
   * 但如果检测到**真实用户意图**（wheel / 触摸 / 键盘），仍然按用户操作走。
   */
  if (jumpSuppress && !result.byUser) {
    // 「跳到最新」的显隐是纯视觉的，必须跟着滚动实时更新 ——
    // 否则跳转结束后按钮不会出现（用户点了吸顶卡，滚到上方却没有回底部的入口）。
    showJump.value = !isNearBottom(result.distToBottom);
    scheduleFloat();
    return;
  }

  if (result.decision === "stop") {
    stickToBottom.value = false;
    postSafe({
      type: "clientLog",
      text: `scroll: user scrolled up, stop following (top=${el.scrollTop} sh=${el.scrollHeight} ch=${el.clientHeight})`,
    });
  } else if (result.decision === "resume") {
    stickToBottom.value = true;
  }
  showJump.value = !isNearBottom(result.distToBottom);
  // 不要在这里直接 computeFloat()：它读 offsetTop 会强制同步布局，见 scheduleFloat 的注释
  scheduleFloat();
}

/** 记录真实滚动意图（wheel / 触摸 / 拖滚动条 / 键盘翻页） */
function markIntent(): void {
  userScrollAt = Date.now();
}

function onKeyScroll(e: KeyboardEvent): void {
  if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"].includes(e.key)) markIntent();
}

// -------------------------------------------------------------- 消息 / 统计 ----

/**
 * host 那边还有多少条没发过来。
 *
 * `totalMessages` 是 host 手里的完整条数，`messages.length` 是已经加载的。
 * 差值为 0 表示已全部加载 —— 此时顶部按钮换成「Show earlier messages」（本地窗口）。
 */
const remainingEarlier = computed(() => Math.max(0, (state.value.totalMessages ?? 0) - state.value.messages.length));

/**
 * 向 host 要一批更早的消息。
 *
 * 只报「我手里最早那条的 id」，区间计算交给 host —— 它才知道完整内容，
 * 而我们这里只有窗口。用 id 而不是 offset，是因为流式追加/裁剪都会让
 * 两边的计数漂移，id 查找是幂等的。
 */
function loadEarlier(): void {
  const first = state.value.messages[0];
  if (!first) return;
  postSafe({ type: "loadEarlier", before: first.id });
}

/**
 * 「现在到底在等什么」+ 等了多久。
 *
 * 用户反馈：「发消息后 pi is working 要转很久才出现思考，工具跑完也是这样」。
 * 实测（`[timing]` 日志）：pi 的 preflight 是 **0ms**，我们的 RPC 往返 3ms ——
 * 全部延迟都在**模型首 token**（1.5~6.5 秒，14 次工具调用累计 50 秒）。
 *
 * 那段等待改不了，但可以变得可理解：
 *   · 说清楚是在**等模型**还是在**跑工具**（两者的"卡住"含义完全不同）
 *   · 显示这一阶段已经等了多久（3 秒能忍，30 秒不能，但至少要看得见）
 *   · 顺带显示上下文规模 —— TTFT 与上下文大小几乎成正比，
 *     用户看到 "32k context" 就明白为什么慢了
 */

/**
 * 当前阶段。
 *
 * 完全从现有状态推导，**不需要宿主多发任何消息**：
 *   · 有 tool 处于 running → 在跑工具
 *   · 在 running 但没工具在跑 → 在等模型（preflight 已完成，agent_start 已到）
 *
 * 为什么不用 `state.running` 一个布尔值就够：工具结束到模型返回之间的那段，
 * 用户看到的是"working 一直转" —— 分不清是工具卡住了还是模型慢。
 */
const workingPhase = computed<"idle" | "tool" | "model">(() => {
  const st = state.value;
  if (!st.running) return "idle";
  const tools = Object.values(st.tools);
  return tools.some((t) => t.status === "running") ? "tool" : "model";
});

/** 正在跑的工具名（多个时取最后一个开始的，界面上只需一个代表） */
const runningToolName = computed(() => {
  const running = Object.values(state.value.tools).filter((t) => t.status === "running");
  return running.length ? running[running.length - 1].toolName : "";
});

/**
 * 当前阶段已经持续了多少秒。
 *
 * 每**换阶段**就重新计时（工具 → 模型 → 工具…），而不是从发送算总时长 ——
 * 用户关心的是「这一段还要多久」，一次 90 秒但分 15 段的任务，
 * 显示「3s」比显示「47s」有用得多。
 */
const phaseSeconds = ref(0);
let phaseTimer: ReturnType<typeof setInterval> | undefined;
let phaseStartedAt = 0;

watch(
  workingPhase,
  (phase) => {
    if (phaseTimer) {
      clearInterval(phaseTimer);
      phaseTimer = undefined;
    }
    phaseSeconds.value = 0;
    if (phase === "idle") return;
    phaseStartedAt = Date.now();
    // 250ms 一跳：秒数变化在 1/4 秒内可见，开销可以忽略
    phaseTimer = setInterval(() => {
      phaseSeconds.value = Math.floor((Date.now() - phaseStartedAt) / 1000);
    }, 250);
    /**
     * 在 Node 里（jsdom 测试）`setInterval` 会**阻止进程退出** —— 组件如果没被
     * 卸载，测试进程就会一直挂到最后被超时杀掉（实测 400 秒）。
     * 浏览器返回的是数字、没有 unref，所以这里做一次存在性判断：
     * 有这个能力就调用，没有就跳过（webview 里行为完全不变）。
     */
    const t = phaseTimer as unknown as { unref?: () => void };
    if (typeof t?.unref === "function") t.unref();
  },
  { immediate: true },
);

// 组件卸载时别留下定时器（webview 重载时 Vue 会卸载根组件）
onUnmounted(() => {
  if (phaseTimer) clearInterval(phaseTimer);
});

/**
 * working 那一行的主文案。
 *
 * 三态，分别回答「在干什么」：
 *   tool  → 跑工具（带上工具名，用户知道是 bash 还是 edit）
 *   model → 等模型（这正是慢的地方，说清楚比转圈有用）
 */
const workingLabel = computed(() => {
  const phase = workingPhase.value;
  if (phase === "tool") return `running ${runningToolName.value || "tool"}…`;
  if (phase === "model") return "waiting for the model…";
  return "pi is working…";
});

/** 窗口按「回合」计，而不是按消息条数。 */
const TURNS_WINDOW = 12;

/**
 * 「只看对话」开关（默认关）。
 *
 * 等价于 pi TUI 树选择器里的 `app.tree.filter.noTools`：
 * 隐藏**只含工具调用**的 assistant 消息，让一屏能看到更多真实对话。
 *
 * 为什么需要：一条会话里 assistant 消息大多只带一个 toolCall
 * （实测 305 条 entry = 25 user + 135 assistant + 144 toolResult），
 * 按“条数”切窗口时这些工具行会把真正的提问挤出视野 ——
 * 用户看到的最老内容是两条 `>_ bash`，而不是他问过的第一个问题。
 */
const hideToolOnly = ref(false);

/**
 * 这条消息是否「只是在展示一次工具调用」。
 *
 * 判据：assistant 消息，且**所有** block 都是 toolcall。
 * 只要含正文/思考就保留 —— 那才是用户要读的内容。
 *
 * @param m 一条 UI 消息
 * @returns 是否可以被「只看对话」隐藏
 */
function isToolOnly(m: UIMessage): boolean {
  if (m.role !== "assistant") return false;
  if (m.blocks.length === 0) return false;
  return m.blocks.every((b) => b.kind === "toolcall");
}

/** 应用「只看对话」过滤后的全部消息 */
const filteredMessages = computed<UIMessage[]>(() =>
  hideToolOnly.value ? state.value.messages.filter((m) => !isToolOnly(m)) : state.value.messages,
);

/**
 * 当前可见消息：最近 `TURNS_WINDOW` 个**回合**。
 *
 * 为什么按回合而不按条数：
 * 一条 assistant 消息可能只含一次工具调用，按条数切的话 150 条窗口
 * 里绝大部分是工具行，最早的提问/回复被挤出视野（用户实测反馈：
 * “我能看到的最老对话只有工具调用”）。
 *
 * 按回合切能保证窗口内每一轮都是完整的：提问 + 回复 + 它的工具调用。
 */
const visibleMessages = computed<UIMessage[]>(() => {
  const msgs = filteredMessages.value;
  if (showAllMessages.value) return msgs;
  let seen = 0;
  let i = msgs.length;
  while (i > 0 && seen < TURNS_WINDOW) {
    i--;
    if (msgs[i].role === "user") seen++;
  }
  return msgs.slice(i);
});

/**
 * 本地窗口之外还藏着多少个回合。
 *
 * 只用于按钮文案 —— 用户需要知道“点一下能看到多少”，
 * 而不是一个笼统的 “Show earlier”。
 */
const hiddenTurns = computed(() => {
  if (showAllMessages.value) return 0;
  const count = (list: UIMessage[]) => list.reduce((n, m) => n + (m.role === "user" ? 1 : 0), 0);
  return Math.max(0, count(filteredMessages.value) - count(visibleMessages.value));
});

/** 分轮次 */
const turns = computed(() => groupTurns(visibleMessages.value));

/**
 * 某一轮是否已经结束（决定是否画轨道断口）。
 *
 * @param index 轮次下标
 */
function turnSettled(index: number): boolean {
  const turn = turns.value[index];
  const final = turn[turn.length - 1];
  return !(index === turns.value.length - 1 && (state.value.running || Boolean(final?.streaming)));
}

/**
 * 本轮最后一条 assistant 是否“纯文本最终回答”（没有过程块）。
 *
 * @param turn 一轮消息
 */
function finalHasNoProcess(turn: UIMessage[]): boolean {
  const final = turn[turn.length - 1];
  return !final.blocks.some((b) => b.kind === "toolcall" || b.kind === "thinking");
}

/**
 * 本轮“最终回答之前”是否有过程块（toolcall / thinking）。
 *
 * @param turn 一轮消息
 */
function hasProcessBefore(turn: UIMessage[]): boolean {
  return turn
    .slice(0, turn.length - 1)
    .some((m) => m.blocks.some((b) => b.kind === "toolcall" || b.kind === "thinking"));
}

/** 统计气泡是否展开 */
const showStats = ref(false);

/** 统计气泡的根元素（判断"点击是否在面板内"） */
const statsRef = ref<HTMLElement | null>(null);
/** 上下文进度条按钮（点它本身是"切换"，不该被当成点外部） */
const ctxMeterRef = ref<HTMLElement | null>(null);

/**
 * 统计气泡的延迟关闭定时器。
 *
 * 为什么不能 mouseleave 立即关：面板底部现在有「Compact context」按钮，
 * 用户从面板中部移向按钮时鼠标难免短暂离开面板 —— 立即关闭会让按钮根本点不到。
 * 150ms 足够跨过间隙，又不会让面板"粘住"。
 */
let statsCloseTimer: ReturnType<typeof setTimeout> | undefined;

/** 鼠标离开统计气泡：延迟关闭 */
function scheduleCloseStats(): void {
  cancelCloseStats();
  statsCloseTimer = setTimeout(() => {
    showStats.value = false;
    statsCloseTimer = undefined;
  }, 150);
}

/** 鼠标回到统计气泡：取消待执行的关闭 */
function cancelCloseStats(): void {
  if (statsCloseTimer) {
    clearTimeout(statsCloseTimer);
    statsCloseTimer = undefined;
  }
}

/**
 * 压缩上下文（从统计气泡里触发）。
 *
 * 压缩是一个"动作"而不是"设置"，所以放在上下文详情面板里 ——
 * 用户看到 85% 时最自然的下一步就是压缩它。
 * 发完立即收起面板（避免它挡在消息区上等结果）。
 */
function runCompact(): void {
  postSafe({ type: "compact" });
  showStats.value = false;
}

// ------------------------------------------------------- 会话重命名 ----

/**
 * 是否正在改名。
 *
 * 交互：点标题 → 变成输入框（全选）→ Enter 提交 / Esc 取消 / 失焦提交。
 * 提交走宿主 → pi 的 `set_session_name`，名字会写进会话文件，
 * 所以重启、历史列表、导出时都一致。
 */
const renaming = ref(false);
/** 输入框里的草稿（和 state.sessionName 分开，取消时不污染真值） */
const renameDraft = ref("");
/** 输入框引用：进入编辑时自动聚焦并全选 */
const renameInput = ref<HTMLInputElement | null>(null);

/** 进入改名：用当前名字填充草稿并聚焦全选 */
async function startRename(): Promise<void> {
  renameDraft.value = state.value.sessionName ?? "";
  renaming.value = true;
  await nextTick();
  renameInput.value?.focus();
  renameInput.value?.select();
}

/** 提交改名：空白名视为取消 */
function commitRename(): void {
  if (!renaming.value) return;
  const name = renameDraft.value.trim();
  renaming.value = false;
  // 没改动 / 空名 → 什么都不发，避免一次无意义的往返
  if (!name || name === state.value.sessionName) return;
  postSafe({ type: "renameSession", name });
}

/** 取消改名（Esc） */
function cancelRename(): void {
  renaming.value = false;
}

/**
 * banner：连接异常 / 启动中 / 认证问题
 *
 * 优先级不能乱：
 *   1. 连接层（missing/error/stopped/starting）—— 进程都没起来时，谈认证没意义；
 *   2. 认证层（authStatus）—— 进程活着但发不出请求；
 *   3. 什么都不显示。
 *
 * 认证这块**只提示，不做登录**。
 * 早期版本试过在插件里发起登录（QuickPick 选方式/provider + 终端跑
 * `pi auth login`），结论是：pi 的登录需要真实 TTY 和多轮交互（选方式 →
 * 选 provider → 浏览器 / 粘贴 key），我们复刻出来的引导比用户自己去终端
 * 跑 `pi` 再 `/login` 还绕，而且顺序、provider 过滤都只能靠猜。
 * 所以这里只写清楚「发生了什么」＋「该去做什么」，不提供按钮。
 *
 * `auth.status === "unknown"` 永远不显示：那是探测本身失败
 * （pi 不在、超时、输出不是 JSON），用户没做错任何事，不该被敲一记。
 */
const banner = computed(() => {
  const s = state.value;
  if (s.conn === "missing" || s.conn === "error" || s.conn === "stopped") {
    /**
     * `missing` = 找不到 pi 可执行文件（没装，或 `radian.piPath` 指错）。
     *
     * 这里的按钮以前是 “Open Folder…” —— 那是“没打开工作区”时代的遗留，
     * pi 找不到跟文件夹毫无关系，点它只会弹个文件夹选择框。现在改成打开
     * `radian.piPath` 的设置页，那才是能真正解决问题的入口。
     */
    const missing = s.conn === "missing";
    return {
      text: s.detail ?? `Pi is ${s.conn}.`,
      action: missing ? "Open settings" : "Restart",
      actionKind: (missing ? "settings" : "restart") as "settings" | "restart",
      kind: "conn" as const,
    };
  }
  if (s.conn === "starting") return { text: "Starting pi…", action: undefined, actionKind: undefined, kind: "conn" as const };

  const auth = s.auth;
  if (!auth || (auth.status !== "not_ready" && auth.status !== "invalid")) return undefined;

  const hasModels = (s.models?.models.length ?? 0) > 0;

  // provider 认不出来：pi 不知道该拿谁的凭证。这种情况下让它去登录是徒劳的，
  // 该做的是在 pi 里重新选一个模型（选中后 provider 就确定了）。
  //
  // ⚠️ 必须单独判字面量 "unknown"：实测这种情况下 pi 的 check 返回的 reason 是
  // `credentials_not_configured`（不是 provider_not_found），只靠 reason 会漏判。
  const unknownProvider =
    !auth.provider ||
    auth.provider === "unknown" ||
    auth.reason === "provider_unknown" ||
    auth.reason === "provider_not_found";

  if (unknownProvider) {
    return {
      text: hasModels
        ? "Pi can't tell which provider this model uses. Run `pi` in a terminal, use /model to pick one, then reload this window."
        : "No provider configured. Run `pi` in a terminal and use /login, then reload this window.",
      action: undefined,
      kind: "auth" as const,
    };
  }

  const name = auth.provider;
  return {
    text:
      auth.status === "invalid"
        ? `${name} credentials are no longer valid. Run \`pi\` in a terminal and use /login, then reload this window.`
        : `${name} has no credentials yet. Run \`pi\` in a terminal and use /login, then reload this window.`,
    action: undefined,
    kind: "auth" as const,
  };
});

/** 上下文压力条是否显示（用户关掉当前百分比后不再显示） */
const showPressure = computed(
  () => state.value.pressure && state.value.pressure.dismissedAt !== state.value.pressure.percent,
);

/** 工作区选择（只有多根工作区才显示） */
const folders = computed(() => state.value.folders);

// --------------------------------------------------------------- 生命周期 ----

/** 宿主消息 → 共享 reducer */
function onMessage(ev: MessageEvent<HostMessage>): void {
  dispatch(ev.data);
}

/** 全局快捷键：Ctrl+F 搜索，Esc 逐层收起 */
function onKey(e: KeyboardEvent): void {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    searchOpen.value = true;
    return;
  }
  if (e.key === "Escape") {
    if (showStats.value) showStats.value = false;
    else if (searchOpen.value) searchOpen.value = false;
    else panel.value = null;
  }
}

let ro: ResizeObserver | undefined;

/** 点击统计气泡以外的地方 → 收起它（捕获阶段，先于其他点击处理） */
function onDocPointerDown(e: MouseEvent): void {
  if (!showStats.value) return;
  const target = e.target as Node | null;
  if (!target) return;
  if (statsRef.value?.contains(target) || ctxMeterRef.value?.contains(target)) return;
  cancelCloseStats();
  showStats.value = false;
}

onMounted(() => {
  document.addEventListener("mousedown", onDocPointerDown, true);
  window.addEventListener("message", onMessage);
  window.addEventListener("keydown", onKey);
  window.addEventListener("keydown", onKeyScroll);
  const el = scrollRef.value;
  el?.addEventListener("wheel", markIntent, { passive: true });
  el?.addEventListener("touchmove", markIntent, { passive: true });
  el?.addEventListener("pointerdown", markIntent);

  if (contentRef.value && typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      const box = scrollRef.value;
      if (!box || !stickToBottom.value) return;
      box.scrollTop = box.scrollHeight;
      lastScrollTop = box.scrollTop;
    });
    ro.observe(contentRef.value);
  }

  // 告诉宿主 webview 已挂载（宿主会 resync 全量状态）
  postSafe({ type: "ready" });
});

onUnmounted(() => {
  document.removeEventListener("mousedown", onDocPointerDown, true);
  cancelCloseStats();
  window.removeEventListener("message", onMessage);
  window.removeEventListener("keydown", onKey);
  window.removeEventListener("keydown", onKeyScroll);
  const el = scrollRef.value;
  el?.removeEventListener("wheel", markIntent);
  el?.removeEventListener("touchmove", markIntent);
  el?.removeEventListener("pointerdown", markIntent);
  ro?.disconnect();
  // 卸载后不要再有 rAF 回调（它会读已脱离文档的 offsetTop）
  if (floatFrame !== null) {
    cancelAnimationFrame(floatFrame);
    floatFrame = null;
  }
});

/** 新内容到达 → 贴底；切会话 → 贴底 + 收起面板 */
watch(
  () => [state.value.messages.length, state.value.tools, state.value.notices.length, state.value.resetSeq],
  async (next, prev) => {
    const resetChanged = next[3] !== prev[3];
    if (resetChanged) {
      // 面板内容属于上一个会话，留着就是脏数据
      panel.value = null;
      searchOpen.value = false;
      await forceBottom();
      return;
    }
    if (!stickToBottom.value) return;
    await nextTick();
    const el = scrollRef.value;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTop = el.scrollTop;
  },
);

/** 重算吸顶卡（消息或工具变化时锚点位置会变） */
watch(
  () => [state.value.messages.length, state.value.tools],
  () => nextTick(computeFloat),
);
</script>

<template>
  <div class="app">
    <!-- ===================== 头部工具条 ===================== -->
    <header class="header">
      <span class="dot" :class="`dot-${state.conn}`"></span>
      <span class="header-title">Pi</span>
      <!--
        会话名：点一下就能改。
        没有名字时也显示（"Untitled session"）—— 否则用户根本不知道这里可以命名。
      -->
      <input
        v-if="renaming"
        ref="renameInput"
        v-model="renameDraft"
        class="header-rename"
        maxlength="120"
        aria-label="Session name"
        @keydown.enter.prevent="commitRename"
        @keydown.esc.prevent="cancelRename"
        @blur="commitRename"
      />
      <button
        v-else
        class="header-model"
        :class="{ 'header-model-empty': !state.sessionName }"
        title="Rename this session"
        @click="startRename"
      >
        {{ state.sessionName || "Untitled session" }}
      </button>
      <span class="spacer"></span>

      <SelectPill
        v-if="folders && folders.folders.length > 1"
        title="Workspace folder (pi runs in the selected folder)"
        :value="folders.active ?? ''"
        :options="folders.folders.map((f) => ({ value: f, label: f.split(/[\\/]/).pop() ?? f }))"
        drop="down"
        @change="(v: string) => postSafe({ type: 'switchFolder', path: v })"
      />

      <button class="icon-btn" title="Session history" aria-label="Session history" @click="postSafe({ type: 'openHistory' })">
        <Icon name="history" />
      </button>

      <button
        class="icon-btn"
        title="Session tree / fork / export" aria-label="Session tree / fork / export"
        @click="togglePanel('tree', () => postSafe({ type: 'requestTree' }))"
      >
        <Icon name="accountTree" />
      </button>

      <button
        class="icon-btn"
        title="Loaded pi tools & extensions" aria-label="Loaded pi tools & extensions"
        @click="togglePanel('status', () => postSafe({ type: 'requestPiStatus' }))"
      >
        <Icon name="apps" />
      </button>

      <button
        class="icon-btn"
        title="Changes by file (versions / diff / undo)" aria-label="Changes by file (versions / diff / undo)"
        @click="togglePanel('changes', () => postSafe({ type: 'requestChanges' }))"
      >
        <Icon name="folderOpen" />
      </button>

      <button
        class="icon-btn"
        :class="{ 'icon-btn-active': hideToolOnly }"
        :title="hideToolOnly ? 'Showing conversation only — click to show tool calls' : 'Show conversation only (hide tool-call cards)'"
        :aria-label="hideToolOnly ? 'Show tool calls' : 'Show conversation only'"
        :aria-pressed="hideToolOnly"
        @click="hideToolOnly = !hideToolOnly"
      >
        <Icon name="filter" />
      </button>

      <button class="icon-btn" title="Session flags (compaction / retry / steering)" aria-label="Session flags (compaction / retry / steering)" @click="togglePanel('flags')">
        <Icon name="settings" />
      </button>

      <button class="icon-btn" title="New session (new editor tab)" aria-label="New session (new editor tab)" @click="postSafe({ type: 'newTab' })">
        <Icon name="add" />
      </button>
      <button class="icon-btn" title="Restart pi process" aria-label="Restart pi process" @click="postSafe({ type: 'restart' })">
        <Icon name="refresh" />
      </button>
      <button class="icon-btn" title="Show logs" aria-label="Show logs" @click="postSafe({ type: 'showLogs' })">
        <Icon name="menu" />
      </button>
    </header>

    <div
      v-if="banner"
      class="banner"
      :class="state.conn === 'error' ? 'banner-error' : banner.kind === 'auth' ? 'banner-warn' : ''"
    >
      <span class="banner-text">{{ banner.text }}</span>
      <!--
        认证 banner **没有按钮**。
        早期版本在这里放过 Sign in / Recheck：前者要复刻 pi 的登录流程（选方式 →
        选 provider → 浏览器/粘贴 key，需要真实 TTY），后者本意是“登录完回来看结果”，
        但两种都没有用户预期的好用。现在只把话讲清楚，具体动作交给终端里的 `pi`。
      -->
      <button
        v-if="banner.action"
        @click="
          postSafe(
            banner.actionKind === 'settings'
              ? { type: 'openSettings', query: 'radian.piPath' }
              : banner.actionKind === 'restart'
                ? { type: 'restart' }
                : { type: 'openFolder' },
          )
        "
      >
        {{ banner.action }}
      </button>
    </div>

    <!-- ===================== 会话历史（浮层） ===================== -->
    <SessionHistory
      v-if="state.history"
      :sessions="state.history.sessions"
      :current-path="state.history.currentPath"
      @close="dispatch({ type: 'closeHistory' })"
    />

    <!-- ===================== 上下文压力条 ===================== -->
    <div v-if="showPressure" class="pressure-bar">
      <span>Context at {{ state.pressure!.percent }}% — consider compacting.</span>
      <button class="btn-secondary" @click="postSafe({ type: 'compact' })">Compact now</button>
      <button class="icon-btn" title="Dismiss" aria-label="Dismiss" @click="dispatch({ type: 'dismissPressure' })">
          <Icon name="close" :size="14" />
        </button>
    </div>

    <!-- ===================== 内嵌面板遮罩（点空白关闭） ===================== -->
    <div v-if="panel" class="panel-backdrop" @click="panel = null"></div>

    <!-- session flags -->
    <div v-if="panel === 'flags' && state.flags" class="flags-panel">
      <label>
        <input
          type="checkbox"
          :checked="state.flags.autoCompaction"
          @change="(e) => postSafe({ type: 'setFlags', autoCompaction: (e.target as HTMLInputElement).checked })"
        />
        auto-compaction
      </label>
      <label>
        <input
          type="checkbox"
          :checked="state.flags.autoRetry"
          @change="(e) => postSafe({ type: 'setFlags', autoRetry: (e.target as HTMLInputElement).checked })"
        />
        auto-retry
      </label>
      <label>
        steering
        <SelectPill
          title="Steering mode"
          :value="state.flags.steeringMode"
          :options="[
            { value: 'one-at-a-time', label: 'one-at-a-time' },
            { value: 'all', label: 'all' },
          ]"
          @change="(v: string) => postSafe({ type: 'setFlags', steeringMode: v })"
        />
      </label>
    </div>

    <!-- pi tools & extensions -->
    <div v-if="panel === 'status'" class="session-tree">
      <div class="tree-header">
        <span>pi tools &amp; extensions</span>
        <span class="spacer"></span>
        <button class="icon-btn" title="Refresh" aria-label="Refresh" @click="postSafe({ type: 'requestPiStatus' })">
          <Icon name="refresh" :size="14" />
        </button>
        <button class="icon-btn" title="Close" aria-label="Close" @click="panel = null"><Icon name="close" :size="14" /></button>
      </div>
      <div class="tree-body">
        <div v-for="t in state.piStatus?.tools ?? []" :key="t.name" class="tree-row">
          <span class="tree-role"><Icon :name="t.readOnly ? 'bookOpen' : 'build'" :size="14" /></span>
          <span class="tree-text">{{ t.name }}</span>
          <span class="tree-badge">{{ t.exposure }}</span>
        </div>
        <div v-for="x in state.piStatus?.extensions ?? []" :key="x.path" class="tree-row" :title="x.path">
          <span class="tree-role"><Icon name="apps" :size="14" /></span>
          <span class="tree-text">{{ x.path }} <template v-if="x.scope">({{ x.scope }})</template></span>
          <span class="tree-badge">{{ x.commands.length }} cmd</span>
        </div>
        <div v-if="!state.piStatus?.tools.length && !state.piStatus?.extensions.length" class="tool-empty">
          no status yet (written at pi session start)
        </div>
      </div>
    </div>

    <!-- changes by file -->
    <ChangesPanel
      v-if="panel === 'changes'"
      :files="state.changes ?? []"
      @close="panel = null"
    />

    <!-- session tree -->
    <SessionTree
      v-if="panel === 'tree'"
      :nodes="state.tree?.nodes ?? []"
      :busy-id="state.sessionOp?.entryId"
      :skipped="state.tree?.skipped"
      :leaf-id="state.tree?.leafId"
      @close="panel = null"
    />

    <!-- ===================== 消息区 ===================== -->
    <div class="messages-wrap">
      <div ref="scrollRef" class="messages" @scroll="onScroll">
        <div ref="contentRef" class="messages-inner">
          <div v-if="state.messages.length === 0 && state.conn === 'idle'" class="empty">
            <!--
              空窗口（没打开文件夹）时不能再说 “your workspace folder” ——
              pi 实际跑在 `radian.lastCwd` 里，可能是很久以前的某个项目。
              把真实路径写出来，用户才知道发出去的 prompt 会动到哪个目录。
            -->
            <template v-if="state.hasWorkspace === false">
              No folder open. Pi is running in
              <code class="empty-cwd">{{ state.cwd ?? '(unknown folder)' }}</code
              >.
            </template>
            <template v-else> Send a prompt to start. Pi runs in your workspace folder. </template>
          </div>

          <!--
            顶部两个按钮是**两层不同的“往前看”**：
              1. Load earlier —— host 手里还有更早的消息，点击去要一批（`loadEarlier`）；
              2. Show earlier —— 已经全部加载了，只是本地窗口限制在 150 条，展开即可。

            早期只有第二种，而 host 那时会把超过 500 条的历史**直接丢掉** ——
            按钮点得动，但永远翻不到最早的对话（用户实测反馈）。
          -->
          <button
            v-if="remainingEarlier > 0"
            class="btn-secondary"
            @click="loadEarlier()"
          >
            Load earlier messages ({{ remainingEarlier }} more)
          </button>
          <button v-else-if="hiddenTurns > 0" class="btn-secondary" @click="showAllMessages = true">
            Show {{ hiddenTurns }} earlier {{ hiddenTurns === 1 ? "turn" : "turns" }}
          </button>
          <!-- 真的被丢掉了（超过 host 内存上限）：必须说清楚，不能再让人白点 -->
          <div v-if="state.truncatedMessages" class="truncated-note">
            {{ state.truncatedMessages.toLocaleString() }} older messages were discarded — this session is unusually
            large.
          </div>

          <!--
            key 只用 turn 起始消息的 id，**不要拼索引**。
            踩过的坑：`visibleMessages` 是 `messages.slice(-150)`，长会话里每来一条新消息
            窗口就滑一格 —— 最前面的 turn 消失后所有 turn 的索引都减 1，
            拼了索引的 key 会整体变化 → 整个 turn 被销毁重建 →
            MessageRow 里的 `thoughtOpen` 等局部状态全部丢失
            （用户反馈「看着思考内容，它自己关了」，而且只在长会话里偶发）。
          -->
          <div v-for="(turn, ti) in turns" :key="turn[0].id" class="turn">
            <MessageRow
              v-for="(m, mi) in turn"
              :key="m.id"
              :message="m"
              :tools="state.tools"
              :register-anchor="registerAnchor"
              :next-kind="turn[mi + 1] ? firstKind(turn[mi + 1]) : undefined"
              :is-turn-final="turnSettled(ti) && mi === turn.length - 1 && m.role === 'assistant'"
              :end-rail="
                turnSettled(ti) &&
                turn[turn.length - 1].role === 'assistant' &&
                finalHasNoProcess(turn) &&
                hasProcessBefore(turn) &&
                mi === turn.length - 2
              "
              :highlight="highlight"
              :enter="m.id === enterId"
              :enter-cards="enterCards"
              :thought-open="expandedThoughts.has(m.id)"
              :tool-open-ids="expandedTools"
              :on-expand="stopFollowForExpand"
              :user-expanded="expandedUser.has(m.id)"
              @toggle-thought="toggleThoughtOf(m.id)"
              @toggle-tool="toggleToolOf"
              @close-tool="closeToolOf"
              @toggle-user-expand="toggleUserExpand(m.id)"
            />
          </div>

          <!--
            三个跳动的点：颜色各不相同，既表达"正在进行"，也比一个变形的点更有节奏感。
            `aria-hidden` —— 后面的文字已经把这个状态说清楚了。

            文字部分回答「在等什么 + 等了多久」（实测：延迟全在模型首 token，
            pi 的 preflight 是 0ms，所以这里说清楚比空转圈有用）。
          -->
          <div v-if="state.running" class="working">
            <span class="working-dots" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="working-label">{{ workingLabel }}</span>
            <span v-if="phaseSeconds > 0" class="working-elapsed">{{ phaseSeconds }}s</span>
          </div>
        </div>
      </div>

      <!-- 吸顶的用户提问卡：放在滚动容器**外面**，绝对定位覆盖在消息区顶部。
           为什么不在 .messages-inner 里用 position: sticky：sticky 元素会占流内高度，
           出现 / 消失时把下方消息整体推动 40~50px，滚动中看起来就是「跳一下」；
           改成覆盖层后它完全不参与布局，进场动画也不会带动内容。 -->
      <Transition name="float">
      <div v-if="floatUser" class="float-user" title="Jump to this message" @click="jumpTo(floatUser.id)">
        <span class="float-time">{{ rowTime(floatUser.timestamp) }}</span>
        <div v-if="floatUser.blocks.some((b) => b.kind === 'image')" class="image-chips">
          <span v-for="(b, i) in floatUser.blocks.filter((x) => x.kind === 'image')" :key="i" class="image-chip">
            <Icon name="image" :size="12" /> {{ b.kind === "image" ? imageChipLabel(b.mimeType) : "" }}
          </span>
        </div>
        <!-- key 绑消息 id：滚动换到下一条提问时元素重建，重播一次淡入（避免文字硬切） -->
        <div :key="floatUser.id" class="float-text">{{ floatUserText }}</div>
      </div>
      </Transition>

      <button
        v-if="showJump && !inputMenuOpen"
        class="jump-bottom"
        title="Jump to latest"
        @click="jumpToBottom"
      >
        <Icon name="arrowDown" :size="18" />
      </button>
    </div>

    <!-- ===================== 搜索条 ===================== -->
    <SearchBar
      v-if="searchOpen"
      :total="matches.length"
      :index="searchIdx"
      @update="
        (v: string) => {
          searchQuery = v;
          searchIdx = 0;
        }
      "
      @go="searchGo"
      @close="searchOpen = false"
    />

    <!-- ===================== 变更条 / 通知 / 队列 ===================== -->
    <ChangedFilesBar :files="state.changedFiles" />
    <Notices :notices="state.notices" @dismiss="(id) => dispatch({ type: 'dismissNotice', id })" />

    <!-- ===================== 权限卡 / 确认框 ===================== -->
    <ConfirmCard
      v-if="state.confirms[0]"
      :request="state.confirms[0]"
      @done="
        (id: string, confirmed: boolean) => {
          postSafe({ type: 'confirmResponse', id, confirmed });
          dispatch({ type: 'dismissConfirm', id });
        }
      "
    />
    <PermissionCard v-if="permHead" :request="permHead" />

    <QueueBar :queue="state.queue" />

    <!--
      空窗口警告条。

      为什么要有它（空态文案只能在没有消息时提示，而风险发生在“发 prompt 的那一刻”）：
      空窗口下 Radian 靠 `radian.lastCwd` 兜底建会话，pi 会在那个旧目录里读写文件。
      用户很可能只是“点开看看界面”，结果一发送就改了无关项目 —— 所以这条提示
      必须常驻在输入框旁边，而不是只在第一条消息之前显示。

      `hasWorkspace === false` 才显示：有工作区时目录是确定的、用户自己选的，
      常驻一条“正在用你的文件夹”只会是噪音。
    -->
    <div v-if="state.hasWorkspace === false" class="no-workspace">
      <span class="no-workspace-text">
        No folder open — pi runs in <code class="no-workspace-cwd">{{ state.cwd ?? '(unknown)' }}</code>
      </span>
      <button class="no-workspace-btn" type="button" @click="postSafe({ type: 'openFolder' })">
        Open Folder
      </button>
    </div>

    <!-- ===================== 输入框 ===================== -->
    <InputBox
      :running="state.running"
      :config="state.config"
      :mentions="state.mentions"
      :commands="state.commands"
      :prefill="state.prefill"
      :disabled="state.conn !== 'idle' && state.conn !== 'running'"
      :models="state.models"
      :thinking="state.thinking"
      :permission-config="state.permissionConfig"
      :attach-request="state.attachRequest"
      :attach-files="state.attachedFiles"
      @sent="forceBottom"
      @menu-open="(v: boolean) => (inputMenuOpen = v)"
    />

    <!-- ===================== footer（统计） ===================== -->
    <footer class="footer">
      <span v-if="state.model" class="session-name">{{ state.model }}</span>
      <span class="spacer"></span>
      <span v-if="state.stats" class="stats-line">
        {{ state.stats.tokens.toLocaleString() }} tok · ${{ state.stats.cost.toFixed(4) }}
        <button
          v-if="state.stats.contextPercent != null"
          ref="ctxMeterRef"
          class="ctx-meter"
          :class="
            state.stats.contextPercent >= 80 ? 'ctx-high' : state.stats.contextPercent >= 60 ? 'ctx-mid' : ''
          "
          title="Context usage details"
          @click="showStats = !showStats"
        >
          <span class="ctx-bar">
            <span :style="{ width: `${Math.min(100, Math.round(state.stats.contextPercent))}%` }"></span>
          </span>
          {{ Math.round(state.stats.contextPercent) }}%
        </button>
      </span>
    </footer>

    <!-- 统计气泡（鼠标移开自动收起） -->
    <div
      v-if="showStats && state.stats"
      ref="statsRef"
      class="stats-pop"
      @mouseenter="cancelCloseStats"
      @mouseleave="scheduleCloseStats"
    >
      <div class="stats-row">
        <span>Context</span>
        <span>
          {{ state.stats.contextTokens != null ? state.stats.contextTokens.toLocaleString() : "?" }}
          <template v-if="state.stats.contextWindow"> / {{ state.stats.contextWindow.toLocaleString() }}</template>
          tok ·
          {{ state.stats.contextPercent != null ? `${Math.round(state.stats.contextPercent)}%` : "?" }}
        </span>
      </div>
      <div class="stats-note">percent = pi's current context estimate ÷ model window</div>
      <template v-if="state.stats.breakdown">
        <div class="stats-row">
          <span>Session input</span>
          <span>{{ state.stats.breakdown.input.toLocaleString() }} tok</span>
        </div>
        <div class="stats-row">
          <span>Session output</span>
          <span>{{ state.stats.breakdown.output.toLocaleString() }} tok</span>
        </div>
        <div class="stats-row">
          <span>Cache read / write</span>
          <span>
            {{ state.stats.breakdown.cacheRead.toLocaleString() }} /
            {{ state.stats.breakdown.cacheWrite.toLocaleString() }}
          </span>
        </div>
      </template>
      <div class="stats-row">
        <span>Sessions total</span>
        <span>{{ state.stats.tokens.toLocaleString() }} tok · ${{ state.stats.cost.toFixed(4) }}</span>
      </div>

      <!-- 上下文操作：压缩是「动作」，放在上下文详情里最顺手 -->
      <div class="stats-actions">
        <button class="btn-secondary" @click="runCompact">Compact context</button>
      </div>
      <div v-if="state.model" class="stats-row">
        <span>Model</span>
        <span>{{ state.model }}</span>
      </div>
    </div>
  </div>
</template>