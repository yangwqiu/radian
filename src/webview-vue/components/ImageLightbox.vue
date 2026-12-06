/**
 * 图片大图预览（lightbox）。
 *
 * 对应 `ImageLightbox`：输入框里的图片 chip 只显示文件名，
 * 点一下弹出大图；点背景任意处 / 按 Esc 关闭；点图片本身不关闭（方便看细节）。
 */
<script setup lang="ts">
import { onBeforeUnmount, watch } from "vue";

const props = defineProps<{
  /** 要预览的图片（base64，无 data-url 前缀）；undefined = 不渲染 */
  image?: { data: string; mimeType: string };
}>();

const emit = defineEmits<{ (e: "close"): void }>();

/** Esc 关闭：只在有图时挂监听，避免常驻键盘事件 */
function onKey(e: KeyboardEvent): void {
  if (e.key === "Escape") emit("close");
}

watch(
  () => props.image,
  (img) => {
    if (img) window.addEventListener("keydown", onKey);
    else window.removeEventListener("keydown", onKey);
  },
  { immediate: true },
);

onBeforeUnmount(() => window.removeEventListener("keydown", onKey));
</script>

<template>
  <!--
    **必须 Teleport 到 body**。
    消息行（`.tl-row`）为了长列表性能加了 `content-visibility: auto`，
    它会隐含 `contain: layout paint` —— 于是 `position: fixed` 的子元素会
    相对**这个消息行**定位，而不是视口。结果就是：遮罩只有一行那么高，
    点图片外面（行外的区域）根本点不到遮罩 → 「点其他任何地方都关不掉预览」。
    Teleport 到 body 后 fixed 重新相对视口，遮罩铺满全屏。
  -->
  <Teleport to="body">
    <div v-if="image" class="lightbox" title="Click anywhere to close" @click="emit('close')">
      <!-- 点图片本身不关闭（.stop 阻止冒泡） -->
      <img
        class="lightbox-img"
        alt="attachment preview"
        :src="`data:${image.mimeType};base64,${image.data}`"
        @click.stop
      />
    </div>
  </Teleport>
</template>