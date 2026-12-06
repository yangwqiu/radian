<script setup lang="ts">
/**
 * 运行中的消息队列（steering / follow-up）小条。
 *
 * 每条 chip 显示：kind 前缀 + 图片缩略图 + 文本（最多 40 字）+ 单条删除按钮 ×。
 * 最右边还有一个 Clear all 做批量清空。
 *
 * 为什么 chip 里要画缩略图：pi 的 `queue_update` **只回传文本**，图片在 RPC 层
 * 完全看不见 —— 以前「只粘一张图、没打字」的消息在待发送列表里就是个空胶囊，
 * 用户反馈「图片看不了」。现在宿主按入队顺序把图片附回条目（`QueuedMessage.images`），
 * 这里直接画出来，点一下还能看大图。
 *
 * 为什么要有单条删除：pi 的 RPC 只有 `clear_queue`（全清），以前这里就只有一个
 * Clear 按钮 —— 排了三条消息只想撤掉中间那条时，只能全清再重打。现在 × 走
 * `removeQueued`，宿主在内部做「clear 后把剩下的重新入队」（见 controller.removeQueued）。
 */
import { computed, ref } from "vue";
import { postSafe } from "../../webview-shared/vscode";
import Icon from "./Icon.vue";
import ImageLightbox from "./ImageLightbox.vue";

const props = defineProps<{
  queue: { steering: QueuedMessage[]; followUp: QueuedMessage[] };
}>();

/** 与 protocol 里的 `QueuedMessage` 对齐（webview 侧不 import 宿主类型） */
interface QueuedMessage {
  text: string;
  images: { data?: string; mimeType: string }[];
}

/**
 * 合并成一条渲染列表（steer 在前，与 pi 的消费顺序一致）。
 *
 * `index` 必须是**在该队列内**的下标 —— 宿主拿它去 filter 原始数组，
 * 用合并后的下标会删错人。
 */
const items = computed(() => [
  ...props.queue.steering.map((entry, index) => ({ kind: "steer" as const, entry, index })),
  ...props.queue.followUp.map((entry, index) => ({ kind: "followUp" as const, entry, index })),
]);

/** 正在预览的图片（点缩略图打开 lightbox） */
const preview = ref<{ data: string; mimeType: string } | null>(null);

/**
 * 截断到 40 字（完整内容在 `title` 里，hover 可看）。
 *
 * 纯文字为空 = 这条只发了图片，返回空串让模板只画缩略图，不画文本节点。
 */
function clip(text: string): string {
  const t = text.trim();
  if (!t) return "";
  return t.length > 40 ? `${t.slice(0, 40)}…` : t;
}

/** base64 → data URL（`data` 缺失时返回 undefined，此时只显示占位块） */
function dataUrlOf(img: { data?: string; mimeType: string }): string | undefined {
  return img.data ? `data:${img.mimeType};base64,${img.data}` : undefined;
}
</script>

<template>
  <div v-if="items.length" class="queue-bar">
    <!--
      key 用 `kind:index` 而不是纯 index：steer 和 follow-up 各自从 0 开始，
      纯 index 会在两个队列之间撞 key。
    -->
    <span v-for="it in items" :key="`${it.kind}:${it.index}`" class="queue-chip" :title="it.entry.text">
      <span class="queue-kind">{{ it.kind === "steer" ? "steer" : "follow-up" }}</span>

      <!-- 图片缩略图：有 base64 时可点开大图，只有 mimeType 时显示占位块 -->
      <template v-if="it.entry.images.length">
        <span
          v-for="(img, i) in it.entry.images"
          :key="i"
          class="queue-thumb"
          :class="dataUrlOf(img) ? 'clickable' : ''"
          :title="dataUrlOf(img) ? 'Click to preview' : 'Image data no longer available'"
          @click="dataUrlOf(img) && (preview = { data: img.data!, mimeType: img.mimeType })"
        >
          <img v-if="dataUrlOf(img)" :src="dataUrlOf(img)" alt="" />
          <Icon v-else name="image" :size="12" />
        </span>
      </template>

      <span v-if="clip(it.entry.text)" class="queue-text">{{ clip(it.entry.text) }}</span>

      <button
        class="queue-drop"
        :aria-label="`Remove queued ${it.kind} message`"
        title="Remove this queued message"
        @click="postSafe({ type: 'removeQueued', kind: it.kind, index: it.index })"
      >
        <Icon name="close" :size="12" />
      </button>
    </span>
    <button class="queue-clear" @click="postSafe({ type: 'clearQueue' })">Clear all</button>

    <ImageLightbox :image="preview ?? undefined" @close="preview = null" />
  </div>
</template>