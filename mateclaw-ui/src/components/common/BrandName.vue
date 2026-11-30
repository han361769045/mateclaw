<template>
  <template v-if="brand.name === 'MateClaw'">Mate<span class="accent">Claw</span></template>
  <template v-else>{{ brand.name }}</template>
</template>

<script setup lang="ts">
import { useBranding } from '@/branding'
const brand = useBranding()
</script>

<style scoped>
.accent {
  color: var(--mc-primary);
}
</style>
