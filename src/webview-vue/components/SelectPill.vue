/**
 * 下拉选择 pill（模型 / 思考级别 / 权限模式 / 工作区）。
 *
 * 对应 `SelectPill`。行为逐条对齐：
 *  - 点击整个 pill 展开菜单（刻意不画下行箭头，用户觉得多余）；
 *  - 点击外部 / 按 Esc 关闭；
 *  - `bare` 模式没有边框（权限模式用）；
 *  - `drop="down"` 时菜单向下弹（工作区选择在头部）。
 */
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

const props = withDefaults(
  defineProps<{
    /** 悬停提示（说明这个 pill 是干什么的） */
    title: string;
    /** 当前值 */
    value: string;
    options: { value: string; label: string }[];
    /** 无边框样式 */
    bare?: boolean;
    /** 菜单方向，默认向上 */
    drop?: "up" | "down";
  }>(),
  { bare: false, drop: "up" },
);

const emit = defineEmits<{ (e: "change", value: string): void }>();

/** 菜单是否展开 */
const open = ref(false);
/** 根元素：用来判断“点击是否在内部” */
const rootRef = ref<HTMLSpanElement | null>(null);

/** 当前选中项的显示文本（找不到就用原始值） */
const currentLabel = computed(() => props.options.find((o) => o.value === props.value)?.label ?? props.value);

/**
 * 点击外部关闭。
 *
 * 用 `mousedown` 而不是 click：保持一致，避免菜单里的按钮先触发自己的 click。
 */
function onDocDown(e: MouseEvent): void {
  const el = rootRef.value;
  if (el && !el.contains(e.target as Node)) open.value = false;
}

/** Esc 关闭 */
function onDocKey(e: KeyboardEvent): void {
  if (e.key === "Escape") open.value = false;
}

/**
 * 只在展开期间挂全局监听（关闭后立刻摘掉，避免常驻）。
 */
watch(open, (isOpen) => {
  if (isOpen) {
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onDocKey);
  } else {
    document.removeEventListener("mousedown", onDocDown);
    document.removeEventListener("keydown", onDocKey);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocDown);
  document.removeEventListener("keydown", onDocKey);
});

/**
 * 选择一个选项。
 *
 * @param v 选项值
 */
function pick(v: string): void {
  emit("change", v);
  open.value = false;
}
</script>

<template>
  <span ref="rootRef" class="select-pill" :class="[bare ? 'select-bare' : '', open ? 'open' : '']">
    <!-- 不再渲染向下箭头（⌄）：点击整个 pill 就能展开 -->
    <button class="select-trigger" :title="title" @click="open = !open">
      <span class="select-label">{{ currentLabel }}</span>
    </button>
    <div v-if="open" class="dropdown-menu" :class="drop === 'down' ? 'drop-down' : ''">
      <button
        v-for="o in options"
        :key="o.value"
        class="dropdown-row"
        :class="o.value === value ? 'selected' : ''"
        @click="pick(o.value)"
      >
        {{ o.label }}
      </button>
    </div>
  </span>
</template>