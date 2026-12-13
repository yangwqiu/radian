/**
 * 会话树（⑂）：显示 pi 的会话分支结构，提供 fork / edit+resend / 导出。
 *
 *
 *
 * 长会话下的可读性优化（用户反馈"历史过多时显示不友好"）：
 *  1. **缩进封顶**：`paddingLeft` 最多 200px。原来 `8 + depth*14` 在几百条历史上会把内容
 *     推到右侧、甚至出现横向滚动条；
 *  2. **只显示最近 N 条**，更早的收进「Show N earlier entries」，避免一屏全是历史；
 *  3. **操作按钮 hover 才显示**：fork / edit+resend 默认 `opacity: 0`，
 *     把宽度让给标题（以前一行三个按钮会把标题挤成两个字）；
 *  4. **active 徽标去噪**：线性会话里几乎每条都在 active 链上，只在**最后一条**
 *     （当前叶子）显示，否则满屏 "active"；
 *  5. **打开即定位**到当前叶子，长树不用手动翻；
 *  6. 头部显示条目总数，心里有数。
 *  7. **操作有回执**：fork / edit+resend / rewind 都要走一次宿主的
 *     `prompt(/vscode-nav)` + reload + tree 往返（timeout 60s）。点了之后那一行
 *     立刻换成 spinner 并禁用按钮 —— 否则慢的时候完全看不出是在跑还是卡死
 *     （用户实测反馈）。
 *  8. **分叉点要看得见**：`go here` 真的会把会话切回那一刻，之后的消息就成了
 *     另一条分支（宿主只把当前分支算 `active`，旁支整片灰掉）。缩进还有 200px 上限，
 *     于是窗口里可能出现「旁支 depth 275 行」紧贴着「当前分支 depth 1 行」——
 *     看起来像父子关系，用户报「我在最新对话，可父节点全是灰的 / 层次结构不对」。
 *     所以跨分支处插一条分隔，并在 header 标出当前分支有多长。
 */
<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import type { SessionTreeNode } from "../../shared/protocol";
import { postSafe, vscode } from "../../webview-shared/vscode";
import { dispatch } from "../store";
import Icon from "./Icon.vue";

const props = defineProps<{
  /** 树节点（宿主按深度优先顺序下发，depth 用于缩进） */
  nodes: SessionTreeNode[];
  /** 正在处理中的节点 id（fork / edit+resend / rewind）；该行显示 spinner */
  busyId?: string;
  /**
   * 会话文件里解析失败被跳过的行数。
   *
   * 非零说明文件被截断过（实测用户一个会话 313 行里有 3 行是坏的）。
   * 树本身仍然可用，但要说一句 —— 否则用户会疑惑“为什么少了一轮”。
   * 不用 error 色：这不是故障。
   */
  skipped?: number;
  /**
   * 宿主算出来的「当前叶子」entry id。
   *
   * 用途：判断哪一行是「你现在所在的位置」。
   * leaf 通常指向**助手回复**（不是提问节点），所以不能直接拿 `id === leafId` 比；
   * 真正的判据是宿主给的 `isLeaf`（`turnEndId === leafId`）。
   * 这个 prop 是兵底：宿主只给了 leafId 而节点上没有 isLeaf 标记时（旧版本/异常数据）
   * 仍能定位到当前那一轮。
   */
  leafId?: string;
}>();

const emit = defineEmits<{ (e: "close"): void }>();

/**
 * 「离开的分支要不要让 pi 总结」（默认关）—— 持久化的 key（存在 webview state 里）。
 *
 * 为什么做成开关而不是直接开：
 *  - 开启 = 多一次 LLM 调用（慢、花钱，宿主侧把超时从 60s 放到 120s）；
 *  - 对「这段走错了、重来」这种最常见的回退场景，把被放弃分支的结论塞进上下文反而带偏；
 *  - pi 原生 `/tree` 也只是「offers to summarize」（问用户），不是默认就总结。
 * 但对「分叉探索完回到主线」它确实有用，所以留个显式声明。
 */
const SUMMARIZE_KEY = "treeSummarizeOnLeave";

/**
 * 读／写这个偏好。
 *
 * 用 `acquireVsCodeApi().getState/setState` 而不是 localStorage：
 * 它由 VSCode 管理，面板重开、窗口重载后都能恢复；并且不会被多个 webview 实例互相干扰。
 * 全部包 try/catch（旧版宿主 / 测试环境可能没实现）。
 */
function readSummarizePref(): boolean {
  try {
    const stored = vscode.getState() as Record<string, unknown> | undefined;
    return stored?.[SUMMARIZE_KEY] === true;
  } catch {
    return false;
  }
}

