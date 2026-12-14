/**
 * 渲染一条 UI 消息（用户提问 / 助手回复）。
 *
 *
 *
 * 结构说明（时间线的关键设计）：
 *   一条 assistant 消息可能拆成多行（思考 / 工具 / 文本），每行一个 `TimelineRow`；
 *   「过程」与「最终回答」之间的轨道断口由共享层 `railOf()` 计算 —— 只有本轮真正结束才断，
 *   流式进行中断口会导致时间线中间出现空洞（历史 bug）。
 *
 * 这里的 `rows` 是一个 computed：把 blocks 映射成 {kind, tone, key} 的列表，
 * 与 行列表的构建过程见 rows.ts。
 */
<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import type { ToolState, UIMessage } from "../../shared/protocol";
import { gapAfter, highlightSegments, imageChipLabel, railOf, rowTime, type RowKind } from "../../webview-shared/rows";
import { vscode } from "../../webview-shared/vscode";
import ImageLightbox from "./ImageLightbox.vue";
import MarkdownBlock from "./MarkdownBlock.vue";
import TimelineRow from "./TimelineRow.vue";
import ToolCard from "./ToolCard.vue";
import Icon from "./Icon.vue";

const props = defineProps<{
  message: UIMessage;
  /** 工具状态表（按 toolCallId 索引） */
  tools: Record<string, ToolState>;
  /** 下一条消息的首行类型（用于计算本消息最后一行的间距） */
  nextKind?: RowKind;
  /** 本条消息是否是本轮最终回答（决定轨道断口与时间戳） */
  isTurnFinal?: boolean;
  /** 纯文本最终回答之前的最后一条过程消息：轨道在此截断 */
  endRail?: boolean;
  /** 搜索高亮词 */
  highlight?: string;
  /**
   * 是否是"用户刚发出"的那一条（播放一次进场动画）。
   *
   * 为什么用标记而不是给所有消息加 animation：打开历史会话时整屏消息会同时重建，
   * 全屏一起淡入会像界面在闪。只有真正发送的那一条才该有"出现"的感觉。
   */
  enter?: boolean;
  /**
   * 刚出现的卡片 key 集合（`tool:<id>` / `think:<messageId>`）。
   *
   * 由页面级追踪：只有**增量出现**的卡片才在里面。历史回放 / 会话切换时集合为空，
   * 否则恢复一个长会话会让整屏卡片一起闪（`.msg-enter` 当初就是这么定下来的）。
   */
  enterCards?: Set<string>;
  /** 注册锚点元素（用于“跳到某条消息”和吸顶提示卡） */
  registerAnchor?: (id: string, el: HTMLElement | null) => void;
  /**
   * 用户主动展开了一段折叠内容（思考块 / 工具卡）时通知父级。
   *
   * 父级据此**退出自动跟随**：展开是「我要读这段」的明确意图，
   * 如果继续贴底，下一个 delta 到达时视图会被拽回最底部 ——
   * 表现为"刚展开思考，立刻只剩尾部可见"。
   */
  onExpand?: () => void;
  /**
   * 思考块是否展开（**受控**：状态在页面级 `expandedThoughts` 里）。
   *
   * 组件内部不持有这个状态 —— 任何一次重建都会把它重置成收起，
   * 用户看到的就是"看着看着自己关了"。
   */
  thoughtOpen?: boolean;
  /**
   * 这条**用户消息**是否已展开。
   *
   * 为什么要折叠：用户经常把一大段日志/代码/markdown 直接贴进来，
   * 一条消息就能占满整个视口，导致要滚很久才能看到下面的回复
   * （用户截图反馈）。
   *
   * 状态放在页面级（`App.vue` 的 `expandedUser`）而不是组件内 ——
   * 与 `thoughtOpen` / `toolOpenIds` 同一套理由：任何一次组件重建都会丢掉局部状态。
   */
  userExpanded?: boolean;
  /** 已展开的工具卡 id 集合（页面级状态，透传给每张卡） */
  toolOpenIds?: Set<string>;
}>();

