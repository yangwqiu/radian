/**
 * 输入框（composer）—— 阶段 2 的核心组件。
 *
 *
 *
 * 功能清单：
 *  - 多行自适应高度（空时单行，最高 160px）；
 *  - Enter 发送 / Shift+Enter 换行；运行中 Enter = steering，切到 follow-up 则排队；
 *  - `@` 文件补全、`/` 命令补全（解析规则来自共享层 `webview-shared/mentions.ts`），Tab 补全；
 *  - 粘贴图片、拖拽图片 → 转成 base64 附件；拖拽文件路径 → 插入 `@路径`；
 *  - 附件 chips（图片可点开预览，文件可点开编辑器）、可逐个移除；
 *  - 工具卡里点文件路径 → 作为附件 chip 加入（`pi-attach-file` 自定义事件）；
 *  - 宿主的 prefill / attachImages / attachFiles 三个“seq 通道”去重后应用；
 *  - 模型 / 思考级别下拉、权限模式下拉、@ 上下文开关、附件 / 命令按钮、发送 / 停止按钮。
 *
 * 发送成功后 emit `sent`，由 App 负责把消息区贴到底部。
 */
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ImageAttachment, PermissionConfig, WebviewConfig } from "../../shared/protocol";
import { groupCommands } from "../../shared/commands";
import { parseMentionToken, pickCompletion, replaceMentionToken, replaceSlashToken } from "../../webview-shared/mentions";
import { postSafe, vscode } from "../../webview-shared/vscode";
import ImageLightbox from "./ImageLightbox.vue";
import SelectPill from "./SelectPill.vue";
import Icon from "./Icon.vue";

const props = defineProps<{
  /** pi 是否正在跑（决定 Enter 的语义与按钮形态） */
  running: boolean;
  config: WebviewConfig;
  /** 宿主返回的 `@` 候选（含 query，用于避免闪旧结果） */
  mentions?: { query: string; files: string[] };
  commands?: { name: string; description?: string; source?: string }[];
  /** 宿主塞进来的预填文本（带 seq 去重） */
  prefill?: { text: string; seq: number };
  /** 连接不可用时禁用输入 */
  disabled: boolean;
  models?: { models: { id: string; name: string; provider: string }[]; currentId?: string };
  thinking?: { levels: string[]; current?: string };
  permissionConfig?: PermissionConfig;
  /** 宿主推送的图片（带 seq） */
  attachRequest?: { seq: number; images: ImageAttachment[] };
  /** 宿主推送的文件路径（带 seq） */
  attachFiles?: { seq: number; paths: string[] };
}>();

const emit = defineEmits<{
  /** 用户发送了一条消息（宿主据此把聊天视图滚到最新） */
  (e: "sent"): void;
  /**
   * 补全菜单（`@` 文件 / `/` 命令）的显示状态变化。
   *
   * 为什么要把这个状态抛给父组件：菜单是从输入框向上弹的浮层，会盖住消息区底部，
   * 而「跳到最新」按钮正好浮在同一块区域 —— 两者叠在一起（用户截图反馈）。
   * 父组件收到 true 时把 FAB 藏起来。
   */
  (e: "menu-open", open: boolean): void;
}>();

/** 输入框文本 */
const text = ref("");
/** 待发送的图片附件（base64，不含 data-url 前缀） */
const images = ref<ImageAttachment[]>([]);
/** 待发送的文件引用（会以 `@路径` 拼进消息） */
const files = ref<string[]>([]);
/** 运行中：是排队为 follow-up（true）还是立刻 steering（false） */
const followUp = ref(false);
/** 是否附带当前文件/选区作为上下文 */
const attach = ref(props.config.autoAttachContext);
/** 图片预览（null = 不显示） */
const preview = ref<ImageAttachment | null>(null);

/** textarea 元素 */
const taRef = ref<HTMLTextAreaElement | null>(null);

