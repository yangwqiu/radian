/**
 * markdown 渲染块。
 *
 * Markdown 渲染组件（`dangerouslySetInnerHTML` → Vue 的 `v-html`）。
 * 渲染器本身来自共享层（`webview-shared/markdown.ts`），所以两套 UI 的
 * 代码高亮、外链过滤、原始 HTML 转义行为完全一致。
 *
 * 安全说明：`renderMarkdown()` 已经把模型输出里的原始 HTML 转义掉，
 * 且 webview 的 CSP 禁止内联脚本，因此 `v-html` 在这里是可控的。
 */
<script setup lang="ts">
import { computed } from "vue";
import { renderMarkdown } from "../../webview-shared/markdown";

const props = defineProps<{
  /** 要渲染的 markdown 源文本 */
  text: string;
}>();

/**
 * 渲染结果。
 *
 * 用 `computed` 而不是每次 render 都调用：流式输出时文本频繁变化，
 * 但同一次渲染内只需算一遍（用 `computed` 做记忆化）。
 */
const html = computed(() => renderMarkdown(props.text));
</script>

<template>
  <!-- eslint-disable-next-line vue/no-v-html -- 内容已在共享层转义，见文件头注释 -->
  <div class="markdown" v-html="html"></div>
</template>