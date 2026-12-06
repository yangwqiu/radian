/**
 * 工具调用卡片（bash / read / write / edit / …）。
 *
 * 工具执行卡：标题行（工具名 + 路径/摘要 + 状态 + 时长 + 操作）+ 可展开的 IN/OUT。
 *  - **正在运行的 bash 自动展开**（流式输出可以实时看到）；完成时自动收起；
 *  - 点标题行手动展开/收起；
 *  - 头部右侧按钮：diff / undo / 复制输出 / 重跑命令；文件路径可点击（作为 @ 附件插入输入框）；
 *  - 展开后是 IN / OUT 两个框，OUT 支持搜索高亮。
 *
 * 事件一律通过 `vscode.postMessage` 发给宿主。
 */
<script setup lang="ts">
import { computed, nextTick, watch } from "vue";
import { describeCommand } from "../../shared/format";
import type { ToolState } from "../../shared/protocol";
import { highlightSegments } from "../../webview-shared/rows";
import { mergeToolArgs, toolCommand, toolFilePath } from "../../webview-shared/tools";
import { vscode } from "../../webview-shared/vscode";
import type { IconName } from "../../webview-shared/icons";
import Icon from "./Icon.vue";

const props = defineProps<{
  toolCallId: string;
  toolName: string;
  /** 消息 block 里带的参数（可能为空，以 tool.args 为准） */
  args?: unknown;
  /** 宿主的实时工具状态（流式输出、退出码、是否可 diff…） */
  tool?: ToolState;
  /** 当前搜索词（用于高亮输出） */
  highlight?: string;
  /** 用户展开卡片时通知父级（父级据此退出自动跟随，避免 delta 把视图拽走） */
  onExpand?: () => void;
  /** 这张卡的 toolCallId（展开状态按它索引，父级持有） */
  toolId?: string;
  /** 是否是刚出现的那张卡（播一次进场动画，由页面级追踪） */
  enter?: boolean;
  /**
   * 是否展开（**受控**：状态在页面级 `expandedTools` 里）。
   *
   * 组件内不持有这个状态 —— 任何一次重建都会把它重置成收起，
   * 用户看到的就是"看着看着自己关了"（思考块踩过同一个坑）。
   */
  toolOpen?: boolean;
}>();

/**
 * 工具名 → 图标名。
 *
 * 用 `IconName` 而不是字符串：图标名拼错时 TS 会直接报错，
 * 不会静默渲染出一个空白 SVG。未列出的工具回退到 `build`（扳手）。
 */
const TOOL_ICON: Record<string, IconName> = {
  bash: "terminal",
  read: "description",
  write: "edit",
  edit: "edit",
  grep: "search",
  find: "search",
  ls: "folder",
};

const status = computed(() => props.tool?.status ?? "running");
const output = computed(() => props.tool?.output ?? "");

/**
 * 参数取「消息 block 的 args」与「toolStart 上报的 args」的并集（后者优先）。
 *
 * 为什么合并：历史回放里 toolState 往往没有 args，而 block 的 args 也可能是空对象；
 * 只取一边就会出现“卡片只有 OUT、没有 IN、头部没有摘要”的空壳。
 */
const fullArgs = computed(() => mergeToolArgs(props.args, props.tool?.args));

/** 涉及的文件路径（write/edit/read 才有） */
const filePath = computed(() => toolFilePath(props.tool?.filePath, fullArgs.value));

/** bash 命令：args 缺失时回退到输出首行的 shell 回显（`> cmd`） */
const command = computed(() => (props.toolName === "bash" ? toolCommand(fullArgs.value, output.value) : ""));

/** 头部摘要：bash 用人话描述命令，其它工具显示文件路径 */
const summary = computed(() => (props.toolName === "bash" ? describeCommand(command.value) : "") || filePath.value || "");

/** 展开后的“输入”文本（各工具取不同字段） */
const inText = computed(() => {
  const a = fullArgs.value;
  if (props.toolName === "bash") return command.value;
  if (props.toolName === "write") return `${filePath.value ?? ""}\n\n${String(a.content ?? "").slice(0, 1600)}`;
  if (props.toolName === "edit") {
    const edits = (a.edits as { oldText?: string; newText?: string }[] | undefined) ?? [];
    return `${filePath.value ?? ""}\n\n${edits
      .map((e, i) => `--- edit ${i + 1} ---\n- ${String(e.oldText ?? "").slice(0, 300)}\n+ ${String(e.newText ?? "").slice(0, 300)}`)
      .join("\n")}`;
  }
  // 没有参数时不显示 "{}"（否则就是一个没有信息量的 IN 框）
  return props.args && Object.keys(props.args as Record<string, unknown>).length > 0
    ? JSON.stringify(props.args).slice(0, 800)
    : "";
});

/** 展开状态由父级持有：这里只发意图 */
const emit = defineEmits<{
  /** 用户点了标题行（或要切换） */
  (e: "toggle-tool"): void;
  /** 运行结束，请求收起（父级据此把它从 expandedTools 里移除） */
  (e: "close-tool"): void;
}>();