function writeSummarizePref(value: boolean): void {
  try {
    const stored = (vscode.getState() as Record<string, unknown> | undefined) ?? {};
    vscode.setState({ ...stored, [SUMMARIZE_KEY]: value });
  } catch {
    // 持久化不可用不影响功能，下次默认关
  }
}

/** 是否让 pi 给被离开的分支生成摘要（见上面的说明） */
const summarizeOnLeave = ref(readSummarizePref());
watch(summarizeOnLeave, (v) => writeSummarizePref(v));

/**
 * 发起一次树操作（fork / edit+resend / rewind）。
 *
 * 先 `dispatch` 本地动作把这一行切成 spinner，再发消息给宿主 ——
 * 顺序很重要：宿主那边要 60s 才超时，等回执再显示就太晚了。
 * 回执（`forkResult`）到达时 `sessionOp` 自动清空。
 *
 * @param kind   决定按钮文案/回执分类
 * @param entryId 目标节点
 * @param extra  额外的消息字段（比如 `edit`）
 */
function act(kind: "fork" | "edit" | "rewind", entryId: string, turnEndId?: string): void {
  dispatch({ type: "sessionOpStart", entryId, kind });
  if (kind === "rewind") {
    // 带上 turnEndId：树里只显示提问，但「回到这里」应该是回到
    // 「提问 + 它的回答」都可见的状态（用户反馈：点 4 却只看到 3 和回复）
    // `summarize` 是用户的显式选择（header 下的勾选框），默认 false。
    postSafe({ type: "rewindTo", entryId, endId: turnEndId, summarize: summarizeOnLeave.value });
  } else {
    postSafe({ type: "forkAt", entryId, edit: kind === "edit" });
  }
}

/** 默认显示多少条（更早的折叠起来） */
const LIMIT = 60;

/** 是否展开全部历史 */
const showAll = ref(false);

/**
 * 「你现在在哪」对应的那一行（唯一显示 `current` 徽标的那行）。
 *
 * 优先级：
 *  1. **isLeaf**（宿主算的 `turnEndId === leafId`）—— 分叉树里只有它一定在当前分支上；
 *  2. leafId 直接命中（节点 id 或 turnEndId）—— 兼容宿主只下发 leafId 的情况；
 *  3. 最后一个 active 节点 —— 线性会话的兜底，与旧行为一致。
 *
 * 为什么不能只用「最后一个 active」：DFS 输出顺序 ≠ 分支顺序。
 * rewind 之后旧分支的节点可能排在当前节点**后面**，于是「最后一条 active」
 * 会指到被放弃的那条分支上 —— 用户看到的就是「go here 了却还显示在最新一轮」。
 */
const currentId = computed(() => {
  const leafNode = props.nodes.find((n) => n.isLeaf);
  if (leafNode) return leafNode.id;
  if (props.leafId) {
    const hit = props.nodes.find((n) => n.id === props.leafId || n.turnEndId === props.leafId);
    if (hit) return hit.id;
  }
  const active = props.nodes.filter((n) => n.active);
  return active.length ? active[active.length - 1].id : undefined;
});

/**
 * 可见窗口 `[from, to)`。
 *
 * 默认只留最近 LIMIT 条（长会话一屏历史很难用），但**窗口必须包含当前节点**：
 * 否则「go here 回到第一轮」后再打开树，当前那一行被折在
 * 「Show N earlier entries」后面，看起来就像还是停在最新一轮（实测反馈）。
 * 当前节点尽量放在窗口下 1/3：上面有上下文，下面不空。
 */
const range = computed(() => {
  const all = props.nodes;
  const total = all.length;
  if (showAll.value || total <= LIMIT) return { from: 0, to: total };
  const idx = all.findIndex((n) => n.id === currentId.value);
  if (idx < 0) return { from: total - LIMIT, to: total };
  const from = Math.max(0, Math.min(idx - Math.floor(LIMIT / 3), total - LIMIT));
  return { from, to: from + LIMIT };
});

/** 可见节点 */
const visible = computed(() => props.nodes.slice(range.value.from, range.value.to));

/** 窗口之前被折叠的条数 */
const hiddenCount = computed(() => range.value.from);

/** 窗口之后被折叠的条数（当前节点在中间时会出现） */
const hiddenAfter = computed(() => Math.max(0, props.nodes.length - range.value.to));

/**
 * 当前分支上的节点数（= 从 leaf 回溯到根链路上的提问）。
 *
 * 这个数字通常远小于总数：`go here` 之后旧分支不会被删除，仍然留在树里。
 */
const branchCount = computed(() => props.nodes.filter((n) => n.active).length);

