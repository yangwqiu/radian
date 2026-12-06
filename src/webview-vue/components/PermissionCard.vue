/**
 * 权限确认卡片（M3 Dialog 形态的居中模态）。
 *
 *
 *
 * 交互（键位语义全部来自共享层 `webview-shared/permissionChoice.ts`）：
 *  - `1/2/3` 直接选对应项；`↑/↓` 移动高亮；`Enter` 执行当前项；`Esc` = 拒绝；
 *  - 焦点在 "Tell pi what to do instead" 输入框里时，数字键不触发选项（可以正常打字），
 *    但 `Esc` 仍然是取消；
 *  - 输入框回车 = 拒绝本次请求，并把这段文字作为 steer 消息发给 pi；
 *  - 已解决的请求只显示 Allowed / Denied / Expired（当前实现回答后立即从队列移除，
 *    这个分支主要给“重连后宿主仍带 outcome 下发”的兜底）。
 */
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PermissionRequest } from "../../shared/protocol";
import {
  clampSelection,
  decidePermissionKey,
  isTextInputTarget,
  permissionActions,
} from "../../webview-shared/permissionChoice";
import { postSafe } from "../../webview-shared/vscode";
import Icon from "./Icon.vue";
import { trapTab } from "../../webview-shared/focusTrap";

const props = defineProps<{
  /** 宿主发来的权限请求（带 outcome 表示已解决） */
  request: PermissionRequest & { outcome?: string };
}>();

/** 是否已解决（有 outcome 就不再显示选项） */
const resolved = computed(() => props.request.outcome);

/**
 * 详情（要操作的命令 / 文件内容 / 待审 diff 路径）**默认展开**。
 *
 * 用户明确要求：审批时先看到“到底要做什么”，不要先给一个折叠条再让人多点一次。
 * 长内容由 `.perm-cmd` 的 max-height + 滚动兜住，不会把卡片撑爆。
 */
const showDetail = ref(true);
/** 键盘高亮的选项下标 */
const sel = ref(0);
/** "Tell pi what to do instead" 的内容 */
const note = ref("");
/** 卡片根元素（用于自动聚焦，键盘可直接用） */
const rootRef = ref<HTMLDivElement | null>(null);

/**
 * 选项列表：文案与顺序来自共享层。
 *
 * 返回的是「语义 kind」，具体要发什么消息由这里映射 —— 这样两版 UI 的
 * 1/2/3 含义必然一致。
 */
const actions = computed(() => permissionActions(props.request, resolved.value));

/** 发送允许 / 拒绝 */
function answer(allowed: boolean): void {
  postSafe({ type: "permissionResponse", id: props.request.id, allowed });
}

/** 本会话总是允许该工具 */
function alwaysAllow(): void {
  postSafe({ type: "alwaysAllow", id: props.request.id });
}

/**
 * 执行第 index 个选项。
 *
 * @param index 0-based 下标
 */
function run(index: number): void {
  const action = actions.value[clampSelection(index, actions.value.length)];
  if (!action) return;
  if (action.kind === "always") alwaysAllow();
  else if (action.kind === "allow") answer(true);
  else answer(false);
}

/**
 * 拒绝并附上“该怎么做”的说明：让 pi 带着这段指示继续。
 *
 * 顺序很重要：先拒绝，再把说明作为 steer 消息发出去。
 */
function sendInstead(): void {
  const text = note.value.trim();
  if (!text) return;
  answer(false);
  postSafe({ type: "send", text, images: [], attachContext: false, behavior: "steer" });
  note.value = "";
}

/**
 * 全局键盘处理（捕获阶段）。
 *
 * 用捕获是因为要抢在 webview 里其它 keydown 处理（搜索、内嵌面板 Esc）之前响应。
 *
 * @param e 键盘事件
 */
function onKey(e: KeyboardEvent): void {
  if (resolved.value) return;
  // Tab / Shift+Tab 圈禁在对话框内：否则键盘用户会走进背后消息区的按钮里，
  // 既看不到焦点，回车也可能误触背后的操作（见 focusTrap.ts 的说明）。
  if (e.key === "Tab" && trapTab(rootRef.value, e.shiftKey)) {
    e.preventDefault();
    return;
  }
  const target = e.target as HTMLElement | null;
  const typing = isTextInputTarget(target?.tagName, !!target?.isContentEditable);
  const decision = decidePermissionKey({
    key: e.key,
    sel: sel.value,
    count: actions.value.length,
    typing,
  });
  if (decision.kind === "none") return;
  e.preventDefault();
  if (decision.kind === "deny") answer(false);
  else if (decision.kind === "select") sel.value = decision.index;
  else run(decision.index);
}

/** 有新请求（id 变化）时重置高亮与输入框 */
watch(
  () => props.request.id,
  () => {
    sel.value = 0;
    note.value = "";
    // 新请求也默认展开：审批人第一眼就要看到操作内容
    showDetail.value = true;
  },
);

onMounted(() => {
  window.addEventListener("keydown", onKey, true);
  // 卡片一出场就把焦点收到卡片上，键盘可直接用
  if (!resolved.value) rootRef.value?.focus();
});

onBeforeUnmount(() => window.removeEventListener("keydown", onKey, true));
</script>

<template>
  <div class="perm-modal">
    <div
      ref="rootRef"
      class="permission perm-dialog"
      :class="resolved ? `permission-${resolved}` : ''"
      tabindex="-1"
    >
      <div class="perm-titlebar">
        <span class="perm-title">{{ request.title }}</span>
        <span v-if="request.toolName" class="perm-tool">{{ request.toolName }}</span>
        <span class="spacer"></span>
        <button
          v-if="(request.message || request.reviewPath) && !resolved"
          class="perm-toggle"
          :class="showDetail ? 'open' : ''"
          :title="showDetail ? 'Collapse details' : 'Expand details'"
          @click="showDetail = !showDetail"
        >
          <Icon :name="showDetail ? 'expandLess' : 'expandMore'" :size="14" />
        </button>
      </div>

      <!-- 待审 diff 已打开是操作前提，不放进折叠区 -->
      <div v-if="request.reviewPath && !resolved" class="permission-review-hint">
        Pending diff opened in editor: {{ request.reviewPath }}
      </div>

      <div v-if="request.message && showDetail" class="perm-detail">
        <pre class="perm-cmd">{{ request.message }}</pre>
      </div>

      <!-- 已解决：只显示结果（正常流程里卡片会被立即移除，这里是兜底） -->
      <div v-if="resolved" class="permission-outcome">
        {{ resolved === "allowed" ? "Allowed" : resolved === "denied" ? "Denied" : "Expired (denied)" }}
      </div>

      <template v-else>
        <div class="perm-options">
          <button
            v-for="(a, i) in actions"
            :key="a.label"
            class="perm-option"
            :class="i === clampSelection(sel, actions.length) ? 'selected' : ''"
            @mouseenter="sel = i"
            @click="run(i)"
          >
            <span class="perm-num">{{ i + 1 }}</span>
            <span class="perm-option-label">{{ a.label }}</span>
          </button>
        </div>

        <input
          v-model="note"
          class="perm-note"
          placeholder="Tell pi what to do instead"
          @keydown.enter.prevent="sendInstead"
        />

        <div class="perm-esc">Esc to cancel</div>
      </template>
    </div>
  </div>
</template>