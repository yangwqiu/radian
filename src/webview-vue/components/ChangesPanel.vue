/**
 * 「本次运行改了哪些文件」（🗂）：按文件列出各自的版本，可打开 diff / undo。
 *
 *
 */
<script setup lang="ts">
import { ref } from "vue";
import { postSafe } from "../../webview-shared/vscode";
import Icon from "./Icon.vue";

defineProps<{
  /** 文件 → 版本（每个版本对应一次工具调用） */
  files: { path: string; versions: { toolCallId: string; label: string }[] }[];
}>();

const emit = defineEmits<{ (e: "close"): void }>();

/** 哪些文件行是展开的（key = 文件路径） */
const open = ref<Record<string, boolean>>({});

/** 切换某个文件的展开状态 */
function toggle(path: string): void {
  open.value = { ...open.value, [path]: !open.value[path] };
}

/** 重新拉取列表 */
function refresh(): void {
  postSafe({ type: "requestChanges" });
}
</script>

<template>
  <div class="session-tree">
    <div class="tree-header">
      <span>Changes by file</span>
      <span class="spacer"></span>
      <button class="icon-btn" title="Refresh" aria-label="Refresh" @click="refresh"><Icon name="refresh" :size="14" /></button>
      <button class="icon-btn" title="Close" aria-label="Close" @click="emit('close')"><Icon name="close" :size="14" /></button>
    </div>

    <div class="tree-body">
      <div v-if="files.length === 0" class="tool-empty">no file changes yet</div>
      <div v-for="f in files" :key="f.path">
        <div class="tree-row" @click="toggle(f.path)">
          <span class="tree-role"><Icon :name="open[f.path] ? 'expandMore' : 'chevronRight'" :size="14" /></span>
          <span class="tree-text" :title="f.path">{{ f.path }}</span>
          <span class="tree-badge">{{ f.versions.length }}</span>
        </div>
        <!-- 展开后列出每个版本：diff 与 undo 都按 toolCallId 定位 -->
        <template v-if="open[f.path]">
          <div v-for="v in f.versions" :key="v.toolCallId" class="tree-row" style="padding-left: 26px">
            <span class="tree-text">{{ v.label }}</span>
            <button class="tree-btn" @click="postSafe({ type: 'openDiff', toolCallId: v.toolCallId })">diff</button>
            <button class="tree-btn" title="Restore this version" @click="postSafe({ type: 'undoChange', toolCallId: v.toolCallId })">
              undo
            </button>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>