/** 已应用的 prefill / attachRequest / attachFiles 的 seq（用于去重） */
let lastPrefill = 0;
let lastAttach = 0;
let lastFiles = 0;

/**
 * 光标位置（selectionStart）。
 *
 * 为什么要显式存成 ref：`selectionStart` 是 DOM 的**非响应式**属性。
 * 原来直接在 computed 里读它，插入补全后 text 变了但光标位置还是旧的，
 * 算出来的 caretText 仍是 `@src/ho` 的前缀 → 补全菜单**关不掉**。
 * 现在由 input / keyup / click / select 主动同步，插入后也会显式更新，
 * 菜单因此能随文本立刻消失。
 */
const caretPos = ref(0);

/** 用户按 Esc 临时收起补全菜单（下次输入自动恢复） */
const menuDismissed = ref(false);

/** 补全菜单用：光标前的文本（显式依赖 text + caretPos） */
const caretText = computed(() => text.value.slice(0, Math.min(caretPos.value, text.value.length)));

/** 文本或光标一变，就重新允许显示补全菜单 */
watch([text, caretPos], () => {
  menuDismissed.value = false;
});

/**
 * 从 DOM 同步光标位置。
 *
 * @param e 原生输入/键盘/鼠标事件
 */
function syncCaret(e: Event): void {
  const el = e.target as HTMLTextAreaElement | null;
  if (el && typeof el.selectionStart === "number") caretPos.value = el.selectionStart;
}

/** 当前该显示哪个补全菜单（规则在共享层） */
const completion = computed(() =>
  // maxCommands 从 12 提到 30：命令多的时候列表被截断（用户反馈“命令不全”）
  pickCompletion({ caretText: caretText.value, mentionState: props.mentions, commands: props.commands, maxCommands: 30 }),
);

const showMentions = computed(() => !menuDismissed.value && completion.value.kind === "mention");
const showCommands = computed(() => !menuDismissed.value && completion.value.kind === "command");

/** 补全菜单是否可见（任一菜单打开即视为可见） */
const menuVisible = computed(() => showMentions.value || showCommands.value);

// 状态变化就通知父组件：父级用它决定要不要隐藏「跳到最新」按钮
watch(menuVisible, (open) => emit("menu-open", open), { immediate: true });
/** 命令候选（渲染用） */
const slashMatches = computed(() => (completion.value.kind === "command" ? completion.value.matches : []));

/**
 * 命令候选按来源分组（Built-in / Extension / Prompt / Skill）。
 *
 * 为什么要分组：内置命令（宿主自己实现）和扩展/技能命令（交给 pi 执行）混在一起时，
 * 用户分不清"选中后会不会真的执行"。组标题是纯展示，不改变任何行为。
 */
const commandGroups = computed(() => groupCommands(slashMatches.value));

/** `/` 命令请求只在第一次显示菜单时发一次 */
let commandsRequested = false;
watch(showCommands, (visible) => {
  if (visible && !commandsRequested) {
    commandsRequested = true;
    vscode.postMessage({ type: "requestCommands" });
  }
});

/** 配置里的“附带上下文”默认值变化时同步（例如切换工作区） */
watch(
  () => props.config.autoAttachContext,
  (v) => (attach.value = v),
);

/** 宿主预填文本 */
watch(
  () => props.prefill,
  (p) => {
    if (!p || p.seq === lastPrefill) return;
    lastPrefill = p.seq;
    text.value = text.value ? `${text.value}\n${p.text}` : p.text;
    focusInput();
  },
);

/** 宿主推送的图片 */
watch(
  () => props.attachRequest,
  (req) => {
    if (!req || req.seq === lastAttach) return;
    lastAttach = req.seq;
    images.value = [...images.value, ...req.images];
  },
);

/** 宿主推送的文件路径 */
watch(
  () => props.attachFiles,
  (req) => {
    if (!req || req.seq === lastFiles) return;
    lastFiles = req.seq;
    files.value = [...new Set([...files.value, ...req.paths])];
    focusInput();
  },
);

