/**
 * 会话历史浮层（🕘）。
 *
 *行为逐条对齐：
 *  - 透明遮罩：点浮层以外任何地方关闭（以前只能点 ✕ / Esc）；
 *  - 输入框实时过滤（名称或摘要，大小写不敏感），打开即聚焦；
 *  - ↑↓ 移动、Enter 恢复选中的会话、Esc 关闭；
 *  - 每行右侧：☆/★ 置顶、🗑 删除（删除需二次确认，确认条内联在顶部）。
 */
<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { SessionEntry } from "../../webview-shared/state";
import { postSafe } from "../../webview-shared/vscode";
import Icon from "./Icon.vue";

const props = defineProps<{
  /** 会话列表（宿主下发的 sessionList） */
  sessions: SessionEntry[];
  /** 当前会话文件路径（在列表里用一个 · 标记） */
  currentPath?: string;
}>();

const emit = defineEmits<{ (e: "close"): void }>();

/** 过滤关键词 */
const query = ref("");
/** 键盘高亮行下标 */
const sel = ref(0);
/** 待二次确认删除的会话路径（null = 不显示确认条） */
const confirmDelete = ref<string | null>(null);
/** 搜索框元素（打开即聚焦） */
const inputRef = ref<HTMLInputElement | null>(null);

/** 按名称或摘要过滤 */
const filtered = computed(() => {
  const q = query.value.toLowerCase();
  if (!q) return props.sessions;
  return props.sessions.filter(
    (s) => (s.name ?? "").toLowerCase().includes(q) || s.snippet.toLowerCase().includes(q),
  );
});

/** 实际高亮行（过滤后可能变短） */
const idx = computed(() => Math.min(sel.value, Math.max(0, filtered.value.length - 1)));

/**
 * 相对时间：now / 12m / 3h / Mar 5。
 *
 * @param mtime 毫秒时间戳
 */
function relTime(mtime: number): string {
  const diff = Date.now() - mtime;
  const m = Math.floor(diff / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return new Date(mtime).toLocaleDateString([], { month: "short", day: "numeric" });
}

/**
 * 恢复某个会话。
 *
 * @param path 会话文件路径
 */
function resume(path: string): void {
  postSafe({ type: "switchSession", path });
  emit("close");
}

/** 键盘：↑↓ 移动 / Enter 恢复 / Esc 关闭 */
function onKeyDown(e: KeyboardEvent): void {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    sel.value = Math.min(sel.value + 1, filtered.value.length - 1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    sel.value = Math.max(sel.value - 1, 0);
  } else if (e.key === "Enter") {
    e.preventDefault();
    const target = filtered.value[idx.value];
    if (target) resume(target.path);
  } else if (e.key === "Escape") {
    emit("close");
  }
}

onMounted(() => inputRef.value?.focus());
</script>

<template>
  <!-- 透明遮罩：点浮层以外任何地方关闭 -->
  <div class="history-backdrop" @click="emit('close')"></div>
  <div class="history-pop" @keydown="onKeyDown">
    <div class="history-search">
      <span class="history-search-icon"><Icon name="search" :size="14" /></span>
      <input
        ref="inputRef"
        v-model="query"
        class="history-input"
        placeholder="Search sessions…"
        @input="sel = 0"
      />
      <button class="icon-btn" title="Close" aria-label="Close" @click="emit('close')"><Icon name="close" :size="14" /></button>
    </div>

    <!-- 删除二次确认（内联，不弹原生对话框） -->
    <div v-if="confirmDelete" class="history-confirm">
      <span>Delete this session?</span>
      <span class="spacer"></span>
      <button class="btn-deny" @click="confirmDelete = null">Cancel</button>
      <button
        class="btn-danger"
        @click="
          () => {
            postSafe({ type: 'deleteSession', path: confirmDelete! });
            confirmDelete = null;
          }
        "
      >
        Delete
      </button>
    </div>

    <div class="history-list">
      <div v-if="filtered.length === 0" class="history-empty">no sessions</div>
      <div
        v-for="(s, i) in filtered"
        :key="s.path"
        class="history-row"
        :class="i === idx ? 'selected' : ''"
        @mouseenter="sel = i"
        @click="resume(s.path)"
      >
        <span class="history-title">
          <template v-if="s.pinned"><Icon name="pushPin" :size="12" /> </template>
          {{ s.name || s.snippet || s.id }}
          <template v-if="s.path === currentPath"> ·</template>
        </span>
        <span class="history-time">{{ relTime(s.mtime) }}</span>
        <button
          class="history-del"
          :title="s.pinned ? 'Unpin' : 'Pin to top'"
          @click.stop="postSafe({ type: 'pinSession', path: s.path })"
        >
          <Icon :name="s.pinned ? 'star' : 'starBorder'" :size="14" />
        </button>
        <button class="history-del" title="Delete session" @click.stop="confirmDelete = s.path">
          <Icon name="delete" :size="14" />
        </button>
      </div>
    </div>
  </div>
</template>