/**
 * 时间线的一行（左侧轨道 + 右侧内容）。
 *
 * class 名与 DOM 结构完全一致，因此 styles.css 不需要任何改动。
 */
<script setup lang="ts">
withDefaults(
  defineProps<{
    /** 轨道颜色语义 */
    tone: "user" | "muted" | "ok" | "error" | "running" | "warn";
    /** 行下方的额外间距（px），由共享层的 gapAfter() 算出 */
    pad?: number;
    /** 轨道断口：start = 这一行不画线，end = 线到此为止 */
    rail?: "start" | "end";
  }>(),
  { pad: 0 },
);
</script>

<template>
  <div class="tl-row">
    <div class="tl-rail" :class="[`rail-${tone}`, rail ? `rail-${rail}` : '']">
      <span class="tl-dot"></span>
    </div>
    <div class="tl-content" :style="pad ? { paddingBottom: `${pad}px` } : undefined">
      <slot />
    </div>
  </div>
</template>