/** 展开状态由父级持有，这里只发意图 */
const emit = defineEmits<{
  (e: "toggle-thought"): void;
  /** 切换某张工具卡的展开状态 */
  (e: "toggle-tool", toolCallId: string): void;
  /** 运行结束，请父级收起该卡 */
  (e: "close-tool", toolCallId: string): void;
  /** 切换用户消息的展开/折叠（状态由父级持有） */
  (e: "toggle-user-expand"): void;
}>();

/** 点击图片 chip 时打开的大图预览（null = 不显示） */
const preview = ref<{ data: string; mimeType: string } | null>(null);

/**
 * 把图片块转成 data URL。
 *
 * @param block image block（可能没有 data —— 历史会话超预算时会被裁掉）
 * @returns data URL；没有数据时 undefined
 */
function dataUrlOf(block: { data?: string; mimeType: string }): string | undefined {
  return block.data ? `data:${block.mimeType};base64,${block.data}` : undefined;
}

/**
 * 点击 chip：只有带数据的图片才能预览。
 *
 * @param block image block
 */
function openImage(block: { data?: string; mimeType: string }): void {
  if (block.data) preview.value = { data: block.data, mimeType: block.mimeType };
}

/** 用户消息里可读的文本（正文 + 思考） */
const userText = computed(() =>
  props.message.blocks
    .map((b) => (b.kind === "text" ? b.text : b.kind === "thinking" ? b.text : ""))
    .join(""),
);

/** 用户消息文本的搜索高亮片段（换行也在这里，因为 <pre> 保留空白） */
const userSegments = computed(() => highlightSegments(userText.value, props.highlight));

/** 用户消息携带的图片附件 */
const userImages = computed(() => props.message.blocks.filter((b) => b.kind === "image"));

/**
 * 用户消息折叠前显示的行数。
 *
 * 12 行大约是一个 1080p 面板里 1/3 屏高 —— 足够看清提问大意，
 * 又不至于把下面的回复挤出视野。
 */
const USER_COLLAPSE_LINES = 12;

/** 超过这个字符数也折叠：有些人贴的是不带换行的超长单行（压缩过的 JSON、base64） */
const USER_COLLAPSE_CHARS = 800;

/** 用户输入的原始行数（`<pre>` 保留换行，所以行数就是视觉行数的下界） */
const userLineCount = computed(() => userText.value.split("\n").length);

/** 这条用户消息是否长得该折叠 */
const userIsLong = computed(
  () => userLineCount.value > USER_COLLAPSE_LINES || userText.value.length > USER_COLLAPSE_CHARS,
);

/**
 * 当前是否处于折叠状态。
 *
 * **搜索命中时强制展开** —— 否则用户 Ctrl+F 搜到了内容，却因为它被折起来
 * 而看不见高亮，等于搜不到。
 */
const userCollapsed = computed(() => userIsLong.value && !props.userExpanded && !props.highlight);

/** 折起来的部分有多少行（按钮文案用） */
const userHiddenLines = computed(() => Math.max(0, userLineCount.value - USER_COLLAPSE_LINES));

/** 助手消息里的思考文本 */
const thinkingText = computed(() =>
  props.message.blocks
    .filter((b) => b.kind === "thinking")
    .map((b) => (b.kind === "thinking" ? b.text : ""))
    .join(""),
);

/** 耗时（秒），用于「Thought for Ns」 */
const seconds = computed(() =>
  props.message.durationMs != null ? Math.max(1, Math.round(props.message.durationMs / 1000)) : undefined,
);

/** 一行渲染数据 */
interface Row {
  kind: RowKind;
  tone: "muted" | "ok" | "error" | "running" | "warn";
  key: string;
  /** 行内是哪种内容（模板里据此选组件） */
  type: "think" | "tool" | "text" | "error" | "note";
  /** 文本内容（text / error / note 用） */
  text?: string;
  /** 工具信息（tool 行用） */
  toolCallId?: string;
  toolName?: string;
  toolArgs?: unknown;
  /** 该行之后是否显示流式光标 */
  cursor?: boolean;
}

/**
 * 把 blocks 映射成行列表。
 *
 * 顺序规则完全一致：思考在最前，然后按 blocks 顺序输出工具卡与文本，
 * 最后追加错误 / 截断提示。
 */
