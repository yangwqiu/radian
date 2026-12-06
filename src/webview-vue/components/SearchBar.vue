<script setup lang="ts">
/**
 * 会话内搜索条（Ctrl+F）。
 *
 * 搜索逻辑本身在共享层（`webview-shared/search.ts`），这里只负责输入与“上一个/下一个”。
 */
import { onMounted, ref } from "vue";
import Icon from "./Icon.vue";

defineProps<{
  /** 命中总数 */
  total: number;
  /** 当前命中下标（0-based） */
  index: number;
}>();

const emit = defineEmits<{
  (e: "update", value: string): void;
  (e: "go", delta: number): void;
  (e: "close"): void;
}>();

/** 输入框（打开即聚焦） */
const inputRef = ref<HTMLInputElement | null>(null);
/** 本地输入值（每次变化都通知父组件重新计算命中） */
const query = ref("");

onMounted(() => inputRef.value?.focus());

/** 回车：Shift+Enter = 上一个，Enter = 下一个 */
function onEnter(shift: boolean): void {
  emit("go", shift ? -1 : 1);
}
</script>

<template>
  <div class="search-bar">
    <input
      ref="inputRef"
      v-model="query"
      class="history-input"
      placeholder="Search transcript…"
      @input="emit('update', query)"
      @keydown.enter.prevent="onEnter($event.shiftKey)"
    />
    <span class="search-count">{{ total ? `${Math.min(index + 1, total)}/${total}` : "0/0" }}</span>
    <button class="icon-btn" title="Previous match" aria-label="Previous match" @click="emit('go', -1)"><Icon name="arrowUp" :size="14" /></button>
    <button class="icon-btn" title="Next match" aria-label="Next match" @click="emit('go', 1)"><Icon name="arrowDown" :size="14" /></button>
    <button class="icon-btn" title="Close search" aria-label="Close search" @click="emit('close')"><Icon name="close" :size="14" /></button>
  </div>
</template>
