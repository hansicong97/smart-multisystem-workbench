<template>
  <section id="dashboard" class="dashboard" aria-labelledby="dashboard-title">
    <div class="intro">
      <h1 id="dashboard-title">工作台</h1>
      <p>切换应用时，已打开的页面和草稿会保留。</p>
    </div>
    <div id="cards" class="cards">
      <button
        v-for="entry in apps"
        :key="entry.id"
        class="card"
        type="button"
        :aria-label="`进入 ${entry.name}`"
        :disabled="!entry.configured"
        @click="openApp(entry.id)"
      >
        <span class="card-head">
          <span class="mark" :data-site="entry.id"><AppIcon :name="entry.id" /></span>
          <span v-if="entry.configured" class="card-arrow"><AppIcon name="arrow" /></span>
          <span v-else class="unconfigured">等待配置</span>
        </span>
        <strong>{{ entry.name }}</strong>
        <span class="description">{{ entry.description }}</span>
      </button>
    </div>
    <footer class="dashboard-status" role="status">
      <span id="address">{{ address }}</span>
      <span v-if="state?.configMessage" id="configuration">{{ state.configMessage }}</span>
      <span id="notice">{{ notice }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { useWorkbench } from '../store.js';
import AppIcon from './AppIcon.vue';

const { state, apps, openApp, address, notice } = useWorkbench();
</script>