const rows = computed<Row[]>(() => {
  const m = props.message;
  const out: Row[] = [];

  if (thinkingText.value) {
    out.push({ kind: "think", tone: "muted", key: "think", type: "think", text: thinkingText.value });
  }

  m.blocks.forEach((b, i) => {
    if (b.kind === "toolcall") {
      const st = props.tools[b.toolCallId]?.status;
      out.push({
        kind: "tool",
        tone: st === "error" ? "error" : st === "running" ? "running" : "ok",
        /**
         * key 只用 toolCallId，**不带 blocks 下标**。
         *
         * 踩过的坑：流式期间 blocks 是累积的，而 `messageEnd` 会用宿主的完整历史
         * 整体替换一次 —— 如果历史里多了 thinking / text 块，toolcall 的下标就会变。
         * 带下标的 key 会因此变化 → 工具卡被**销毁重建** → 用户刚展开的卡片自己关上了
         * （用户反馈「正在看的思考和卡片被关掉」）。
         */
        key: b.toolCallId,
        type: "tool",
        toolCallId: b.toolCallId,
        toolName: b.toolName,
        toolArgs: b.args,
      });
    } else if (b.kind === "text" && b.text) {
      out.push({
        kind: "text",
        tone: "muted",
        // 文本块在协议里没有稳定 id，只能用下标；文本行没有"展开状态"，
        // 重建只影响一次 markdown 渲染，可以接受
        key: `t${i}`,
        type: "text",
        text: b.text,
        // 流式输出时，最后一个文本块末尾显示光标
        cursor: !!m.streaming && i === m.blocks.length - 1,
      });
    }
  });

  if (m.error) out.push({ kind: "text", tone: "error", key: "err", type: "error", text: m.error });
  if (m.stopReason === "length") {
    out.push({ kind: "text", tone: "warn", key: "len", type: "note", text: "Response cut off at the output token limit." });
  }
  return out;
});

/**
 * 切换思考块的展开状态（点标题行）。
 *
 * 状态本身在页面级（`expandedThoughts`），这里只：
 *  1. 发 `toggle-thought` 让父级改状态；
 *  2. 展开时通知父级退出自动跟随；
 *  3. 展开后补偿 scrollTop，让标题行停在用户点击的位置
 *     （否则高度变化会把它顶出视口，用户看到的是内容中段）。
 *
 * @param e 点击事件（用来定位标题行与滚动容器）
 */
function toggleThought(e: MouseEvent): void {
  const willOpen = !props.thoughtOpen;
  emit("toggle-thought");
  if (!willOpen) return;

  props.onExpand?.();
  const summary = (e.currentTarget as HTMLElement | null) ?? null;
  const wrap = summary?.closest(".messages") as HTMLElement | null;
  if (!summary || !wrap) return;

  const relativeTop = (): number => summary.getBoundingClientRect().top - wrap.getBoundingClientRect().top;
  const before = relativeTop();
  nextTick(() => {
    const drift = relativeTop() - before;
    if (drift !== 0) wrap.scrollTop += drift;
  });
}

/** 最后一个文本行的下标（-1 = 没有文本行） */
const lastTextIdx = computed(() => {
  let idx = -1;
  rows.value.forEach((r, i) => {
    if (r.type === "text") idx = i;
  });
  return idx;
});

/** 第 i 行的轨道断口（规则在共享层） */
function rail(i: number): "start" | "end" | undefined {
  return railOf(i, {
    rows: rows.value.length,
    lastTextIdx: lastTextIdx.value,
    isTurnFinal: props.isTurnFinal,
    endRail: props.endRail,
  });
}

/** 本消息最后一行是否有意截断轨道（决定 hover 操作行是否补连线） */
const cutTail = computed(() => rows.value.length > 0 && rail(rows.value.length - 1) === "end");

/**
 * 可复制的正文。
 *
 * ⚠️ 纯空白（模型在两次工具调用之间吐个 `"\n"`）必须归为「没有正文」：
 * 否则面板上会出现一个孤零零的复制按钮悬在空白行下（用户实测截图反馈）。
 * 拿 trim 后的结果判空，但**返回原文**，别改用户要复制的内容。
 */