/**
 * 聚焦输入框，并把光标放到末尾。
 *
 * 补全后必须重新聚焦，否则用户要继续输入还得再点一次。
 */
async function focusInput(): Promise<void> {
  await nextTick();
  const ta = taRef.value;
  if (!ta) return;
  ta.focus();
  const end = ta.value.length;
  ta.setSelectionRange(end, end);
  caretPos.value = end;
}

/**
 * 多行自适应高度。
 *
 * 空文本时把 inline height 清掉（回落到 `rows=1` 的单行高度）——
 * 用 scrollHeight 计算在空 placeholder 时可能算出“幻影行”，导致输入框偏高。
 */
watch(text, async () => {
  await nextTick();
  const ta = taRef.value;
  if (!ta) return;
  if (!text.value) {
    ta.style.height = "";
    return;
  }
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
});

/**
 * 输入变化：更新文本 + 边打字边查 `@` 候选。
 */
function onInput(e: Event): void {
  text.value = (e.target as HTMLTextAreaElement).value;
  syncCaret(e);
  const token = parseMentionToken(text.value);
  if (token) vscode.postMessage({ type: "mentionQuery", query: token.query });
}

/**
 * 把选中的文件插到 `@` 后面。
 *
 * @param file 文件路径（工作区相对）
 */
function insertMention(file: string): void {
  // 必须保留 `@`（正则与替换规则在共享层），否则补全后变成普通文本，pi 收不到文件引用
  text.value = replaceMentionToken(text.value, file);
  void focusInput();
}

/**
 * 把选中的命令插到 `/` 后面。
 *
 * @param name 命令名（不含 `/`）
 */
function insertCommand(name: string): void {
  text.value = replaceSlashToken(text.value, name);
  caretPos.value = text.value.length;
  menuDismissed.value = true;
  void focusInput();
}

/**
 * 发送消息。
 *
 * @param behavior 运行中的投递方式（steer = 插话，followUp = 排队）
 */
function send(behavior?: "steer" | "followUp"): void {
  const trimmed = text.value.trim();
  if (!trimmed && !images.value.length && !files.value.length) return;
  const withFiles = files.value.length
    ? `${files.value.map((f) => `@${f}`).join(" ")}\n${trimmed}`.trim()
    : trimmed;
  // 诊断：把“真的走到了发送分支”记录到输出频道，便于定位“点了没反应”
  postSafe({
    type: "clientLog",
    text: `send: len=${withFiles.length} images=${images.value.length} files=${files.value.length} behavior=${behavior ?? "-"}`,
  });
  postSafe({
    type: "send",
    text: withFiles,
    // **必须映射成纯对象**：`images.value` 是 Vue 的响应式数组（Proxy），
    // 而 postMessage 走结构化克隆，Proxy 会抛 DataCloneError → 消息静默丢失。
    images: images.value.map((i) => ({ data: i.data, mimeType: i.mimeType })),
    behavior,
    attachContext: attach.value,
  });
  text.value = "";
  images.value = [];
  files.value = [];
  followUp.value = false;
  // 告诉宿主“我刚发了一条”：让它把消息列表贴到底部
  emit("sent");
}

/**
 * 键盘处理：Tab 补全 / Enter 发送 / Shift+Enter 换行。
 */
