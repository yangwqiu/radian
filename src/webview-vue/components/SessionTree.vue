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
 */
<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import type { SessionTreeNode } from "../../shared/protocol";
import { postSafe } from "../../webview-shared/vscode";
import { dispatch } from "../store";
import Icon from "./Icon.vue";

const props = defineProps<{
  /** 树节点（宿主按深度优先顺序下发，depth 用于缩进） */
  nodes: SessionTreeNode[];
  /** 正在处理中的节点 id（fork / edit+resend / rewind）；该行显示 spinner */
  busyId?: string;
}>();

const emit = defineEmits<{ (e: "close"): void }>();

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
    postSafe({ type: "rewindTo", entryId, endId: turnEndId });
  } else {
    postSafe({ type: "forkAt", entryId, edit: kind === "edit" });
  }
}

/** 默认显示多少条（更早的折叠起来） */
const LIMIT = 60;

/** 是否展开全部历史 */
const showAll = ref(false);

/** 可见节点：默认只留最近 LIMIT 条 */
const visible = computed(() => (showAll.value ? props.nodes : props.nodes.slice(-LIMIT)));

/** 折叠掉的条数（用于「Show N earlier entries」） */
const hiddenCount = computed(() => Math.max(0, props.nodes.length - visible.value.length));

/**
 * 当前会话叶子节点的 id。
 *
 * `active` 表示"在 leaf→root 的链上"，线性会话里几乎每条都满足；
 * 只有最后一条 active（= 当前叶子）值得标记，否则整屏都是徽标。
 */
const currentId = computed(() => {
  const active = props.nodes.filter((n) => n.active);
  return active.length ? active[active.length - 1].id : undefined;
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
</script>

<template>
  <div class="session-tree">
    <div class="tree-header">
      <span>Session tree</span>
      <span class="tree-count">{{ nodes.length }}</span>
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

      <!-- 更早的历史折叠在这里，避免一屏全是旧记录 -->
      <button v-if="hiddenCount > 0" class="btn-secondary" @click="showAll = true">
        Show {{ hiddenCount }} earlier {{ hiddenCount === 1 ? "entry" : "entries" }}
      </button>

      <div
        v-for="n in visible"
        :key="n.id"
        class="tree-row"
        :class="[
          n.id === currentId ? 'tree-current' : '',
          n.isLeaf ? 'tree-leaf' : '',
          n.role === 'user' ? 'tree-user' : 'tree-assistant',
          // 不在当前分支上的节点（rewind 之后留下的旧分支）淡化显示：
          // 否则分叉的两条链长得一模一样，看不出「现在在哪一条上」。
          n.active ? '' : 'tree-offbranch',
        ]"
        :data-depth="n.depth"
        :style="{ paddingLeft: `${indentOf(n.depth)}px`, '--tree-indent': `${indentOf(n.depth)}px` }"
      >
        <span class="tree-role">
          <Icon :name="n.role === 'user' ? 'person' : 'accountTree'" :size="14" />
        </span>
        <span class="tree-text" :title="n.text">{{ n.text || "(empty)" }}</span>
        <span v-if="n.id === currentId" class="tree-badge">current</span>
        <span v-else-if="n.isLeaf" class="tree-badge">leaf</span>

        <!--
          处理中：这一行原地换成 spinner。
          `aria-live` 让读屏也能听到状态变化，而不是只有视觉上的圈在转。
        -->
        <span v-if="busyId === n.id" class="tree-busy" role="status" aria-live="polite">
          <span class="tree-spinner" aria-hidden="true"></span>
          working…
        </span>

        <template v-else-if="n.forkable">
          <button class="tree-btn" title="Start a NEW session from this point. This one stays in history (🕘) — nothing is lost." @click="act('fork', n.id)">
            fork (new session)
          </button>
          <button
            class="tree-btn"
            title="Rewind here in THIS session and put the prompt back in the input. The branch you leave stays in the tree (🌳)."
            @click="act('edit', n.id)"
          >
            edit+resend
          </button>
          <!--
            「回到这里」：纯 rewind，不回填输入框。
            这是 edit+resend 之后「我想回到刚才那段」的出口 —— 旧分支一直留在树里，
            点哪条就走回哪条。
          -->
          <button
            v-if="n.id !== currentId"
            class="tree-btn"
            title="Rewind here in THIS session, keeping this prompt and its reply. Nothing is deleted — the branch you leave stays in the tree (🌳)."
            @click="act('rewind', n.id, n.turnEndId)"
          >
            go here
          </button>
        </template>
      </div>
    </div>
  </div>
</template>