const copyText = computed(() => {
  const text = props.message.blocks
    .filter((b) => b.kind === "text")
    .map((b) => (b.kind === "text" ? b.text : ""))
    .join("\n\n");
  return text.trim() ? text : "";
});

/**
 * 这条消息能不能重试（被中断或出错）。
 *
 * 单独抽出来是因为它不必依赖正文：出错时正文可能是空的，
 * 但重试按钮仍然得看得见。
 */
const canRetry = computed(() => Boolean(props.message.error || props.message.stopReason === "aborted"));

/** 复制按钮的“已复制”反馈 */
const copied = ref(false);

/**
 * 复制回复内容到剪贴板（通过宿主，原因：webview 里 navigator.clipboard 可能受权限限制）。
 */
function copy(): void {
  vscode.postMessage({ type: "copyText", text: copyText.value });
  copied.value = true;
  setTimeout(() => (copied.value = false), 1500);
}

/** 给 TimelineRow 计算间距：最后一行看 nextKind，中间行看 gapAfter */
function padOf(i: number): number {
  if (i === rows.value.length - 1) return props.nextKind ? 18 : 0;
  return gapAfter(rows.value[i].kind, rows.value[i + 1]?.kind);
}
</script>

<template>
  <!-- ================= 用户消息 ================= -->
  <TimelineRow v-if="message.role === 'user'" tone="user" :pad="gapAfter('user', nextKind)">
    <div v-if="message.timestamp" class="row-head">
      <span class="row-time-static">{{ rowTime(message.timestamp) }}</span>
    </div>
    <div
      class="user-card"
      :class="{ 'msg-enter': enter }"
      :id="`anchor-${message.id}`"
      :ref="(el) => registerAnchor?.(message.id, el as HTMLElement | null)"
    >
      <div v-if="userImages.length" class="image-chips">
        <!-- 有 base64 时可以点开看大图（ImageLightbox）；历史会话超预算的图片只有文件名 -->
        <span
          v-for="(b, i) in userImages"
          :key="i"
          class="image-chip"
          :class="b.kind === 'image' && b.data ? 'clickable' : ''"
          :title="b.kind === 'image' && b.data ? 'Click to preview' : 'Image data no longer available'"
          @click="b.kind === 'image' && openImage(b)"
        >
          <img
            v-if="b.kind === 'image' && dataUrlOf(b)"
            class="image-chip-thumb"
            :src="dataUrlOf(b)"
            alt=""
          />
          <Icon name="image" :size="12" /> {{ b.kind === "image" ? imageChipLabel(b.mimeType) : "" }}
        </span>
      </div>
      <!-- 注意：<pre> 内容必须写在一行，模板缩进会被原样保留（历史的“首行缩进”bug） -->
      <pre
        v-if="userText"
        class="user-text"
        :class="{ clamped: userCollapsed }"
      ><template v-for="(seg, i) in userSegments" :key="i"><mark v-if="seg.hit">{{ seg.text }}</mark><template v-else>{{ seg.text }}</template></template></pre>
      <!--
        长消息的折叠开关。
        为什么放在 <pre> 外面而不是里面：<pre> 保留空白，任何缩进都会变成内容。
        折叠只影响显示（max-height + 遮罩），文本本身完整 —— 复制按钮拿到的仍是全文。
      -->
      <button
        v-if="userIsLong"
        class="user-expand"
        type="button"
        :aria-expanded="!userCollapsed"
        @click="emit('toggle-user-expand')"
      >
        {{ userCollapsed ? `Show full message (${userHiddenLines} more lines)` : "Collapse" }}
      </button>
      <div class="msg-actions user-actions">
        <button class="msg-action-btn" title="Edit & resend (fork)" @click="vscode.postMessage({ type: 'editMessage', id: message.id })">
          <Icon name="edit" :size="12" />
        </button>
      </div>
      <!-- 用户消息夹带的工具调用（例如 ! 执行的 bash） -->
      <template v-for="(b, i) in message.blocks" :key="`${i}-${b.kind}`">
        <ToolCard
          v-if="b.kind === 'toolcall'"
          :tool-call-id="b.toolCallId"
          :tool-name="b.toolName"
          :args="b.args"
          :tool="tools[b.toolCallId]"
        />
      </template>
    </div>

    <!-- 已发送图片的大图预览：点背景或 Esc 关闭 -->
    <ImageLightbox :image="preview ?? undefined" @close="preview = null" />
  </TimelineRow>

  <!-- ================= 助手消息 ================= -->
  <div
    v-else
    class="assistant-msg"
    :class="cutTail ? 'no-tail' : ''"
    :id="`anchor-${message.id}`"
    :ref="(el) => registerAnchor?.(message.id, el as HTMLElement | null)"
  >
    <TimelineRow v-for="(r, i) in rows" :key="r.key" :tone="r.tone" :pad="padOf(i)" :rail="rail(i)">
      <!-- 最终回答的时间戳（只在 turn 结束且非流式时显示） -->
      <span v-if="i === lastTextIdx && isTurnFinal && !message.streaming && message.timestamp" class="row-time">
        {{ rowTime(message.timestamp) }}
      </span>

      <!-- 思考块：折叠（受控展开，为了能做高度动画） -->
      <div
        v-if="r.type === 'think'"
        class="thought"
        :class="{ open: thoughtOpen, 'card-enter': enterCards?.has(`think:${message.id}`) }"
      >
        <button
          type="button"
          class="thought-summary"
          :aria-expanded="thoughtOpen"
          @click="toggleThought"
        >
          <span v-if="message.streaming" class="thought-live">Thinking…</span>
          <template v-else>Thought for {{ seconds != null ? `${seconds}s` : "a while" }}</template>
        </button>
        <div class="thought-body">
          <div class="thought-body-inner">
            <pre>{{ r.text }}</pre>
          </div>
        </div>
      </div>

      <!-- 工具卡 -->
      <ToolCard
        v-else-if="r.type === 'tool'"
        :tool-call-id="r.toolCallId ?? ''"
        :tool-name="r.toolName ?? ''"
        :args="r.toolArgs"
        :tool="tools[r.toolCallId ?? '']"
        :highlight="highlight"
        :on-expand="onExpand"
        :tool-id="r.toolCallId ?? ''"
        :tool-open="toolOpenIds?.has(r.toolCallId ?? '') ?? false"
        :enter="enterCards?.has(`tool:${r.toolCallId ?? ''}`) ?? false"
        @toggle-tool="emit('toggle-tool', r.toolCallId ?? '')"
        @close-tool="emit('close-tool', r.toolCallId ?? '')"
      />

      <!-- 文本：markdown + 流式光标 -->
      <template v-else-if="r.type === 'text'">
        <MarkdownBlock :text="r.text ?? ''" />
        <span v-if="r.cursor" class="cursor">▍</span>
      </template>

      <div v-else-if="r.type === 'error'" class="msg-error">{{ r.text }}</div>
      <div v-else-if="r.type === 'note'" class="msg-note">{{ r.text }}</div>

      <!--
        hover 操作行：复制 / 重试。

        ⚠️ 必须贴着**最后一段正文**，不能挂在整条消息的末尾。
        以前的写法是消息末尾一个独立的 `.msg-actions` —— 当消息结构是
        「文字 → 工具卡」时（模型先说明再调工具，非常常见），按钮就跑到
        工具卡下方，隔着一段空白悬在那里，看上去像个凭空出现的按钮
        （用户连续两次截图反馈「为什么这儿有一个复制按钮」）。
      -->
      <div v-if="i === lastTextIdx && !message.streaming && (copyText || canRetry)" class="msg-actions">
        <button v-if="copyText" class="msg-action-btn" :title="copied ? 'Copied' : 'Copy response'" @click="copy">
          <Icon :name="copied ? 'check' : 'contentCopy'" :size="12" />
        </button>
        <button v-if="canRetry" class="msg-action-btn" title="Retry last prompt" @click="vscode.postMessage({ type: 'retry' })">
          <Icon name="refresh" :size="12" /> Retry
        </button>
      </div>
    </TimelineRow>
  </div>
</template>