function onKeyDown(e: KeyboardEvent): void {
  /**
   * 输入法（IME）组字期间必须完全放行。
   *
   * 中文/日文输入时，Enter 是“上屏候选词”、Tab 是切换候选、Esc 是取消组字 ——
   * 如果我们在这里 preventDefault 当发送键处理，用户的字就上不了屏，
   * 表现出来就是“打了字但发不出去 / 换行被撤销”。
   * `keyCode === 229` 是部分浏览器/输入法在组字时给出的兜底信号。
   */
  if (e.isComposing || e.keyCode === 229) return;

  // Esc 收起补全菜单（用户反馈“菜单关不掉”）
  if (e.key === "Escape" && (showMentions.value || showCommands.value)) {
    e.preventDefault();
    e.stopPropagation();
    menuDismissed.value = true;
    return;
  }
  if (showMentions.value && e.key === "Tab") {
    e.preventDefault();
    insertMention((props.mentions?.files ?? [])[0] ?? "");
    return;
  }
  if (showCommands.value && e.key === "Tab") {
    e.preventDefault();
    if (slashMatches.value[0]) insertCommand(slashMatches.value[0].name);
    return;
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (!props.disabled) send(props.running ? (followUp.value ? "followUp" : "steer") : undefined);
  }
}

/**
 * 拖拽放下：图片 → 附件；文件路径 / uri-list → 插入 `@路径`。
 */
function onDrop(e: DragEvent): void {
  const dt = e.dataTransfer;
  if (!dt) return;
  const dropped = Array.from(dt.files ?? []);
  const imageFiles = dropped.filter((f) => f.type.startsWith("image/"));

  if (imageFiles.length) {
    e.preventDefault();
    for (const file of imageFiles) readImage(file, (att) => images.value.push(att));
    return;
  }

  // 非图片：优先取 File.path（VSCode 的 webview 会带上真实路径）
  const paths: string[] = [];
  for (const f of dropped) {
    const p = (f as File & { path?: string }).path;
    if (p) paths.push(p);
  }
  // uri-list 兜底（从资源管理器拖拽时常见）
  const uriList = dt.getData("text/uri-list");
  if (uriList) {
    for (const line of uriList.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      try {
        const u = new URL(line);
        if (u.protocol === "file:") paths.push(decodeURIComponent(u.pathname).replace(/^\/([A-Za-z]:)/, "$1"));
      } catch {
        /* 忽略不是 URL 的行 */
      }
    }
  }
  if (paths.length) {
    e.preventDefault();
    const sep = text.value && !text.value.endsWith(" ") ? " " : "";
    text.value = `${text.value}${sep}${paths.join(" ")} `;
    void focusInput();
  }
}

/**
 * 粘贴：剪贴板里的图片转成附件（文本粘贴保持默认行为）。
 */
function onPaste(e: ClipboardEvent): void {
  const items = Array.from(e.clipboardData?.items ?? []);
  for (const item of items) {
    if (!item.type.startsWith("image/")) continue;
    e.preventDefault();
    const file = item.getAsFile();
    if (file) readImage(file, (att) => images.value.push(att));
  }
}

/**
 * 读文件为 base64 附件。
 *
 * @param file 图片文件
 * @param push 读取完成后的回调（追加到附件列表）
 */
function readImage(file: File, push: (att: ImageAttachment) => void): void {
  const reader = new FileReader();
  reader.onload = () => {
    const url = String(reader.result);
    push({ data: url.slice(url.indexOf(",") + 1), mimeType: file.type });
  };
  reader.readAsDataURL(file);
}

/**
 * 工具卡里点文件路径 → 作为附件 chip 加入（而不是切换编辑器）。
 */
function onAttachFileEvent(e: Event): void {
  const p = (e as CustomEvent<string>).detail;
  if (typeof p === "string" && p && !files.value.includes(p)) files.value = [...files.value, p];
  void focusInput();
}

/** 输入框区域（判断"点击是否在内部"） */
const wrapRef = ref<HTMLElement | null>(null);

/**
 * 点击输入框以外的任何地方 → 收起补全菜单。
 *
 * 为什么不用 blur：菜单项自己用 `@mousedown.prevent` 阻止了失焦，靠 blur 判断会在
 * "点聊天区 / 点工具栏 / 点空白"这些场景下漏掉（用户反馈菜单不会自动关闭）。
 * 用 document 上的 mousedown（捕获阶段）最可靠：在其它点击处理之前就能判定。
 *
 * @param e 鼠标按下事件
 */
