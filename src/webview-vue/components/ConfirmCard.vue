/**
 * 通用确认框（删除会话 / 撤销改动 / 打开 full-auto 等）。
 *
 *视觉与交互刻意和权限模态统一：
 *  - 同样的固定居中遮罩 + 淡模糊背景（不是贴在聊天区顶部）；
 *  - 中性卡面，危险动作只用左侧一条红杠（`.confirm-danger`）；
 *  - `Esc` = 取消，`Enter` = 确认；点遮罩空白处也等于取消。
 *
 * 与权限卡的区别：确认框不是“必须回答”的拦截器，所以允许点外部/Enter 直接确认。
 */
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { trapTab } from "../../webview-shared/focusTrap";

const props = defineProps<{
  request: { id: string; title: string; message: string; danger?: boolean; confirmLabel?: string };
}>();

const emit = defineEmits<{ (e: "done", id: string, confirmed: boolean): void }>();

/** 卡片根元素（自动聚焦，键盘可直接用） */
const rootRef = ref<HTMLDivElement | null>(null);

/**
 * 键盘：Esc 取消、Enter 确认。
 *
 * 输入框里按 Enter 不应该被这里拦截（用户可能在别处输入），所以排除输入控件。
 *
 * @param e 键盘事件
 */
function onKey(e: KeyboardEvent): void {
  // Tab 圈禁在确认框内（与权限卡同一套规则，见 focusTrap.ts）
  if (e.key === "Tab" && trapTab(rootRef.value, e.shiftKey)) {
    e.preventDefault();
    return;
  }
  const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
  const typing = tag === "input" || tag === "textarea";
  if (typing) return;
  if (e.key === "Escape") {
    e.preventDefault();
    emit("done", props.request.id, false);
  } else if (e.key === "Enter") {
    e.preventDefault();
    emit("done", props.request.id, true);
  }
}

onMounted(() => {
  window.addEventListener("keydown", onKey, true);
  rootRef.value?.focus();
});

onBeforeUnmount(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <!-- 点遮罩空白处 = 取消（confirm 不是“必须回答”的权限弹窗） -->
  <div class="confirm-overlay" @click="emit('done', request.id, false)">
    <div
      ref="rootRef"
      class="permission perm-dialog confirm"
      :class="request.danger ? 'confirm-danger' : ''"
      tabindex="-1"
      @click.stop
    >
      <div class="perm-titlebar">
        <span class="perm-icon" :class="request.danger ? 'perm-icon-denied' : ''">{{ request.danger ? "!" : "?" }}</span>
        <span class="perm-title">{{ request.title }}</span>
      </div>

      <!-- 正文是解释性句子，用普通文本块而不是等宽命令块 -->
      <p v-if="request.message" class="perm-msg">{{ request.message }}</p>

      <div class="perm-actions">
        <span class="spacer"></span>
        <button class="btn-deny" @click="emit('done', request.id, false)">Cancel</button>
        <button
          class="confirm-go"
          :class="request.danger ? 'danger' : ''"
          @click="emit('done', request.id, true)"
        >
          {{ request.confirmLabel ?? "Confirm" }}
        </button>
      </div>
    </div>
  </div>
</template>