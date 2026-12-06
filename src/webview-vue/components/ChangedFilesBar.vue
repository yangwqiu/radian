<script setup lang="ts">
/**
 * 「本次运行改了 N 个文件」折叠条。
 *
 * 点标题展开文件列表；列表里每一行是「文件名 + 打开方式」：
 *   - 点**文件名**（行的主体）→ 打开 diff（运行前的快照 vs 当前文件）
 *   - 点右侧的**文件图标** → 直接打开文件本身（可编辑）
 *
 * 为什么默认是 diff 而不是文件：
 *   1. 这个列表的标题就是「N files changed **this run**」，语义是「这次改了什么」，
 *      diff 直接回答这个问题；打开完整文件时，大文件里根本看不出哪几行是本次改的。
 *   2. VS Code 自己的 SCM 面板默认点击也是 diff，这是用户最深的肌肉记忆。
 *   3. 想看/改源码的路径也没断 —— 右侧图标，以及 diff 编辑器右上角的切换按钮。
 *
 * 宿主侧 `diff.openChanged()` 在**没有快照**时会退回「直接打开文件」，
 * 所以历史会话里那些无法生成 diff 的条目点名字也不会变成一个空 diff。
 */
import { ref } from "vue";
import { postSafe } from "../../webview-shared/vscode";
import Icon from "./Icon.vue";

defineProps<{ files: string[] }>();

/** 是否展开文件列表 */
const open = ref(false);

/** 取路径最后一段，作为 `title` 的简短说明（完整路径太长，hover 里给全路径） */
function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
</script>

<template>
  <div v-if="files.length" class="changed-files">
    <button class="changed-toggle" :aria-expanded="open" @click="open = !open">
      <Icon :name="open ? 'expandMore' : 'chevronRight'" :size="14" />
      {{ files.length }} file{{ files.length > 1 ? "s" : "" }} changed this run
    </button>
    <div v-if="open" class="changed-list">
      <div v-for="f in files" :key="f" class="changed-row">
        <button
          class="changed-item"
          :title="`Show diff for ${f}`"
          @click="postSafe({ type: 'openChangedFile', path: f, mode: 'diff' })"
        >
          {{ f }}
        </button>
        <button
          class="changed-open"
          :title="`Open ${basename(f)}`"
          :aria-label="`Open ${basename(f)}`"
          @click="postSafe({ type: 'openChangedFile', path: f, mode: 'file' })"
        >
          <Icon name="description" :size="12" />
        </button>
      </div>
    </div>
  </div>
</template>