function onDocPointerDown(e: MouseEvent): void {
  const wrap = wrapRef.value;
  if (wrap && !wrap.contains(e.target as Node)) menuDismissed.value = true;
}

onMounted(() => {
  window.addEventListener("pi-attach-file", onAttachFileEvent);
  document.addEventListener("mousedown", onDocPointerDown, true);
});
onBeforeUnmount(() => {
  window.removeEventListener("pi-attach-file", onAttachFileEvent);
  document.removeEventListener("mousedown", onDocPointerDown, true);
});

/** 发送按钮是否可用 */
const canSend = computed(() => !props.disabled && (!!text.value.trim() || images.value.length > 0 || files.value.length > 0));

/** 输入框占位文案 */
const placeholder = computed(() =>
  props.running ? "Steer the running agent… (Enter to send)" : "Ask pi… (@ files, / commands, ! shell, paste images)",
);

/** `/` 命令按钮：把光标处的文本补一个 `/` 打开菜单 */
function openCommands(): void {
  text.value = text.value.endsWith(" ") || text.value === "" ? `${text.value}/` : `${text.value} /`;
  void focusInput();
}

/** 切换 @ 上下文开关（同时通知宿主持久化） */
function toggleAttach(): void {
  attach.value = !attach.value;
  vscode.postMessage({ type: "setAutoContext", value: attach.value });
}
</script>