/**
 * 状态变化：运行结束时请求收起。
 *
 * 原实现是"任何非 running 状态 → open = false"（包括用户手动展开过的），
 * 这条产品规则保留（用户要求「输出结束就关掉」），只是执行者从组件换成了父级。
 *
 * 比"只比较相邻两次 status"更鲁棒：无论中间漏掉几次状态变化
 * （历史回放 / toolsSync 与 toolEnd 交错到达），只要最终不是 running 就收起。
 */
watch(status, (next) => {
  if (next !== "running" && props.toolOpen) emit("close-tool");
});

/**
 * 手动切换展开状态（标题行点击）。
 *
 * 展开时除了让父级改状态，还要：
 *  1. 通知父级退出自动跟随（否则流式 delta 会把视图拽到底部）；
 *  2. 把标题行拉回原位 —— 展开让卡片变高，`scrollTop` 不变会让标题向上滚出视口。
 *
 * @param e 点击事件（用来定位标题行与滚动容器）
 */
function toggle(e: MouseEvent): void {
  const willOpen = !props.toolOpen;
  emit("toggle-tool");
  if (!willOpen) return;

  props.onExpand?.();
  const header = (e.currentTarget as HTMLElement | null) ?? null;
  const wrap = header?.closest(".messages") as HTMLElement | null;
  if (!header || !wrap) return;

  const relativeTop = (): number => header.getBoundingClientRect().top - wrap.getBoundingClientRect().top;
  const before = relativeTop();
  nextTick(() => {
    const drift = relativeTop() - before;
    if (drift !== 0) wrap.scrollTop += drift;
  });
}

/** 输出里的搜索高亮片段 */
const outputSegments = computed(() => highlightSegments(output.value, props.highlight));

/** 把文件路径作为附件发给输入框（自定义事件，供输入框接收） */
function attachFile(path: string): void {
  window.dispatchEvent(new CustomEvent("pi-attach-file", { detail: path }));
}
</script>

<template>
  <div class="tool-card" :class="[`tool-${status}`, { 'card-enter': enter }]">
    <!-- 标题行：点击切换展开；内部按钮都要 stopPropagation -->
    <div class="tool-header" @click="toggle">
      <span class="tool-name">
        <Icon :name="TOOL_ICON[toolName] ?? 'build'" :size="14" /> {{ toolName }}
      </span>

      <button
        v-if="filePath"
        class="tool-file"
        title="Attach this file to the prompt"
        @click.stop="attachFile(filePath)"
      >
        {{ filePath }}
      </button>
      <span v-else-if="summary" class="tool-summary">{{ summary }}</span>

      <span class="spacer"></span>

      <span v-if="status === 'running'" class="tool-status status-running">running…</span>
      <span v-else-if="status === 'error'" class="tool-status status-error">error</span>
      <span v-else-if="status === 'done' && tool?.durationMs != null" class="tool-status">
        {{ (tool.durationMs / 1000).toFixed(1) }}s
      </span>
      <span v-if="tool?.exitCode != null && tool.exitCode !== 0" class="tool-status status-error">
        exit {{ tool.exitCode }}
      </span>

      <button
        v-if="tool?.canDiff && status !== 'running'"
        class="tool-diff"
        @click.stop="vscode.postMessage({ type: 'openDiff', toolCallId })"
      >
        diff
      </button>
      <button
        v-if="tool?.canUndo && status !== 'running'"
        class="tool-diff tool-undo"
        title="Restore file to pre-change content"
        @click.stop="vscode.postMessage({ type: 'undoChange', toolCallId })"
      >
        undo
      </button>
      <button
        v-if="output && status !== 'running'"
        class="tool-diff"
        title="Copy output"
        @click.stop="vscode.postMessage({ type: 'copyText', text: output })"
      >
        <Icon name="contentCopy" :size="14" />
      </button>
      <button
        v-if="toolName === 'bash' && command && status !== 'running'"
        class="tool-diff"
        title="Re-run command"
        @click.stop="vscode.postMessage({ type: 'rerunBash', command })"
      >
        <Icon name="refresh" :size="14" />
      </button>

      <span class="tool-caret"><Icon :name="toolOpen ? 'expandMore' : 'chevronRight'" :size="14" /></span>
    </div>

    <!-- 展开区常驻 DOM，用 grid-template-rows 做高度过渡（v-if 无法动画） -->
    <div class="tool-body-wrap" :class="{ open: toolOpen }">
      <div class="tool-body">
      <div class="io-card">
        <div v-if="inText" class="io-in">
          <span class="io-label">IN</span>
          <pre class="io-pre">{{ inText }}</pre>
        </div>
        <div class="io-out">
          <span class="io-label">OUT</span>
          <!--
            注意：`<pre>` 内**不能**有缩进/换行 —— Vue 对 pre 会原样保留空白，
            多行写法会在每一段文本前插入 "\n            "，表现为“第一行开头空了一大截、行间还多出空行”。
            Vue 模板里的换行与缩进会被保留成文本节点，所以必须写成单行。
            这里刻意压成一行，改动时请不要重排。
          -->
          <pre v-if="output" class="io-pre"><template v-for="(seg, i) in outputSegments" :key="i"><mark v-if="seg.hit">{{ seg.text }}</mark><template v-else>{{ seg.text }}</template></template></pre>
          <div v-else class="tool-empty">no output</div>
        </div>
        </div>
      </div>
    </div>
  </div>
</template>