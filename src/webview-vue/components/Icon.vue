<script setup lang="ts">
/**
 * 通用图标组件（Material Design 3 风格线条图标）。
 *
 * ============================ 作用 ============================
 * 把 `webview-shared/icons.ts` 里的纯 path 数据渲染成一个 24×24 的内联 SVG。
 * 视图层只写 `<Icon name="history" />`，不关心 path 长什么样。
 *
 * ============================ 为什么是内联 SVG ============================
 * - webview 的 CSP 不允许外部字体/图片，图标字体（Material Symbols）用不了；
 * - 内联 SVG 走 `stroke="currentColor"`，颜色自动跟随父元素文字色，
 *   亮 / 暗 / 高对比主题下都不需要额外规则；
 * - 尺寸由 `size` 控制，比 emoji 的字形基线可预测，按钮里天然居中。
 *
 * ============================ 无障碍 ============================
 * - 默认 `aria-hidden="true"` + `focusable="false"`：
 *   绝大多数图标按钮本身已有 `title` / 文字，图标是装饰性的，
 *   让读屏软件重复朗读一遍反而干扰。
 * - 需要独立语义时传 `label`，此时渲染 `<title>` 并改用 `role="img"`。
 *
 * 被谁用：`App.vue` 与 `components/*.vue` 的所有图标位置。
 */
import { computed } from "vue";
import { ICONS, type IconDef, type IconName } from "../../webview-shared/icons";

const props = withDefaults(
  defineProps<{
    /** 图标名（见 `webview-shared/icons.ts` 的 ICONS 键） */
    name: IconName;
    /** 边长（px）。默认 16，与 13px 正文的视觉重量匹配；工具条按钮常传 18 */
    size?: number;
    /** 无障碍标签；给了就渲染 `<title>`，否则图标视为装饰 */
    label?: string;
  }>(),
  { size: 16, label: undefined },
);

/**
 * 当前图标定义（含 paths 与 filled 标记）。
 *
 * 显式标注 IconDef：ICONS 是 `satisfies` 推导出的字面联合类型，
 * 其中只有部分成员带 `filled`，直接访问会报「属性不存在」。
 */
const def = computed<IconDef>(() => ICONS[props.name]);
</script>

<template>
  <svg
    class="ico"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    :fill="def.filled ? 'currentColor' : 'none'"
    :stroke="def.filled ? 'none' : 'currentColor'"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    :aria-hidden="label ? undefined : 'true'"
    :role="label ? 'img' : undefined"
    focusable="false"
  >
    <title v-if="label">{{ label }}</title>
    <path v-for="(d, i) in def.paths" :key="i" :d="d" />
  </svg>
</template>