<template>
  <div ref="wrapRef" class="composer-wrap">
    <!-- ===== @ 文件候选 ===== -->
    <div v-if="showMentions && completion.kind === 'mention'" class="mention-popup">
      <button
        v-for="f in completion.files"
        :key="f"
        class="mention-item"
        @mousedown.prevent
        @click="insertMention(f)"
      >
        {{ f }}
      </button>
    </div>

    <!-- ===== / 命令候选 ===== -->
    <div v-if="showCommands" class="mention-popup">
      <template v-for="g in commandGroups" :key="g.kind">
        <div class="mention-group">{{ g.label }}</div>
        <button
          v-for="c in g.items"
          :key="c.name"
          class="mention-item"
          @mousedown.prevent
          @click="insertCommand(c.name)"
        >
          /{{ c.name }}<span v-if="c.description" class="cmd-desc"> — {{ c.description.slice(0, 80) }}</span>
        </button>
      </template>
    </div>

    <div class="composer">
      <!-- ===== 文件 chips ===== -->
      <div v-if="files.length > 0" class="image-chips">
        <span v-for="f in files" :key="f" class="image-chip file-chip">
          <button class="file-chip-name" title="Open file" @click="vscode.postMessage({ type: 'openFile', path: f })">
            <Icon name="description" :size="14" /> {{ f.split(/[\/]/).pop() }}
          </button>
          <button @click="files = files.filter((x) => x !== f)"><Icon name="close" :size="12" /></button>
        </span>
      </div>

      <!-- ===== 图片 chips（可点开预览） ===== -->
      <div v-if="images.length > 0" class="image-chips">
        <span
          v-for="(img, i) in images"
          :key="i"
          class="image-chip clickable"
          title="Click to preview"
          @click="preview = img"
        >
          <Icon name="image" :size="12" /> {{ img.mimeType }}
          <!-- 删除按钮要阻止冒泡，否则删图时会同时弹出预览 -->
          <button title="Remove" @click.stop="images = images.filter((_, j) => j !== i)">
            <Icon name="close" :size="12" />
          </button>
        </span>
      </div>

      <!--
        用 `v-model` 而不是 `:value` + `@input`：
        `v-model` 对中文输入法（IME 组合期）有内建处理，`:value` 双向手写会在组字过程中
        把已输入的字符覆盖掉 —— 表现为“打了字但发不出去 / Shift+Enter 换行被撤销”。
      -->
      <textarea
        ref="taRef"
        v-model="text"
        class="input"
        rows="1"
        :placeholder="placeholder"
        :disabled="disabled"
        @input="onInput"
        @keydown="onKeyDown"
        @keyup="syncCaret"
        @click="syncCaret"
        @select="syncCaret"
        @focus="syncCaret"
        @paste="onPaste"
        @drop="onDrop"
        @dragover.prevent
      ></textarea>

      <div class="composer-bar">
        <button
          class="bar-icon"
          title="Attach files"
          aria-label="Attach files"
          @click="vscode.postMessage({ type: 'pickFiles' })"
        >
          <Icon name="add" />
        </button>
        <button class="bar-icon" title="Slash commands" aria-label="Slash commands" @click="openCommands"><Icon name="terminal" /></button>
        <button
          class="pill-toggle attach-toggle"
          :class="attach ? 'active' : ''"
          :aria-pressed="attach"
          title="Include the active file & selection in every message"
          @click="toggleAttach"
        >
          <!-- M3 filter chip：leading 对勾只在选中时出现（宽度 0→14px 展开） -->
          <span class="pill-check"><Icon name="check" :size="12" /></span>
          <span class="pill-at">@</span>
          <span class="pill-label">context</span>
        </button>

        <SelectPill
          v-if="models && models.models.length > 0"
          title="Model"
          :value="models.currentId ?? ''"
          :options="models.models.map((m) => ({ value: m.id, label: m.name }))"
          @change="
            (v: string) => {
              const m = models!.models.find((x) => x.id === v);
              if (m) vscode.postMessage({ type: 'setModel', provider: m.provider, modelId: m.id });
            }
          "
        />

        <SelectPill
          v-if="thinking && thinking.levels.length > 1"
          title="Thinking level"
          :value="thinking.current ?? 'off'"
          :options="thinking.levels.map((l) => ({ value: l, label: l }))"
          @change="(v: string) => vscode.postMessage({ type: 'setThinking', level: v })"
        />

        <span class="spacer"></span>

        <!-- 权限模式：workspace 级设置 -->
        <span class="perm-wrap">
          <span class="perm-select-icon">
            <Icon :name="permissionConfig?.mode === 'default' ? 'shield' : 'bolt'" :size="14" />
          </span>
          <SelectPill
            bare
            title="Permission mode (workspace-level)"
            :value="permissionConfig?.mode ?? 'default'"
            :options="[
              { value: 'default', label: 'Ask' },
              { value: 'acceptEdits', label: 'Auto-edits' },
              { value: 'fullAuto', label: 'Full-auto' },
            ]"
            @change="(v: string) => vscode.postMessage({ type: 'setPermissionMode', mode: v as PermissionConfig['mode'] })"
          />
        </span>

        <!-- 运行中：follow-up 开关 + 停止 + 投递 -->
        <template v-if="running">
          <button
            class="pill-toggle"
            :class="followUp ? 'active' : ''"
            title="Queue as follow-up instead of steering"
            @click="followUp = !followUp"
          >
            follow-up
          </button>
          <button class="send-btn stop" title="Stop" @click="vscode.postMessage({ type: 'abort' })">
            <Icon name="stop" :size="18" />
          </button>
          <button
            class="send-btn"
            :title="followUp ? 'Queue follow-up' : 'Steer'"
            :disabled="disabled"
            @click="send(followUp ? 'followUp' : 'steer')"
          >
            <Icon name="arrowUp" :size="18" />
          </button>
        </template>
        <button v-else class="send-btn" title="Send" :disabled="!canSend" @click="send()">
          <Icon name="arrowUp" :size="18" />
        </button>
      </div>
    </div>

    <!-- 图片大图预览（fixed 遮罩，点背景或 Esc 关闭） -->
    <ImageLightbox :image="preview ?? undefined" @close="preview = null" />
  </div>
</template>