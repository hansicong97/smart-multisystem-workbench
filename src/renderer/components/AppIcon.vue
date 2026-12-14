<template>
  <span class="icon" :data-icon="name" :style="{ width: size + 'px', height: size + 'px' }" aria-hidden="true"></span>
</template>

<script setup lang="ts">
import type { AppId } from '../../shared/workbench.js';

type Glyph = AppId | 'arrow' | 'brand' | 'check' | 'chevron' | 'close' | 'copy' | 'doc' | 'helper'
  | 'home' | 'left' | 'lock' | 'refresh' | 'right' | 'settings' | 'sidebar';

withDefaults(defineProps<{ name: Glyph; size?: number }>(), { size: 18 });
</script>

<style>
/* Use the design's SVGs as masks so disabled, selected and dark variants inherit
   the control's ink. Vite inlines the assets for both local WebContents. */
.icon {
  display: inline-block;
  flex: none;
  vertical-align: middle;
  background-color: currentColor;
  mask: center / contain no-repeat;
  forced-color-adjust: preserve-parent-color;
}
.icon[data-icon='arrow'] { mask-image: url('../icons/arrow.svg?inline'); }
.icon[data-icon='brand'] { mask-image: url('../icons/brand.svg?inline'); }
.icon[data-icon='check'] { mask-image: url('../icons/check.svg?inline'); }
.icon[data-icon='chevron'] { mask-image: url('../icons/chevron.svg?inline'); }
.icon[data-icon='close'] { mask-image: url('../icons/close.svg?inline'); }
.icon[data-icon='copy'] { mask-image: url('../icons/copy.svg?inline'); }
.icon[data-icon='doc'] { mask-image: url('../icons/doc.svg?inline'); }
.icon[data-icon='gitlab'] { mask-image: url('../icons/gitlab.svg?inline'); }
.icon[data-icon='helper'] { mask-image: url('../icons/helper.svg?inline'); }
.icon[data-icon='home'] { mask-image: url('../icons/home.svg?inline'); }
.icon[data-icon='left'] { mask-image: url('../icons/left.svg?inline'); }
.icon[data-icon='lock'] { mask-image: url('../icons/lock.svg?inline'); }
.icon[data-icon='oa'] { mask-image: url('../icons/oa.svg?inline'); }
.icon[data-icon='refresh'] { mask-image: url('../icons/refresh.svg?inline'); }
.icon[data-icon='right'] { mask-image: url('../icons/right.svg?inline'); }
.icon[data-icon='settings'] { mask-image: url('../icons/settings.svg?inline'); }
.icon[data-icon='sidebar'] { mask-image: url('../icons/sidebar.svg?inline'); }
.icon[data-icon='worktime'] { mask-image: url('../icons/worktime.svg?inline'); }
.icon[data-icon='zentao'] { mask-image: url('../icons/zentao.svg?inline'); }
</style>