/**
 * 树里是否真的有旁支。
 *
 * 全线性时 `branchCount === nodes.length`，不该在 header 里多说一句话。
 */
const hasSideBranch = computed(() => branchCount.value > 0 && branchCount.value < props.nodes.length);

/**
 * 渲染行：节点 + **跨分支分隔**。
 *
 * 为什么需要它（实测场景）：用户 `go here` 回到第一轮后继续对话，旧分支（270 多轮）
 * 仍然留在树里但全部灰掉。窗口只渲染 60 行，于是旁支的尾巴（depth 275）和
 * 当前分支的开头（depth 1）紧贴在一起，看起来就像“最新那条有 200 多层父节点，
 * 而且全是灰的”。实际上它们**没有父子关系** —— 只是两条分支在窗口里相邻。
 *
 * 判据：相邻两行的 depth 不是「父 +1」，就说明跨了分支（或回到根）。
 * 缩进只在同一条分支内有效，所以必须在这里断开视觉连续性。
 */
type TreeRow =
  | { kind: "node"; node: SessionTreeNode }
  | { kind: "sep"; key: string; label: string; offbranch: boolean };

const rows = computed<TreeRow[]>(() => {
  const out: TreeRow[] = [];
  let prev: SessionTreeNode | undefined;
  for (const n of visible.value) {
    if (prev && n.depth !== prev.depth + 1) {
      out.push({
        kind: "sep",
        key: `sep-${n.id}`,
        // 两条分支之间没有父子关系；文案直接告诉用户“下面是哪条分支”
        label: n.active ? "↳ your current branch" : "↳ other branch",
        offbranch: !n.active,
      });
    }
    out.push({ kind: "node", node: n });
    prev = n;
  }
  return out;
});

/** 树内容容器（用于打开时定位到当前叶子） */
const bodyRef = ref<HTMLElement | null>(null);

/**
 * 缩进：每层 14px，但**封顶 200px**。
 *
 * 封顶的意义：深层历史依然能看出"有多深"（还有引导线），
 * 但不会把标题推出可视区、也不会撑出横向滚动条。
 *
 * @param depth 节点深度
 */
function indentOf(depth: number): number {
  return Math.min(8 + depth * 14, 200);
}

/**
 * 滚动到当前叶子（打开面板时自动执行一次）。
 */
async function scrollToCurrent(): Promise<void> {
  await nextTick();
  const body = bodyRef.value;
  if (!body) return;
  const el = body.querySelector<HTMLElement>(".tree-current") ?? body.querySelector<HTMLElement>(".tree-leaf");
  // 可选调用：jsdom（测试环境）没有实现 scrollIntoView
  el?.scrollIntoView?.({ block: "center" });
}

/** 重新拉取树 */
function refresh(): void {
  postSafe({ type: "requestTree" });
}

onMounted(() => void scrollToCurrent());

/**
 * 数据到达 / 当前节点变化后重新定位。
 *
 * 为什么不能只在 onMounted 定位：面板打开时先 post `requestTree`，
 * `sessionTree` 是**异步**回来的 —— 挂载那一刻 `nodes` 还是空的，
 * 定位必然落空，用户看到的是面板顶部（长得就像“没定位到当前”）。
 */
watch(
  () => [props.nodes, currentId.value] as const,
  () => void scrollToCurrent(),
);
</script>

