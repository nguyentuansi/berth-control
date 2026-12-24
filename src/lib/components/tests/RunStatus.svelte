<script lang="ts">
  import { STATUS_WORD, dotClass } from '$lib/tests-format';
  let { status, extra = '' }: { status: string; extra?: string } = $props();
</script>

<span class="rs"><span class="b-dot {dotClass(status)}"></span>{STATUS_WORD[status] ?? status}{#if extra}<span class="x">{extra}</span>{/if}</span>

<style>
  .rs { display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
  .x { color: var(--b-text-3); margin-left: 2px; }
</style>
