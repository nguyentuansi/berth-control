<script lang="ts">
  // What agents read against what the suites wrote: the reason Test Ops
  // exists (docs/test-ops-spec.md §1), drawn to scale. The read share is
  // usually a sliver; it is never drawn thinner than 2px so it stays visible.
  import { fmtBytes } from '$lib/tests-format';

  let { logged, read, size = 'lg' }: { logged: number; read: number; size?: 'lg' | 'sm' } = $props();
  const share = $derived(logged > 0 ? Math.min(1, read / logged) : 0);
  const pct = $derived(share * 100);
</script>

<div class="rb" class:sm={size === 'sm'}>
  <div class="bar" role="img" aria-label={`Agents read ${fmtBytes(read)} of ${fmtBytes(logged)} written to logs`}>
    <span class="read" style:width={`max(2px, ${pct}%)`}></span>
  </div>
  <div class="legend">
    <span class="k read-k"><span class="sw"></span>{fmtBytes(read)} read by agents</span>
    <span class="k"><span class="sw log"></span>{fmtBytes(logged)} written to logs</span>
    {#if logged > 0}<span class="ratio">{read === 0 ? 'nothing reached a context' : `${pct < 0.1 ? '<0.1' : pct.toFixed(pct < 10 ? 1 : 0)}% reached a context`}</span>{/if}
  </div>
</div>

<style>
  .rb { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .bar {
    height: 14px;
    border-radius: 7px;
    background: repeating-linear-gradient(-45deg, var(--b-surface-2) 0 6px, color-mix(in oklab, var(--b-border) 70%, var(--b-surface-2)) 6px 7px);
    border: 1px solid var(--b-border);
    overflow: hidden;
  }
  .sm .bar { height: 8px; border-radius: 4px; }
  .read { display: block; height: 100%; background: var(--b-accent); }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12.5px; color: var(--b-text-2); align-items: center; }
  .sm .legend { font-size: 12px; }
  .k { display: inline-flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
  .read-k { color: var(--b-text); }
  .sw { width: 8px; height: 8px; border-radius: 2px; background: var(--b-accent); }
  .sw.log { background: var(--b-border-2); }
  .ratio { margin-left: auto; color: var(--b-text-3); font-variant-numeric: tabular-nums; }
</style>