<template>
  <div class="session-tree">
    <div class="tree-header">
      <span>Session tree</span>
      <span class="tree-count">{{ nodes.length }}</span>
      <!--
        当前分支长度：这是解释“为什么上面一片灰”的关键信息。
        `go here` 会把会话切回那一刻，之后的消息就属于另一条分支了。
      -->
      <span
        v-if="hasSideBranch"
        class="tree-branch-count"
        title="Entries on the branch you are on now. Everything else is a branch you left behind (greyed out) — click 'go here' on any of them to switch back."
      >
        branch {{ branchCount }}
      </span>
      <span class="spacer"></span>
      <button class="icon-btn" title="Jump to current entry" aria-label="Jump to current entry" @click="scrollToCurrent">
        <Icon name="arrowDown" :size="14" />
      </button>
      <button class="icon-btn" title="Export HTML (pi)" aria-label="Export HTML (pi)" @click="postSafe({ type: 'exportSession', format: 'html' })">HTML</button>
      <button class="icon-btn" title="Export Markdown" aria-label="Export Markdown" @click="postSafe({ type: 'exportSession', format: 'markdown' })">MD</button>
      <button class="icon-btn" title="Refresh" aria-label="Refresh" @click="refresh"><Icon name="refresh" :size="14" /></button>
      <button class="icon-btn" title="Close" aria-label="Close" @click="emit('close')"><Icon name="close" :size="14" /></button>
    </div>

    <div ref="bodyRef" class="tree-body">
      <div v-if="nodes.length === 0" class="tool-empty">no entries</div>

      <!-- 坏行告知：安静地放在顶部，不抢注意力，但确实在 -->
      <div v-if="skipped" class="tree-skipped">
        {{ skipped }} {{ skipped === 1 ? "entry" : "entries" }} in this session file {{ skipped === 1 ? "was" : "were" }}
        corrupted and skipped.
      </div>

      <!-- 更早的历史折叠在这里，避免一屏全是旧记录 -->
      <button v-if="hiddenCount > 0" class="btn-secondary" @click="showAll = true">
        Show {{ hiddenCount }} earlier {{ hiddenCount === 1 ? "entry" : "entries" }}
      </button>

      <!--
        「回退时让 pi 总结被离开的分支」—— 显式勾选，默认关。
        勾上后回退会多一次 LLM 调用（宿主超时 120s），但旧分支的结论会进入新分支的上下文。
      -->
      <label
        v-if="nodes.length > 0"
        class="tree-opt"
        title="When 'go here' leaves a branch, ask pi to summarize it into the branch you enter (uses the current model, slower). Off = rewind only."
      >
        <input v-model="summarizeOnLeave" type="checkbox" />
        <span>summarize the branch I leave</span>
      </label>
      <template v-for="row in rows" :key="row.kind === 'node' ? row.node.id : row.key">
        <!-- 跨分支分隔：断开缩进连续性，不让两条分支看起来像父子 -->
        <div v-if="row.kind === 'sep'" class="tree-branch-sep" :class="{ 'tree-offbranch': row.offbranch }">
          {{ row.label }}
        </div>

        <div
          v-else
          class="tree-row"
          :class="[
            row.node.id === currentId ? 'tree-current' : '',
            row.node.isLeaf ? 'tree-leaf' : '',
            row.node.role === 'user' ? 'tree-user' : 'tree-assistant',
            // 不在当前分支上的节点（rewind 之后留下的旧分支）淡化显示：
            // 否则分叉的两条链长得一模一样，看不出「现在在哪一条上」。
            row.node.active ? '' : 'tree-offbranch',
          ]"
          :data-depth="row.node.depth"
          :style="{ paddingLeft: `${indentOf(row.node.depth)}px`, '--tree-indent': `${indentOf(row.node.depth)}px` }"
        >
          <span class="tree-role">
            <Icon :name="row.node.role === 'user' ? 'person' : 'accountTree'" :size="14" />
          </span>
          <span class="tree-text" :title="row.node.text">{{ row.node.text || "(empty)" }}</span>
          <span v-if="row.node.id === currentId" class="tree-badge">current</span>
          <span v-else-if="row.node.isLeaf" class="tree-badge">leaf</span>

          <!--
            处理中：这一行原地换成 spinner。
            `aria-live` 让读屏也能听到状态变化，而不是只有视觉上的圈在转。
          -->
          <span v-if="busyId === row.node.id" class="tree-busy" role="status" aria-live="polite">
            <span class="tree-spinner" aria-hidden="true"></span>
            working…
          </span>

          <template v-else-if="row.node.forkable">
            <button class="tree-btn" title="Start a NEW session from this point. This one stays in history (🕘) — nothing is lost." @click="act('fork', row.node.id)">
              fork (new session)
            </button>
            <button
              class="tree-btn"
              title="Rewind here in THIS session and put the prompt back in the input. The branch you leave stays in the tree (🌳)."
              @click="act('edit', row.node.id)"
            >
              edit+resend
            </button>
            <!--
              「回到这里」：纯 rewind，不回填输入框。
              注意：这一步会真的把会话切回那一刻 —— 之后的消息会变成另一条分支
              （不会被删，但会变灰），所以按钮文案是 go here 而不是 preview。
            -->
            <button
              v-if="row.node.id !== currentId"
              class="tree-btn"
              title="Rewind here in THIS session, keeping this prompt and its reply. Nothing is deleted — the branch you leave stays in the tree (🌳) and turns grey."
              @click="act('rewind', row.node.id, row.node.turnEndId)"
            >
              go here
            </button>
          </template>
        </div>
      </template>

      <!--
        当前节点在中间时，窗口后面也会有被折叠的条目。
        按钮只是把 showAll 打开（不引入第二套分页状态，保持行为可预测）。
      -->
      <button v-if="hiddenAfter > 0" class="btn-secondary" @click="showAll = true">
        Show {{ hiddenAfter }} later {{ hiddenAfter === 1 ? "entry" : "entries" }}
      </button>
    </div>
  </div>
</template>