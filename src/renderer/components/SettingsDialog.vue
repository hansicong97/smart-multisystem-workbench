<template>
  <DialogRoot :open="open" @update:open="emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="dialog-overlay" />
      <DialogContent class="dialog" aria-describedby="settings-description">
        <div class="dialog-head">
          <div>
            <DialogTitle class="dialog-title">设置</DialogTitle>
            <p id="settings-description">更改即时生效，并保存在本机。</p>
          </div>
          <button type="button" class="icon-button" aria-label="关闭对话框" title="关闭对话框" @click="emit('update:open', false)">
            <AppIcon name="close" />
          </button>
        </div>
        <div class="dialog-body">
          <section v-for="row in rows" :key="row.key" class="preference-row">
            <div>
              <h3>{{ row.title }}</h3>
              <p>{{ row.detail }}</p>
            </div>
            <div class="segments" role="group" :aria-label="row.title">
              <button
                v-for="choice in row.choices"
                :key="choice.id"
                type="button"
                :aria-pressed="current(row.key) === choice.id"
                @click="choose(row.key, choice.id)"
              >{{ choice.label }}</button>
            </div>
          </section>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { useWorkbench } from '../store.js';
import type { PreferencesPatch } from '../../shared/preferences.js';
import AppIcon from './AppIcon.vue';

defineProps<{ open: boolean }>();
const emit = defineEmits<{ 'update:open': [value: boolean]; patch: [patch: PreferencesPatch] }>();
const { ui } = useWorkbench();

const rows = [
  { key: 'appearance', title: '外观', detail: '跟随系统或选择明暗。', choices: [
    { id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' },
  ] },
  { key: 'fontSize', title: '字号', detail: '调整工作台文字大小。', choices: [
    { id: 'small', label: '较小' }, { id: 'standard', label: '标准' }, { id: 'large', label: '较大' },
  ] },
] as const;

type RowKey = (typeof rows)[number]['key'];

function current(key: RowKey): string {
  if (!ui.value) return '';
  return key === 'appearance' ? ui.value.appearancePreference : ui.value[key];
}

function choose(key: RowKey, id: string) {
  if (current(key) === id) return;
  emit('patch', { [key]: id } as PreferencesPatch);
}
</script>
