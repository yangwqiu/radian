<script setup lang="ts">
/**
 * 系统提示（info / error）列表。
 *
 * - 只直接显示最近 3 条，更早的收进一个「N earlier notices」折叠块，
 *   避免错误信息把输入框顶出屏幕。
 * - 每条右侧有 × 可以单独关掉。
 * - 带 `ttl` 的条目（如「Context compacted: …」）到点自动消失。
 *
 * 为什么要能关：压缩上下文的提示以前是常驻的 —— 一跑 compaction 就永久
 * 挂着「Compacting context (manual)…」和结果两条，把消息区往上挤
 * （用户实测反馈：「要么自动关闭要么提供关闭的方式」）。
 *
 * 现在双管齐下：
 *   宿主给 compaction 的通知带同一个 `key`，reducer 里新盖旧（只剩一条），
 *   结果那条再带 `ttl`，8 秒后自己走；用户等不及也可以直接点 ×。
 */
import { computed, onBeforeUnmount, watch } from "vue";
import Icon from "./Icon.vue";

const props = defineProps<{
  notices: { id: number; text: string; kind: "info" | "error"; key?: string; ttl?: number }[];
}>();

const emit = defineEmits<{ dismiss: [id: number] }>();

/** 最近 3 条：直接铺开显示 */
const last = computed(() => props.notices.slice(-3));
/** 更早的条目：收进 `<details>`（未超过 3 条时是空数组，折叠块不渲染） */
const older = computed(() => props.notices.slice(0, Math.max(0, props.notices.length - 3)));

/**
 * 每条带 `ttl` 的 notice 一个定时器。
 *
 * 存在 Map 里是为了能在条目消失（被 × 掉、被同 key 顶掉、或列表被重置）时
 * 清掉对应定时器 —— 否则会对着已经不存在的 id 发 dismiss，白跑一轮。
 */
const timers = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * 同步定时器表：给新来的 ttl 条目起表，给已经不在列表里的条目清表。
 *
 * 监听的是「id 序列」而不是整个 notices 数组：数组每次都是新引用，
 * 监听数组本身会在流式输出时被无谓触发。
 */
watch(
  () => props.notices.map((n) => n.id).join(","),
  () => {
    for (const n of props.notices) {
      if (!n.ttl || timers.has(n.id)) continue;
      timers.set(
        n.id,
        setTimeout(() => {
          timers.delete(n.id);
          emit("dismiss", n.id);
        }, n.ttl),
      );
    }
    for (const [id, timer] of [...timers]) {
      if (props.notices.some((n) => n.id === id)) continue;
      clearTimeout(timer);
      timers.delete(id);
    }
  },
  { immediate: true },
);

// 组件销毁时把所有定时器停掉，避免在已卸载的组件上 emit
onBeforeUnmount(() => {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
});
</script>

<template>
  <div v-if="last.length" class="notices">
    <details v-if="older.length > 0" class="notice-older">
      <summary>{{ older.length }} earlier notices</summary>
      <div v-for="n in older" :key="n.id" class="notice" :class="`notice-${n.kind}`">
        <span class="notice-text">{{ n.text }}</span>
        <button class="notice-dismiss" aria-label="Dismiss notice" title="Dismiss" @click="emit('dismiss', n.id)">
          <Icon name="close" :size="12" />
        </button>
      </div>
    </details>
    <div v-for="n in last" :key="n.id" class="notice" :class="`notice-${n.kind}`">
      <span class="notice-text">{{ n.text }}</span>
      <button class="notice-dismiss" aria-label="Dismiss notice" title="Dismiss" @click="emit('dismiss', n.id)">
        <Icon name="close" :size="12" />
      </button>
    </div>
  </div>
</template>